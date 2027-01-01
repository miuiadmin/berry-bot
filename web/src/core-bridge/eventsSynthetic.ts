import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@berry/protocol'
import type { SyncEvent } from '@/types/api'
import {
    isRecord,
    noticeLineId,
    projectArtifactFile,
    projectArtifactImage,
    projectNoticeLine,
    projectThreadGoal,
    projectToolCallMessage,
    projectToolImages,
    projectToolResultMessage,
    type CoreSessionViewModel,
} from './projections'
import {
    finiteNumber,
    formatErrorRecord,
    nonEmptyString,
    projectRateLimitEvent,
    subagentEventData,
    subagentToolAgentId,
    subagentToolTraceRows,
    usageTokenCountEnvelope,
} from './eventsFormatters'
import { workflowNoticeEvent, workflowNoticeSummary } from '@/chat/workflowNotice'

export function syncHistoricalSynthetic(hub: any, sessionId: string, vm: CoreSessionViewModel | null): void {
        if (!vm) return
        const base = vm.session.updatedAt || hub.now()
        const timings = hub.bridgeToolTimings(sessionId)
        const entries: Array<{ at: number; id: string; content: Record<string, unknown>; text?: string | null }> = []

        const terminalSubagentIds = new Set<string>()
        vm.raw.subagents.forEach((rawSubagent) => {
            if (!isRecord(rawSubagent)) return
            const agentId = nonEmptyString(rawSubagent.agentId) ?? nonEmptyString(rawSubagent.agent_id)
            if (!agentId) return
            const status = nonEmptyString(rawSubagent.status) ?? 'running'
            if (status !== 'running') terminalSubagentIds.add(agentId)
        })

        vm.raw.tools.forEach((tool) => {
            const callId = typeof tool.callId === 'string' ? tool.callId : ''
            if (!callId) return
            // Only tools the snapshot's recent-events window (or a live frame)
            // really carried are replayed into the timeline: the hub's state
            // keeps up to 200 tools from the whole session, and emitting them
            // all would fill the old window with stale cards dated `base` and
            // push the real rows out.
            const timing = timings?.get(callId)
            if (!timing) return
            const callAt = timing.firstSeen
            const resultAt = Math.max(callAt, timing.lastSeen)
            // A call the window did not see begin began before `firstSeen`. Its
            // call row is already where the page put it — the moment it began,
            // read from the log — and seating it here at a later moment would
            // move it under the reader; so it is the page's to place.
            const agentId = subagentToolAgentId(tool)
            if (agentId) {
                // Terminal subagents are not re-seated at the live tail below;
                // emitting orphan trace rows for them would synthesize a fresh
                // CodexAgent card stuck in `running` state.
                if (terminalSubagentIds.has(agentId)) return
                const rows = subagentToolTraceRows(agentId, tool)
                if (!rows) return
                if (timing.startedSeen !== false) {
                    entries.push({ at: callAt, id: rows.call.id, content: hub.legacyEventEnvelope(rows.call.content) })
                }
                if (rows.result) {
                    entries.push({ at: resultAt, id: rows.result.id, content: hub.legacyEventEnvelope(rows.result.content) })
                }
                return
            }
            if (timing.startedSeen !== false) {
                const call = projectToolCallMessage(tool, callAt)
                if (call) entries.push({ at: callAt, id: call.id, content: call.content as Record<string, unknown>, text: call.text })
            }
            const result = projectToolResultMessage(tool, resultAt)
            if (result) entries.push({ at: resultAt, id: result.id, content: result.content as Record<string, unknown>, text: result.text })
        })

        if (vm.raw.goal && isRecord(vm.raw.goal)) {
            const rawGoal = vm.raw.goal as Record<string, unknown>
            const goal = projectThreadGoal(rawGoal)
            if (goal) {
                const goalId = nonEmptyString(rawGoal.goalId) ?? nonEmptyString(rawGoal.goal_id)
                    ?? (typeof goal.threadId === 'string' && goal.threadId.length > 0 ? goal.threadId : 'current')
                hub.goalIds.set(sessionId, goalId)
                const at = finiteNumber(rawGoal.updatedAt) ?? finiteNumber(rawGoal.updated_at)
                    ?? finiteNumber(rawGoal.createdAt) ?? finiteNumber(rawGoal.created_at) ?? base
                entries.push({
                    at,
                    id: `goal:${goalId}`,
                    content: hub.legacyEventEnvelope({ type: 'thread-goal-updated', threadId: goal.threadId, goal })
                })
            }
        }

        const unresolvedErrors = vm.raw.errors.filter(isRecord).filter((entry) => entry.resolved !== true)
        const latestErrorEntry = unresolvedErrors.length > 0 ? unresolvedErrors[unresolvedErrors.length - 1]! : null
        if (latestErrorEntry) {
            const err = isRecord(latestErrorEntry.error) ? latestErrorEntry.error : {}
            const errorId = nonEmptyString(err.id)
            hub.latestError.set(sessionId, { errorId, syntheticId: 'error:current' })
            entries.push({
                at: finiteNumber(latestErrorEntry.timestamp) ?? base,
                id: 'error:current',
                content: hub.legacyEventEnvelope({ type: 'error', message: formatErrorRecord(err) })
            })
        }

        vm.raw.compactions.forEach((item, index) => {
            if (!isRecord(item)) return
            const compId = nonEmptyString(item.compactionId) ?? nonEmptyString(item.id) ?? `c${index}`
            const status = nonEmptyString(item.status) ?? ''
            const summary = typeof item.summary === 'string' ? item.summary : null
            const error = nonEmptyString(item.error)
            const at = finiteNumber(item.timestamp) ?? finiteNumber(item.completedAt)
                ?? finiteNumber(item.startedAt) ?? base + index
            if (status === 'failed' || error) {
                entries.push({
                    at,
                    id: `compaction:${compId}`,
                    content: hub.legacyEventEnvelope({ type: 'error', message: `Context compaction failed: ${error ?? 'unknown error'}` })
                })
                return
            }
            if (status === 'started') {
                entries.push({
                    at,
                    id: `compaction-started:${compId}`,
                    content: hub.legacyEventEnvelope({ type: 'compaction-started', compactionId: compId })
                })
                return
            }
            if (summary !== null || status === 'completed' || status === 'summary') {
                if (summary !== null) hub.compactionMap(sessionId).set(compId, summary)
                const data: Record<string, unknown> = { type: 'compact-summary', compactionId: compId, summary: summary ?? '' }
                const tokensBefore = finiteNumber(item.tokensBefore)
                const tokensAfter = finiteNumber(item.tokensAfter)
                if (tokensBefore !== null) data.tokensBefore = Math.trunc(tokensBefore)
                if (tokensAfter !== null) data.tokensAfter = Math.trunc(tokensAfter)
                entries.push({ at, id: `compaction:${compId}`, content: hub.legacyEventEnvelope(data) })
            }
        })

        vm.raw.images.forEach((rawImage, index) => {
            if (!isRecord(rawImage)) return
            const row = projectArtifactImage(rawImage, AGENT_MESSAGE_PAYLOAD_TYPE)
            if (!row) return
            entries.push({
                at: finiteNumber(rawImage.timestamp) ?? base + index,
                id: row.id,
                content: row.content,
                text: null
            })
        })

        ;(vm.raw.files ?? []).forEach((rawFile, index) => {
            if (!isRecord(rawFile)) return
            const row = projectArtifactFile(rawFile, AGENT_MESSAGE_PAYLOAD_TYPE)
            if (!row) return
            entries.push({
                at: finiteNumber(rawFile.timestamp) ?? base + index,
                id: row.id,
                content: row.content,
                text: null
            })
        })

        vm.raw.subagents.forEach((rawSubagent, index) => {
            if (!isRecord(rawSubagent)) return
            const agentId = nonEmptyString(rawSubagent.agentId) ?? nonEmptyString(rawSubagent.agent_id)
            if (!agentId) return
            const status = nonEmptyString(rawSubagent.status) ?? 'running'
            // Only a subagent still running belongs at the live tail. Terminal
            // subagents from earlier turns have no timestamp of their own here;
            // seating them at `base` (the newest session update) made old
            // workflow cards appear after a newer final answer. Their live
            // events already placed them at the turn where they happened.
            if (status !== 'running') return
            entries.push({
                at: base + index,
                id: `subagent:${agentId}`,
                content: hub.legacyEventEnvelope(subagentEventData('subagent.updated', rawSubagent, base + index))
            })
            const liveText = nonEmptyString(rawSubagent.liveText) ?? nonEmptyString(rawSubagent.live_text)
            if (liveText) {
                entries.push({
                    at: base + index,
                    id: `subagent:${agentId}:live`,
                    content: hub.legacyEventEnvelope({
                        type: 'agent-run-trace',
                        agentId,
                        message: { id: 'live', type: 'message', message: liveText }
                    })
                })
            }
            const liveReasoning = nonEmptyString(rawSubagent.liveReasoning) ?? nonEmptyString(rawSubagent.live_reasoning)
            if (liveReasoning) {
                entries.push({
                    at: base + index,
                    id: `subagent:${agentId}:thinking`,
                    content: hub.legacyEventEnvelope({
                        type: 'agent-run-trace',
                        agentId,
                        message: { id: 'thinking', type: 'reasoning', message: liveReasoning }
                    })
                })
            }
        })

        vm.raw.workflows.forEach((rawWorkflow, index) => {
            if (!isRecord(rawWorkflow)) return
            const workflowId = nonEmptyString(rawWorkflow.workflowId) ?? nonEmptyString(rawWorkflow.workflow_id)
            if (!workflowId) return
            const notice = workflowNoticeEvent(rawWorkflow, 'workflow.updated')
            if (!notice) return
            const at = finiteNumber(rawWorkflow.startedAt) ?? finiteNumber(rawWorkflow.updatedAt) ?? base + index
            entries.push({
                at,
                id: `workflow:${workflowId}`,
                content: hub.legacyEventEnvelope({ ...notice }),
                text: workflowNoticeSummary(notice)
            })
        })

        if (vm.raw.usage && isRecord(vm.raw.usage)) {
            const envelope = usageTokenCountEnvelope(vm.raw.usage as Record<string, unknown>, hub.bridge.getSessionDto(sessionId)?.agent ?? null)
            if (envelope) entries.push({ at: base, id: 'usage:current', content: envelope })
        }
        if (vm.raw.rateLimit !== null && vm.raw.rateLimit !== undefined) {
            const projected = projectRateLimitEvent(vm.raw.rateLimit)
            if (projected) entries.push({
                at: base,
                id: 'rate-limit:current',
                content: hub.legacyEventEnvelope(projected)
            })
        }

        const deduped = new Map<string, { at: number; id: string; content: Record<string, unknown>; text?: string | null }>()
        for (const entry of entries) deduped.set(entry.id, entry)
        const sorted = [...deduped.values()].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        for (const entry of sorted) {
            hub.emitSyntheticMessage(sessionId, entry.id, entry.at, entry.content, { text: entry.text })
        }
    }

export function handleWorkflowEvent(hub: any, sessionId: string, payload: Record<string, unknown>, event: Record<string, unknown>): void {
        const type = typeof payload.type === 'string' ? payload.type : ''
        const ts = hub.eventTimestamp(event)
        if (type === 'workflow.removed') {
            const workflowId = nonEmptyString(payload.workflowId) ?? nonEmptyString(payload.workflow_id)
            if (!workflowId) {
                hub.countNoop(type)
                return
            }
            const id = `workflow:${workflowId}`
            hub.syntheticMap(sessionId).delete(id)
            hub.syntheticCreatedMap(sessionId).delete(id)
            hub.emit({ type: 'message-cancelled', sessionId, messageId: id } as unknown as SyncEvent)
            return
        }
        const wf = isRecord(payload.workflow) ? payload.workflow : null
        if (!wf) {
            hub.countNoop(type)
            return
        }
        const workflowId = nonEmptyString(wf.workflowId) ?? nonEmptyString(wf.workflow_id)
        if (!workflowId) {
            hub.countNoop(type)
            return
        }
        const notice = workflowNoticeEvent(wf, type)
        if (!notice) {
            hub.countNoop(type)
            return
        }
        hub.emitSyntheticMessage(
            sessionId,
            `workflow:${workflowId}`,
            ts,
            hub.legacyEventEnvelope({ ...notice }),
            { text: workflowNoticeSummary(notice) }
        )
    }

export function handleArtifactEvent(hub: any, sessionId: string, payload: Record<string, unknown>, event: Record<string, unknown>): void {
        const type = typeof payload.type === 'string' ? payload.type : ''
        const ts = hub.eventTimestamp(event)
        if (type === 'artifact.image') {
            const row = projectArtifactImage(payload, AGENT_MESSAGE_PAYLOAD_TYPE)
            if (!row) {
                hub.countNoop(type)
                return
            }
            hub.emitSyntheticMessage(sessionId, row.id, ts, row.content, { text: null })
            return
        }
        if (type === 'artifact.file') {
            const row = projectArtifactFile(payload, AGENT_MESSAGE_PAYLOAD_TYPE)
            if (!row) {
                hub.countNoop(type)
                return
            }
            hub.emitSyntheticMessage(sessionId, row.id, ts, row.content, { text: null })
            return
        }
        if (type === 'artifact.diff') {
            const callId = nonEmptyString(payload.callId) ?? nonEmptyString(payload.call_id)
            const path = nonEmptyString(payload.path)
            const key = callId ?? path ?? String(hub.eventSeq(event) || ts)
            const message = path ? `Diff available: ${path}` : 'Diff available'
            hub.emitSyntheticMessage(
                sessionId,
                `artifact:diff:${key}`,
                ts,
                hub.legacyEventEnvelope({ type: 'message', message }),
                { text: message }
            )
        }
    }

/** True for DSH's internal 30s long-tool heartbeats (English runner text). */
export function isDshToolHeartbeatNotice(body: string): boolean {
    return body.startsWith('DSH is still running a tool')
        || body.startsWith('DSH is still composing a tool call')
}

export function handleNoticeEvent(hub: any, 
        sessionId: string,
        payload: Record<string, unknown>,
        event: Record<string, unknown>,
        epoch: number | null,
        seq: number | null
    ): void {
        const severity = nonEmptyString(payload.severity)
        const title = nonEmptyString(payload.title)
            ?? (severity ? `${severity.charAt(0).toUpperCase()}${severity.slice(1)} notice` : 'Notice')
        const body = nonEmptyString(payload.message) ?? nonEmptyString(payload.description) ?? ''
        // DSH stream heartbeats for a long-running tool ("still running tool X",
        // "still composing tool call") are progress already shown by the live
        // work row; current runners no longer emit them, and older runners'
        // warnings are dropped here so they do not pop up every 30 seconds.
        if (isDshToolHeartbeatNotice(body)) {
            hub.countNoop('notice-heartbeat')
            return
        }
        // A line the runner keeps in the conversation (a turn still open and silent, a turn that ended
        // without a text reply) is a row of the page, as the old launchers' own lines were — not a
        // toast that is gone with the next one. The hub's timeline serves the same row by the same id.
        if (payload.inTranscript === true) {
            if (!body && !nonEmptyString(payload.title)) {
                hub.countNoop('notice')
                return
            }
            hub.emitSyntheticMessage(
                sessionId,
                noticeLineId(epoch, seq, event.eventId),
                hub.eventTimestamp(event),
                hub.legacyEventEnvelope({ type: 'message', message: body || nonEmptyString(payload.title) })
            )
            return
        }
        if (!title && !body) {
            hub.countNoop('notice')
            return
        }
        hub.emit({
            type: 'toast',
            data: { title: title ?? 'Notice', body, sessionId, url: '' }
        } as unknown as SyncEvent)
    }

    /** `session.config.changed` (runner-side config: model, effort, modes). */
