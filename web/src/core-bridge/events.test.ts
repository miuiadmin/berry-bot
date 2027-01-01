import { afterEach, describe, expect, it, vi } from 'vitest'
import { CoreEventHub, publishBridgeEvent, subscribeCoreEvents } from './events'
import { BerryCoreBridge, type BerryCoreBridgeOptions, type StateChange, type WebSocketLike } from './index'
import {
    artifactDiffPayloadFixture,
    artifactImagePayloadFixture,
    backgroundAttentionPayloadFixture,
    compactionCompletedPayloadFixture,
    compactionSummaryPayloadFixture,
    errorOccurredPayloadFixture,
    errorResolvedPayloadFixture,
    errorRetryPayloadFixture,
    fixtureBerryEvent,
    goalClearedPayloadFixture,
    goalCommandPayloadFixture,
    goalUpdatedPayloadFixture,
    noticePayloadFixture,
    sessionSettingsPayloadFixture,
    subagentCompletedPayloadFixture,
    subagentStartedPayloadFixture,
    toolCompletedPayloadFixture,
    messageSettledFixture,
    streamDeltaFixture,
    streamSnapshotFixture,
    toolFailedPayloadFixture,
    toolStartedPayloadFixture,
    toolUpdatedPayloadFixture,
    usageRateLimitPayloadFixture,
    usageUpdatedPayloadFixture,
    workflowCompletedPayloadFixture,
    workflowRemovedPayloadFixture,
    workflowUpdatedPayloadFixture
} from './__fixtures__/protocol-events'
import { isRecord } from './projections'
import type { CoreSessionViewModel, NormalizedSessionDto, NormalizedSessionView } from './projections'
import {
    createFetchRecorder,
    flushMicrotasks,
    waitUntil,
    type FakeHttpHandler
} from './__fixtures__/test-doubles'
import { createEmulatedClient } from './__fixtures__/emulated-client'

const HUB = 'https://hub.test'
const TOKEN = 'tok-test'

function dtoOf(overrides: Partial<NormalizedSessionDto> = {}): NormalizedSessionDto {
    return {
        id: 's1',
        namespace: 'default',
        machineId: null,
        availability: null,
        tag: null,
        agent: 'claude',
        model: 'm1',
        cwd: '/work',
        status: 'active',
        title: 'Session one',
        titleLocked: false,
        pinned: false,
        pinnedAt: null,
        unreadCount: 0,
        lastReadSeq: 0,
        permissionMode: 'default',
        interactionMode: 'default',
        epoch: 1,
        lastSeq: 4,
        createdAt: 100,
        updatedAt: 200,
        lastEventAt: 200,
        lastUserMessageAt: null,
        metadata: {},
        activeTaskCount: null,
        nextTaskRunAt: null,
        ...overrides
    }
}

function rawView(overrides: Partial<NormalizedSessionView> = {}): NormalizedSessionView {
    return {
        sessionId: 's1',
        epoch: 1,
        cursor: null,
        lastSeq: 4,
        title: 'Session one',
        state: 'idle',
        mode: { permissionMode: 'default', interactionMode: 'default' },
        needsResync: false,
        resyncReason: null,
        messages: [],
        streams: [],
        tools: [],
        pendingPermissions: [],
        questions: [],
        plan: null,
        goal: null,
        goalCommands: [],
        workflows: [],
        background: [],
        subagents: [],
        usage: null,
        usageRoundSummaries: [],
        rateLimit: null,
        activeTurn: null,
        turns: [],
        errors: [],
        notices: [],
        compactions: [],
        prompts: [],
        waiting: null,
        images: [],
        diffs: [],
        ...overrides
    }
}

interface HubHarness {
    hub: CoreEventHub
    events: Array<Record<string, unknown>>
    gaps: string[]
    setView: (raw: NormalizedSessionView, dto?: NormalizedSessionDto) => void
    setDto: (dto: NormalizedSessionDto) => void
    patchCalls: Array<{ sessionId: string; patch: Record<string, unknown> }>
    setToolTimings: (next: Iterable<[string, { firstSeen: number; lastSeen: number }]>) => void
    fireState: (changes: StateChange[]) => void
    /** A live event as the bridge hands it over, with what the core answered for its frame. */
    fireBerry: (sessionId: string, event: Record<string, unknown>, applied?: StateChange[]) => void
    /** How many times the hub read the whole session view. */
    readonly viewReads: number
}

function createHubHarness(): HubHarness {
    let dto = dtoOf()
    let raw = rawView()
    let toolTimings = new Map<string, { firstSeen: number; lastSeen: number }>()
    const berryListeners = new Set<(sessionId: string, event: Record<string, unknown>, applied?: StateChange[]) => void>()
    let viewReads = 0
    const stateListeners = new Set<(changes: StateChange[]) => void>()
    const patchCalls: Array<{ sessionId: string; patch: Record<string, unknown> }> = []
    const bridge = {
        onBerryEvent(listener: (sessionId: string, event: Record<string, unknown>, applied?: StateChange[]) => void) {
            berryListeners.add(listener)
            return () => berryListeners.delete(listener)
        },
        onStateChange(listener: (changes: StateChange[]) => void) {
            stateListeners.add(listener)
            return () => stateListeners.delete(listener)
        },
        view(sessionId: string): CoreSessionViewModel | null {
            if (sessionId !== 's1') return null
            viewReads += 1
            return projectView(raw, dto)
        },
        patchSessionDto(sessionId: string, patch: Record<string, unknown>) {
            patchCalls.push({ sessionId, patch })
            dto = { ...dto, ...(patch as Partial<NormalizedSessionDto>), id: sessionId }
            return { ...dto }
        },
        getSessionDto(sessionId: string) {
            return sessionId === 's1' ? { ...dto } : null
        },
        toolTimings(sessionId: string) {
            return sessionId === 's1' ? new Map(toolTimings) : new Map()
        }
    } as unknown as BerryCoreBridge
    const hub = new CoreEventHub({ bridge, now: () => 1_000 })
    const events: Array<Record<string, unknown>> = []
    const gaps: string[] = []
    hub.onEvent((event) => { events.push(event as unknown as Record<string, unknown>) })
    hub.onStreamGap((sessionId) => { gaps.push(sessionId) })
    hub.start()
    return {
        hub,
        events,
        gaps,
        setView(nextRaw, nextDto) {
            raw = nextRaw
            if (nextDto) dto = nextDto
        },
        setDto(nextDto) { dto = nextDto },
        patchCalls,
        setToolTimings(next) { toolTimings = new Map(next) },
        fireState(changes) { for (const listener of [...stateListeners]) listener(changes) },
        fireBerry(sessionId: string, event: Record<string, unknown>, applied?: StateChange[]) {
            for (const listener of [...berryListeners]) listener(sessionId, event, applied)
        },
        get viewReads() { return viewReads }
    }
}

function projectView(raw: NormalizedSessionView, dto: NormalizedSessionDto): CoreSessionViewModel {
    // projectSessionView re-normalises the plain raw object; cast through unknown.
    const vm = (requireProjectSessionView as typeof import('./projections').projectSessionView)(raw, dto)
    if (!vm) throw new Error('bad view fixture')
    return vm
}

// Imported lazily-ish to keep the fixture helper readable.
import { projectSessionView as requireProjectSessionView } from './projections'

function berryEvent(payload: Record<string, unknown>, seq: number, timestamp: number = 1_000, sessionId: string = 's1') {
    return {
        eventId: `ev-${seq}`,
        sessionId,
        epoch: 1,
        seq,
        timestamp,
        payload
    }
}

describe('CoreEventHub — streams (UTF-16 delta projection)', () => {
    it('a delta the core says it took is announced from the tracker, without reading the view', () => {
        const h = createHubHarness()
        const view = rawView({ lastSeq: 2, streams: [{ streamId: 'st1', kind: 'text', text: 'hi 😀' }] })
        h.setView(view)
        h.fireBerry('s1', berryEvent({
            type: 'message.snapshot',
            stream: { streamId: 'st1', kind: 'text' },
            offset: 0,
            revision: 1,
            text: 'hi 😀'
        }, 1))
        expect(h.events[0]).toMatchObject({ type: 'stream-baseline', streamId: 'st1', text: 'hi 😀' })
        const readsAfterBaseline = h.viewReads

        // The frame's answer names the stream and the delta the core appended.
        h.fireBerry('s1', berryEvent({
            type: 'message.delta',
            stream: { streamId: 'st1', kind: 'text' },
            offset: 4,
            delta: ' 你好'
        }, 2), [
            { type: 'stream_delta', sessionId: 's1', streamId: 'st1', kind: 'text', offset: 6, delta: ' 你好', revision: 1 }
        ])
        expect(h.events[1]).toMatchObject({
            type: 'stream-delta',
            sessionId: 's1',
            streamId: 'st1',
            offset: 'hi 😀'.length,
            delta: ' 你好'
        })
        // A second delta carries on from what was announced before.
        h.fireBerry('s1', berryEvent({
            type: 'message.delta',
            stream: { streamId: 'st1', kind: 'text' },
            offset: 6,
            delta: '！'
        }, 3), [
            { type: 'stream_delta', sessionId: 's1', streamId: 'st1', kind: 'text', offset: 7, delta: '！', revision: 1 }
        ])
        expect(h.events[2]).toMatchObject({ type: 'stream-delta', streamId: 'st1', offset: 'hi 😀 你好'.length, delta: '！' })
        expect(h.viewReads).toBe(readsAfterBaseline)

        // A frame the core took nothing of announces nothing.
        h.fireBerry('s1', berryEvent({
            type: 'message.delta',
            stream: { streamId: 'st1', kind: 'text' },
            offset: 99,
            delta: ' 丢失'
        }, 4), [])
        expect(h.events).toHaveLength(3)

        // Another session's stream of the same name is not this one's delta.
        h.fireBerry('s1', berryEvent({
            type: 'message.delta',
            stream: { streamId: 'st1', kind: 'text' },
            offset: 7,
            delta: 'x'
        }, 5), [
            { type: 'stream_delta', sessionId: 's2', streamId: 'st1', kind: 'text', offset: 8, delta: 'x', revision: 1 }
        ])
        expect(h.events).toHaveLength(3)
    })

    it('emits stream-baseline then a UTF-16-recomputed stream-delta for emoji/CJK text', () => {
        const h = createHubHarness()
        h.setView(rawView({
            lastSeq: 2,
            streams: [{ streamId: 'st1', kind: 'text', text: 'hi 😀' }]
        }))
        h.hub.handleBerryEvent('s1', berryEvent({
            type: 'message.snapshot',
            stream: { streamId: 'st1', kind: 'text' },
            offset: 0,
            revision: 1,
            text: 'hi 😀'
        }, 1))
        expect(h.events[0]).toMatchObject({
            type: 'stream-baseline',
            sessionId: 's1',
            streamId: 'st1',
            kind: 'text',
            seq: 1,
            offset: 0,
            text: 'hi 😀'
        })

        // Core reports a scalar offset (4); old message-window-store expects
        // UTF-16 code units, so `'hi 😀'.length` is 5.
        h.setView(rawView({
            lastSeq: 3,
            streams: [{ streamId: 'st1', kind: 'text', text: 'hi 😀 你好' }]
        }))
        h.hub.handleBerryEvent('s1', berryEvent({
            type: 'message.delta',
            stream: { streamId: 'st1', kind: 'text' },
            offset: 4,
            delta: ' 你好'
        }, 2))
        expect(h.events[1]).toMatchObject({
            type: 'stream-delta',
            sessionId: 's1',
            streamId: 'st1',
            kind: 'text',
            seq: 2,
            offset: 'hi 😀'.length,
            delta: ' 你好'
        })
        expect(h.events[1]!.offset).toBe(5)

        // Duplicate/out-of-order delta with unchanged full text is ignored.
        h.hub.handleBerryEvent('s1', berryEvent({
            type: 'message.delta',
            stream: { streamId: 'st1', kind: 'text' },
            offset: 4,
            delta: ' 你好'
        }, 2))
        expect(h.events).toHaveLength(2)

        // An out-of-prefix full text re-baselines instead of emitting a bad delta.
        h.setView(rawView({
            lastSeq: 3,
            streams: [{ streamId: 'st1', kind: 'text', text: 'rewritten text' }]
        }))
        h.hub.handleBerryEvent('s1', berryEvent({
            type: 'message.delta',
            stream: { streamId: 'st1', kind: 'text' },
            offset: 4,
            delta: 'rewritten'
        }, 3))
        expect(h.events[2]).toMatchObject({
            type: 'stream-baseline',
            streamId: 'st1',
            text: 'rewritten text',
            offset: 0
        })
    })

    it('handles reasoning streams (thinking.snapshot / thinking.delta)', () => {
        const h = createHubHarness()
        h.setView(rawView({ streams: [{ streamId: 'r1', kind: 'reasoning', text: 'think' }] }))
        h.hub.handleBerryEvent('s1', berryEvent({
            type: 'thinking.snapshot',
            stream: { streamId: 'r1', kind: 'reasoning' },
            offset: 0,
            revision: 1,
            text: 'think'
        }, 1))
        h.setView(rawView({ streams: [{ streamId: 'r1', kind: 'reasoning', text: 'think more' }] }))
        h.hub.handleBerryEvent('s1', berryEvent({
            type: 'thinking.delta',
            stream: { streamId: 'r1', kind: 'reasoning' },
            offset: 5,
            delta: ' more'
        }, 2))
        expect(h.events.map((e) => e.type)).toEqual(['stream-baseline', 'stream-delta'])
        expect(h.events[1]).toMatchObject({ kind: 'reasoning', offset: 5, delta: ' more' })
    })
})

describe('CoreEventHub — message settled / replayed message', () => {
    it('message.settled emits message-received (projected) then stream-end', () => {
        const h = createHubHarness()
        h.setView(rawView({
            lastSeq: 7,
            messages: [{
                id: 'item-1',
                role: 'assistant',
                kind: 'message',
                text: 'final answer',
                streamId: 'st1',
                seq: 7,
                timestamp: 900
            }]
        }))
        h.hub.handleBerryEvent('s1', berryEvent({
            type: 'message.settled',
            stream: { streamId: 'st1', kind: 'text' },
            itemId: 'item-1',
            finalText: 'final answer'
        }, 7, 900))
        expect(h.events.map((e) => e.type)).toEqual(['message-received', 'stream-end'])
        const received = h.events[0] as { message: Record<string, unknown> }
        expect(received.message).toMatchObject({ id: 'item-1', seq: 7, createdAt: 900 })
        expect(received.message.content).toEqual({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] },
                    streamId: 'st1'
                }
            }
        })
        expect(h.events[1]).toMatchObject({
            type: 'stream-end',
            sessionId: 's1',
            streamId: 'st1',
            kind: 'text',
            finalText: 'final answer',
            reason: 'completed'
        })
    })

    it('message.settled finds the timeline row by streamId when the item id was re-keyed', () => {
        const h = createHubHarness()
        h.setView(rawView({
            messages: [{
                id: 'item-1#7',
                role: 'assistant',
                kind: 'message',
                text: 'ok',
                streamId: 'st1',
                seq: 7,
                timestamp: 900
            }]
        }))
        h.hub.handleBerryEvent('s1', berryEvent({
            type: 'message.settled',
            stream: { streamId: 'st1', kind: 'text' },
            itemId: 'item-1',
            finalText: 'ok'
        }, 7, 900))
        const received = h.events[0] as { message: Record<string, unknown> }
        expect(received.message.id).toBe('item-1#7')
    })

    it('thinking.settled emits only stream-end (kind reasoning)', () => {
        const h = createHubHarness()
        h.hub.handleBerryEvent('s1', berryEvent({
            type: 'thinking.settled',
            stream: { streamId: 'r1', kind: 'reasoning' },
            itemId: 't-1',
            finalText: 'done thinking'
        }, 2, 500))
        expect(h.events).toHaveLength(1)
        expect(h.events[0]).toMatchObject({
            type: 'stream-end', kind: 'reasoning', streamId: 'r1', finalText: 'done thinking'
        })
    })
})

describe('CoreEventHub — session patches (permission/question/tool/turn/title/mode/plan/background)', () => {
    it('permission.* updates the versioned agentState and turn status', () => {
        const h = createHubHarness()
        h.setDto(dtoOf({ lastSeq: 4 }))
        h.setView(rawView({
            lastSeq: 5,
            activeTurn: { turnId: 't1', startedAt: 90, status: 'running' },
            tools: [{ callId: 'c1', name: 'Bash', status: 'awaiting_approval' }],
            pendingPermissions: [{
                requestId: 'r1',
                toolCallId: 'c1',
                title: 'Bash command',
                input: { command: 'ls' },
                options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'allow_always', name: 'Always', kind: 'allow_always' }]
            }]
        }))
        h.hub.handleBerryEvent('s1', berryEvent({ type: 'permission.requested', request: { requestId: 'r1' } }, 5, 1_100))
        expect(h.events).toHaveLength(1)
        const patch = h.events[0]!.data as Record<string, unknown>
        expect(h.events[0]).toMatchObject({ type: 'session-updated', sessionId: 's1' })
        expect(patch).toMatchObject({ active: true, thinking: true, activeAt: 90, activeTurnStartedAt: 90, updatedAt: 1_100, contentRevision: 5 })
        expect(patch.agentState).toMatchObject({ version: 5 })
        const agentState = (patch.agentState as { value: Record<string, unknown> }).value
        expect(agentState.requests).toMatchObject({
            r1: {
                tool: 'Bash',
                toolCallId: 'c1',
                arguments: { command: 'ls' },
                options: [
                    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                    { optionId: 'allow_always', name: 'Always', kind: 'allow_always' }
                ]
            }
        })

        // Resolve: pending removed, version advances.
        h.setView(rawView({ lastSeq: 6, activeTurn: { turnId: 't1', startedAt: 90, status: 'running' } }))
        h.hub.handleBerryEvent('s1', berryEvent({
            type: 'permission.resolved', requestId: 'r1', optionId: 'allow_once', outcome: 'approved'
        }, 6, 1_200))
        expect(h.events).toHaveLength(2)
        const resolvedPatch = h.events[1]!.data as Record<string, unknown>
        expect((resolvedPatch.agentState as { version: number }).version).toBe(6)
        expect(((resolvedPatch.agentState as { value: { requests: Record<string, unknown> } }).value.requests)).toEqual({})
    })

    it('question.requested projects a pending question into agentState.requests', () => {
        const h = createHubHarness()
        h.setView(rawView({
            lastSeq: 5,
            questions: [{ requestId: 'q1', prompt: 'Which color?', fields: { questions: [{ question: 'color?', options: ['red', 'blue'] }] } }]
        }))
        h.hub.handleBerryEvent('s1', berryEvent({ type: 'question.requested', question: { requestId: 'q1' } }, 5, 1_100))
        const patch = h.events[0]!.data as Record<string, unknown>
        const agentState = (patch.agentState as { value: { requests: Record<string, unknown> } }).value
        expect(Object.keys(agentState.requests)).toEqual(['q1'])
    })

    it('question.resolved clears the pending agentState even when the hub DTO runs ahead of the local view', () => {
        // The race of 2026-12-30: a REST session read right after submit saw a
        // hub DTO with a higher lastSeq than the local core view, so the stale
        // pending question was stamped with that higher version and the old
        // web's strictly-greater gate dropped the resolved patch — the card
        // stayed pending forever. The version must follow the view it projects.
        const h = createHubHarness()
        h.setDto(dtoOf({ lastSeq: 900 }))
        h.setView(rawView({
            lastSeq: 5,
            questions: [{ requestId: 'q1', toolCallId: 'call-ask', prompt: 'Which color?', fields: { questions: [{ question: 'color?', options: ['red', 'blue'] }] } }]
        }))
        h.hub.handleBerryEvent('s1', berryEvent({ type: 'question.requested', question: { requestId: 'q1' } }, 5, 1_100))
        const requestedPatch = h.events[0]!.data as Record<string, unknown>
        expect((requestedPatch.agentState as { version: number }).version).toBe(5)
        expect(((requestedPatch.agentState as { value: { requests: Record<string, unknown> } }).value.requests)).toHaveProperty('q1')

        // The answer resolved and the core applied it: the view drops the
        // pending question and moves to seq 6; the DTO is still at 900.
        h.setView(rawView({ lastSeq: 6 }))
        h.hub.handleBerryEvent('s1', berryEvent({ type: 'question.resolved', requestId: 'q1', answers: { '0': ['red'] } }, 6, 1_200))
        expect(h.events).toHaveLength(2)
        const resolvedPatch = h.events[1]!.data as Record<string, unknown>
        const resolvedState = resolvedPatch.agentState as { version: number; value: { requests: Record<string, unknown> } }
        expect(resolvedState.version).toBe(6)
        expect(resolvedState.version).toBeGreaterThan(5)
        expect(resolvedState.value.requests).toEqual({})
    })

    it('tool.* emits a derivedToolWork patch and synthesizes legacy tool rows', () => {
        const h = createHubHarness()
        h.setView(rawView({ lastSeq: 2, tools: [{ callId: 'c1', name: 'Bash', status: 'in_progress', input: { command: 'ls' } }] }))
        h.hub.handleBerryEvent('s1', berryEvent({ type: 'tool.updated', tool: { callId: 'c1', name: 'Bash', status: 'in_progress', input: { command: 'ls' } } }, 2, 1_000))
        const patches = () => h.events.filter((event) => event.type === 'session-updated')
        const messages = () => h.events.filter((event) => event.type === 'message-received') as Array<{ message: { id: string; content: Record<string, unknown> } }>
        expect((patches()[0]!.data as Record<string, unknown>).derivedToolWork).toBe(true)
        expect(messages().map((event) => event.message.id)).toEqual(['tool-call:c1'])
        expect(messages()[0]!.message.content).toMatchObject({
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'ls' } }] } } }
        })

        // Completed: the call row is unchanged (deduped) and the result row is added.
        h.setView(rawView({ lastSeq: 3, tools: [{ callId: 'c1', name: 'Bash', status: 'completed', input: { command: 'ls' }, output: 'ok' }] }))
        h.hub.handleBerryEvent('s1', berryEvent({ type: 'tool.completed', tool: { callId: 'c1', name: 'Bash', status: 'completed', input: { command: 'ls' }, output: 'ok' } }, 3, 1_100))
        expect((patches()[1]!.data as Record<string, unknown>).derivedToolWork).toBe(false)
        expect(messages().map((event) => event.message.id)).toEqual(['tool-call:c1', 'tool-result:c1'])
        expect(messages()[1]!.message.content).toMatchObject({
            role: 'agent',
            content: { type: 'output', data: { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok', is_error: false }] } } }
        })
    })

    it('turn.* mirrors active/thinking/activeTurnStartedAt; turn.ended clears them', () => {
        const h = createHubHarness()
        h.setView(rawView({ lastSeq: 5, activeTurn: { turnId: 't1', startedAt: 90, status: 'running' } }))
        h.hub.handleBerryEvent('s1', berryEvent({ type: 'turn.started', trigger: 'user', model: 'm1' }, 5, 1_000))
        expect(h.events[0]!.data).toMatchObject({
            active: true, thinking: true, activeAt: 90, activeTurnStartedAt: 90, updatedAt: 1_000, contentRevision: 5
        })

        h.setView(rawView({ lastSeq: 6, activeTurn: null }))
        h.hub.handleBerryEvent('s1', berryEvent({ type: 'turn.ended', outcome: 'completed' }, 6, 1_300))
        expect(h.events[1]!.data).toMatchObject({
            active: false, thinking: false, activeTurnStartedAt: null, updatedAt: 1_300, contentRevision: 6
        })
    })

    it('session.title.changed patches the cached DTO and emits a full Session record', () => {
        const h = createHubHarness()
        h.hub.markOpen('s1')
        h.hub.handleBerryEvent('s1', berryEvent({ type: 'session.title.changed', title: 'Renamed session' }, 5, 1_100))
        expect(h.patchCalls).toHaveLength(1)
        expect(h.patchCalls[0]).toMatchObject({ sessionId: 's1', patch: { title: 'Renamed session' } })
        expect(h.events[0]).toMatchObject({ type: 'session-updated', sessionId: 's1' })
        const data = h.events[0]!.data as Record<string, unknown>
        expect(data.id).toBe('s1')
        expect((data.metadata as Record<string, unknown>).name).toBe('Renamed session')
        expect(data.active).toBe(false)
        expect(typeof data.metadataVersion).toBe('number')
    })

    it('session.mode.changed patches a whitelisted permissionMode and ignores unknown ones', () => {
        const h = createHubHarness()
        h.hub.handleBerryEvent('s1', berryEvent({ type: 'session.mode.changed', permissionMode: 'acceptEdits', interactionMode: 'default' }, 5, 1_000))
        expect(h.events[0]!.data).toMatchObject({ permissionMode: 'acceptEdits' })
        h.hub.handleBerryEvent('s1', berryEvent({ type: 'session.mode.changed', permissionMode: 'not-a-mode' }, 6, 1_000))
        expect(h.events).toHaveLength(1)
    })

    it('plan.updated projects todos as a versioned patch; plan.removed clears them', () => {
        const h = createHubHarness()
        const plan = {
            planId: 'p1', kind: 'todo_list', status: 'active',
            entries: [{ id: 'e1', content: 'do it', status: 'completed', priority: 'high', activeForm: 'doing it' }]
        }
        h.setView(rawView({ lastSeq: 8, plan }))
        h.hub.handleBerryEvent('s1', berryEvent({ type: 'plan.updated', plan }, 8, 1_000))
        expect(h.events[0]!.data).toMatchObject({
            todos: {
                version: 8,
                value: [{ id: 'e1', content: 'do it', status: 'completed', priority: 'high', activeForm: 'doing it' }]
            }
        })
        h.hub.handleBerryEvent('s1', berryEvent({ type: 'plan.removed', planId: 'p1' }, 9, 1_100))
        expect(h.events[1]!.data).toMatchObject({ todos: { version: 9, value: [] } })
    })

    it('background.* emits backgroundTaskCount/backgroundTasks', () => {
        const h = createHubHarness()
        h.setView(rawView({
            lastSeq: 8,
            background: [
                { taskId: 'b1', kind: 'bash', label: 'build', status: 'running' },
                { taskId: 'b2', kind: 'bash', status: 'completed' }
            ]
        }))
        h.hub.handleBerryEvent('s1', berryEvent({ type: 'background.updated', task: { taskId: 'b1', status: 'running' } }, 8, 1_000))
        expect(h.events[0]!.data).toMatchObject({
            backgroundTaskCount: 1,
            backgroundTasks: [
                { id: 'b1', type: 'bash', description: 'build' },
                { id: 'b2', type: 'bash', description: 'bash' }
            ]
        })
    })
})

describe('CoreEventHub — prompt delivery / queue events', () => {
    it('maps prompt consumed/steered/indeterminate/cancelled/requeued/delivery_verified/wait_changed', () => {
        const h = createHubHarness()
        const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
            [{ type: 'prompt.consumed', clientMessageId: 'l1', localId: 'l1' }, { type: 'messages-consumed', localIds: ['l1'], invokedAt: 1_500 }],
            [{ type: 'prompt.steered', clientMessageId: 'l2' }, { type: 'messages-consumed', localIds: ['l2'], steered: true, invokedAt: 1_500 }],
            [{ type: 'prompt.indeterminate', clientMessageId: 'l3' }, { type: 'messages-indeterminate', localIds: ['l3'] }],
            [{ type: 'prompt.cancelled', localId: 'l4' }, { type: 'message-cancelled', messageId: 'l4', localId: 'l4' }],
            [{ type: 'prompt.requeued', localId: 'l5' }, { type: 'messages-requeued', localIds: ['l5'] }],
            [{ type: 'prompt.delivery_verified', localId: 'l6', verdict: 'held' }, { type: 'delivery-verified', verdicts: [{ localId: 'l6', state: 'held' }] }],
            [{ type: 'prompt.wait_changed', waiting: true, reason: 'queued' }, { type: 'prompt-wait-changed', wait: { reason: 'queued', since: 1_500 } }],
            [{ type: 'prompt.wait_changed', waiting: true, reason: 'machine_capacity', since: 1_200, machineBusy: 8, machineCapacity: 8 }, { type: 'prompt-wait-changed', wait: { reason: 'machine_capacity', since: 1_200, machineBusy: 8, machineCapacity: 8 } }],
            [{ type: 'prompt.wait_changed', waiting: false }, { type: 'prompt-wait-changed', wait: null }],
            [{ type: 'prompt.queued', clientMessageId: 'l7', text: 'hi' }, null as unknown as Record<string, unknown>]
        ]
        for (const [index, [payload, expected]] of cases.entries()) {
            h.events.length = 0
            h.hub.handleBerryEvent('s1', berryEvent(payload, index + 1, 1_500))
            if (expected === null) {
                expect(h.events).toHaveLength(0)
            } else {
                expect(h.events[0]).toMatchObject({ sessionId: 's1', ...expected })
            }
        }
    })

    it("maps session.tasks.changed to the old session-tasks-changed, which makes the web refetch the session's tasks", () => {
        const h = createHubHarness()
        h.hub.handleBerryEvent('s1', berryEvent({ type: 'session.tasks.changed', sessionId: 's1', taskId: 't1', reason: 'taken' }, 3, 1_500))
        expect(h.events).toHaveLength(1)
        expect(h.events[0]).toMatchObject({ type: 'session-tasks-changed', sessionId: 's1' })
    })
})

describe('CoreEventHub — resync signals and unmapped events', () => {
    it('needs_resync asks an opened session for its tail and never empties its window', () => {
        const h = createHubHarness()
        h.fireState([{ type: 'needs_resync', sessionId: 's1', reason: 'seq_gap:4->6' }])
        expect(h.gaps).toEqual([])
        h.fireState([{ type: 'snapshot_applied', sessionId: 's1', epoch: 1 }])
        expect(h.events).toHaveLength(0)

        h.hub.markOpen('s1')
        h.fireState([{ type: 'needs_resync', sessionId: 's1', reason: 'seq_gap:4->6' }])
        expect(h.gaps).toEqual(['s1'])
        // The snapshot that follows says nothing against the rows the window holds.
        h.fireState([{ type: 'snapshot_applied', sessionId: 's1', epoch: 1 }])
        expect(emitted(h).some((event) => event.type === 'messages-invalidated')).toBe(false)
    })

    it('stream_desync notifies onStreamGap for opened sessions; unmapped types are counted', () => {
        const h = createHubHarness()
        h.hub.markOpen('s1')
        h.fireState([{ type: 'stream_desync', sessionId: 's1', streamId: 'st1' }])
        expect(h.gaps).toEqual(['s1'])
        h.hub.handleBerryEvent('s1', berryEvent({ type: 'future.unknown', data: 1 }, 2, 1_000))
        expect(h.events).toHaveLength(0)
        expect(h.hub.diagnostics.unmappedEventTypes.get('future.unknown')).toBe(1)
    })
})

// ---------------------------------------------------------------------------
// Real bridge + fake hub transport integration (WS frames → hub → SyncEvent)
// ---------------------------------------------------------------------------

function snapshotHandler(extraSessions: Record<string, unknown>[] = []): FakeHttpHandler {
    return (req) => {
        if (req.path === '/api/v1/sessions/s1/snapshot') {
            return {
                body: {
                    session: { id: 's1', namespace: 'default', title: 'Session one', epoch: 1, lastSeq: 0, createdAt: 100, updatedAt: 200 },
                    cursor: { epoch: 1, seq: 0 },
                    recentEvents: [],
                    state: { pendingPermissions: [], questions: [], tools: [], mode: { permissionMode: 'default', interactionMode: 'default' } }
                }
            }
        }
        if (req.path === '/api/v1/sessions') {
            return { body: { sessions: extraSessions, nextCursor: null } }
        }
        return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
    }
}

function realBridge(handler: FakeHttpHandler, views: Record<string, unknown>) {
    const recorder = createFetchRecorder(handler)
    const sockets: ReturnType<typeof createEmulatedClient>['sockets'] = []
    const options: BerryCoreBridgeOptions = {
        config: { hubBaseUrl: HUB, token: TOKEN },
        loadClient: async (factory) =>
            createEmulatedClient({
                hubBaseUrl: factory.hubBaseUrl,
                token: factory.token,
                fetchImpl: recorder.fetchImpl,
                views,
                sockets,
                changesByFrame: (frameJson) => {
                    // Simulate the core updating its derived view on live events.
                    const frame = JSON.parse(frameJson) as { params?: { event?: { payload?: Record<string, unknown> } } }
                    const payload = frame.params?.event?.payload
                    if (payload?.type === 'message.delta') {
                        const stream = payload.stream as { streamId?: string }
                        const view = views.s1 as { streams?: Array<{ streamId: string; kind: string; text: string }> } | undefined
                        if (view && stream?.streamId) {
                            view.streams = [{ streamId: stream.streamId, kind: 'text', text: 'hi 😀 你好' }]
                        }
                        if (stream?.streamId) {
                            return [{
                                type: 'stream_delta',
                                sessionId: 's1',
                                streamId: stream.streamId,
                                kind: 'text',
                                offset: 0,
                                delta: typeof payload.delta === 'string' ? payload.delta : '',
                                revision: 1
                            }]
                        }
                    }
                    return []
                }
            }).client,
        reconnect: { baseDelayMs: 5, factor: 1, maxDelayMs: 20, jitter: 0 },
        now: () => 1_000
    }
    return { bridge: new BerryCoreBridge(options), ws: { sockets }, requests: recorder.requests }
}

describe('subscribeCoreEvents — full session over a real bridge + fake WS', () => {
    afterEach(() => {
        vi.useRealTimers()
    })

    it('opens the session, emits connection-changed, maps live WS delta frames, and unsubscribes on dispose', async () => {
        const views: Record<string, unknown> = {
            s1: rawView({ lastSeq: 0, streams: [{ streamId: 'st1', kind: 'text', text: 'hi 😀' }] })
        }
        const { bridge, ws } = realBridge(snapshotHandler(), views)
        const events: Array<Record<string, unknown>> = []
        const gaps: string[] = []
        const disconnects: string[] = []
        const subscription = subscribeCoreEvents({
            bridge,
            scope: 'full',
            sessionId: 's1',
            heartbeatMs: 0,
            onEvent: (event) => { events.push(event as unknown as Record<string, unknown>) },
            onDisconnect: (reason) => { disconnects.push(reason) },
            onStreamGap: (sessionId) => { gaps.push(sessionId) }
        })
        await waitUntil(() => ws.sockets.length > 0)
        const socket = ws.sockets[0]!
        socket.open()
        const hello = socket.framesByMethod('client.hello')[0]!
        socket.receive({ id: hello.id, result: { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 } })
        await waitUntil(() => events.some((event) => event.type === 'connection-changed'))
        expect(events[0]).toMatchObject({
            type: 'connection-changed',
            data: { status: 'connected', subscriptionId: 'core:s1', resume: 'ok' }
        })
        expect(disconnects).toEqual([])

        // Live WS frame: the core view is updated by the fake handle, then the
        // hub maps the BerryEvent to a UTF-16 stream-delta.
        const event = berryEvent({
            type: 'message.delta',
            stream: { streamId: 'st1', kind: 'text' },
            offset: 4,
            delta: ' 你好'
        }, 1, 1_500)
        socket.receive({ method: 'hub.event', params: { sessionId: 's1', event } })
        await flushMicrotasks()
        const delta = events.find((e) => e.type === 'stream-delta')
        expect(delta).toMatchObject({ sessionId: 's1', streamId: 'st1', offset: 5, delta: ' 你好' })

        subscription.dispose()
        expect(socket.framesByMethod('client.unsubscribe').length).toBeGreaterThanOrEqual(1)
        bridge.dispose()
    })

    it('reports disconnect then re-syncs on reconnect, handing the old Web a resume with a gap', async () => {
        const views: Record<string, unknown> = {
            s1: rawView({ lastSeq: 0, streams: [] })
        }
        const { bridge, ws, requests } = realBridge(snapshotHandler(), views)
        const events: Array<Record<string, unknown>> = []
        const disconnects: string[] = []
        const subscription = subscribeCoreEvents({
            bridge,
            scope: 'full',
            sessionId: 's1',
            heartbeatMs: 0,
            onEvent: (event) => { events.push(event as unknown as Record<string, unknown>) },
            onDisconnect: (reason) => { disconnects.push(reason) }
        })
        await waitUntil(() => ws.sockets.length > 0)
        const socket = ws.sockets[0]!
        socket.open()
        const hello = socket.framesByMethod('client.hello')[0]!
        socket.receive({ id: hello.id, result: { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 } })
        await waitUntil(() => events.some((event) => event.type === 'connection-changed'))
        const snapshotCountBefore = requests.filter((r) => r.path.endsWith('/snapshot')).length
        events.length = 0

        socket.serverClose(1006, 'network down')
        await waitUntil(() => disconnects.length === 1)

        // Reconnect timer (500ms) fires → new socket → welcome → resync snapshot.
        await waitUntil(() => ws.sockets.length > 1, 200)
        const second = ws.sockets[1]!
        second.open()
        const hello2 = second.framesByMethod('client.hello')[0]!
        second.receive({ id: hello2.id, result: { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 } })
        await waitUntil(() => events.some((event) => event.type === 'connection-changed' && (event.data as { resume?: string }).resume === 'gap'))
        expect(requests.filter((r) => r.path.endsWith('/snapshot')).length).toBeGreaterThan(snapshotCountBefore)
        // The window is recovered from its tail by the old Web; it is not emptied and rebuilt.
        expect(events.some((event) => event.type === 'messages-invalidated')).toBe(false)

        subscription.dispose()
    })

    it('publishBridgeEvent delivers a facade-synthesized event while subscribed and is a no-op after dispose', async () => {
        const views: Record<string, unknown> = { s1: rawView({ lastSeq: 0, streams: [] }) }
        const { bridge, ws } = realBridge(snapshotHandler(), views)
        const events: Array<Record<string, unknown>> = []
        const subscription = subscribeCoreEvents({
            bridge,
            scope: 'full',
            sessionId: 's1',
            heartbeatMs: 0,
            onEvent: (event) => { events.push(event as unknown as Record<string, unknown>) },
            onDisconnect: () => {}
        })
        await waitUntil(() => ws.sockets.length > 0)
        const socket = ws.sockets[0]!
        socket.open()
        const hello = socket.framesByMethod('client.hello')[0]!
        socket.receive({ id: hello.id, result: { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 } })
        await waitUntil(() => events.some((event) => event.type === 'connection-changed'))
        events.length = 0

        const delivered = publishBridgeEvent(bridge, {
            type: 'messages-consumed',
            sessionId: 's1',
            localIds: ['local-1'],
            invokedAt: 1_234
        } as unknown as Parameters<typeof publishBridgeEvent>[1])
        expect(delivered).toBe(true)
        expect(events).toContainEqual({
            type: 'messages-consumed',
            sessionId: 's1',
            localIds: ['local-1'],
            invokedAt: 1_234
        })

        subscription.dispose()
        expect(publishBridgeEvent(bridge, { type: 'heartbeat', data: { timestamp: 1 } } as unknown as Parameters<typeof publishBridgeEvent>[1])).toBe(false)
        expect(events).toHaveLength(1)
        bridge.dispose()
    })
})

describe('subscribeCoreEvents — global list diff + synthetic handshake', () => {
    it('emits connection-changed, session-updated and session-added from the poll diff', async () => {
        let sessions: Record<string, unknown>[] = [
            { id: 's1', namespace: 'default', title: 'One', epoch: 1, lastSeq: 1, createdAt: 100, updatedAt: 200, status: 'active' }
        ]
        const handler: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions') return { body: { sessions, nextCursor: null } }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }
        const views: Record<string, unknown> = {}
        const { bridge, ws } = realBridge(handler, views)
        // Seed the DTO cache so the first poll is a baseline (no spurious adds).
        await bridge.listSessions({ limit: 500, archived: 'all' })
        const events: Array<Record<string, unknown>> = []
        const subscription = subscribeCoreEvents({
            bridge,
            scope: 'global',
            pollIntervalMs: 15,
            heartbeatMs: 0,
            onEvent: (event) => { events.push(event as unknown as Record<string, unknown>) }
        })
        await waitUntil(() => ws.sockets.length > 0)
        const socket = ws.sockets[0]!
        socket.open()
        const hello = socket.framesByMethod('client.hello')[0]!
        socket.receive({ id: hello.id, result: { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 } })
        await waitUntil(() => events.some((event) => event.type === 'connection-changed'))
        expect(events.find((event) => event.type === 'connection-changed')).toMatchObject({
            data: { subscriptionId: 'core-global', resume: 'gap' }
        })

        // Change a session and add a new one → the next poll emits updates.
        sessions = [
            { id: 's1', namespace: 'default', title: 'One renamed', epoch: 1, lastSeq: 2, createdAt: 100, updatedAt: 300, status: 'active' },
            { id: 's2', namespace: 'default', title: 'Two', epoch: 1, lastSeq: 0, createdAt: 150, updatedAt: 250, status: 'active' }
        ]
        await waitUntil(() => events.some((e) => e.type === 'session-added') && events.some((e) => e.type === 'session-updated'), 300)
        const updated = events.find((e) => e.type === 'session-updated')!
        expect(updated.sessionId).toBe('s1')
        expect((updated.data as { metadata: { name: string } }).metadata.name).toBe('One renamed')
        const added = events.find((e) => e.type === 'session-added')!
        expect(added.sessionId).toBe('s2')

        // Removing a session emits session-removed.
        sessions = [sessions[0]!]
        await waitUntil(() => events.some((e) => e.type === 'session-removed'), 300)
        expect(events.find((e) => e.type === 'session-removed')).toMatchObject({ sessionId: 's2' })

        subscription.dispose()
    })

    it('re-announces a session whose row changed only in availability', async () => {
        // Offline at first: the hub states the machine is offline.
        let sessions: Record<string, unknown>[] = [
            {
                id: 's1', namespace: 'default', machineId: 'home', agent: 'dsh', title: 'One', epoch: 1, lastSeq: 1,
                createdAt: 100, updatedAt: 200, status: 'active',
                availability: { state: 'unavailable', reason: 'machine_offline' }
            }
        ]
        const handler: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions') return { body: { sessions, nextCursor: null } }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }
        const { bridge, ws } = realBridge(handler, {})
        await bridge.listSessions({ limit: 500, archived: 'all' })
        const events: Array<Record<string, unknown>> = []
        const subscription = subscribeCoreEvents({
            bridge,
            scope: 'global',
            pollIntervalMs: 15,
            heartbeatMs: 0,
            onEvent: (event) => { events.push(event as unknown as Record<string, unknown>) }
        })
        await waitUntil(() => ws.sockets.length > 0)
        const socket = ws.sockets[0]!
        socket.open()
        const hello = socket.framesByMethod('client.hello')[0]!
        socket.receive({ id: hello.id, result: { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 } })
        await waitUntil(() => events.some((event) => event.type === 'connection-changed'))
        expect(events.filter((event) => event.type === 'session-updated')).toHaveLength(0)

        // The row is otherwise identical; only the machine's runner came online.
        sessions = [{ ...sessions[0]!, availability: { state: 'ready' } }]
        await waitUntil(() => events.some((e) => e.type === 'session-updated'), 300)
        const updated = events.filter((e) => e.type === 'session-updated')
        expect(updated).toHaveLength(1)
        expect(updated[0]).toMatchObject({ sessionId: 's1', data: { active: true } })

        // Nothing left to announce: an unchanged row is not repeated.
        await new Promise((resolve) => setTimeout(resolve, 60))
        expect(events.filter((e) => e.type === 'session-updated')).toHaveLength(1)

        subscription.dispose()
    })

    it('re-announces a session whose row changed only in its live turn', async () => {
        // A hub restart emptied the hub's memory of running turns; the runner's
        // reconnect put one back. No event was journaled: only the turn differs.
        let sessions: Record<string, unknown>[] = [
            {
                id: 's1', namespace: 'default', machineId: 'home', agent: 'claude', title: 'One', epoch: 1, lastSeq: 1,
                createdAt: 100, updatedAt: 200, status: 'active', thinking: false,
                availability: { state: 'ready' }
            }
        ]
        const handler: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions') return { body: { sessions, nextCursor: null } }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }
        const { bridge, ws } = realBridge(handler, {})
        await bridge.listSessions({ limit: 500, archived: 'all' })
        const events: Array<Record<string, unknown>> = []
        const subscription = subscribeCoreEvents({
            bridge,
            scope: 'global',
            pollIntervalMs: 15,
            heartbeatMs: 0,
            onEvent: (event) => { events.push(event as unknown as Record<string, unknown>) }
        })
        await waitUntil(() => ws.sockets.length > 0)
        const socket = ws.sockets[0]!
        socket.open()
        const hello = socket.framesByMethod('client.hello')[0]!
        socket.receive({ id: hello.id, result: { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 } })
        await waitUntil(() => events.some((event) => event.type === 'connection-changed'))

        sessions = [{
            ...sessions[0]!, thinking: true, activeTurnId: 'turn_7', activeTurnStatus: 'running', activeTurnStartedAt: 150
        }]
        await waitUntil(() => events.some((e) => e.type === 'session-updated'), 300)
        const updated = events.filter((e) => e.type === 'session-updated')
        expect(updated).toHaveLength(1)
        expect(updated[0]).toMatchObject({ sessionId: 's1', data: { active: true, thinking: true } })

        subscription.dispose()
    })

    it('re-announces a session whose only change is its read state', async () => {
        // Another device marked the session read/unread: the watermark and
        // count may stay the same while the manual flag and version move.
        let sessions: Record<string, unknown>[] = [
            {
                id: 's1', namespace: 'default', machineId: 'home', agent: 'claude', title: 'One', epoch: 0, lastSeq: 10,
                transcriptSeq: 10, lastReadSeq: 10, unreadCount: 0, manualUnread: false, readStateVersion: 5,
                createdAt: 100, updatedAt: 200, status: 'active', thinking: false,
                availability: { state: 'ready' }
            }
        ]
        const handler: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions') return { body: { sessions, nextCursor: null } }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }
        const { bridge, ws } = realBridge(handler, {})
        await bridge.listSessions({ limit: 500, archived: 'all' })
        const events: Array<Record<string, unknown>> = []
        const subscription = subscribeCoreEvents({
            bridge,
            scope: 'global',
            pollIntervalMs: 15,
            heartbeatMs: 0,
            onEvent: (event) => { events.push(event as unknown as Record<string, unknown>) }
        })
        await waitUntil(() => ws.sockets.length > 0)
        const socket = ws.sockets[0]!
        socket.open()
        const hello = socket.framesByMethod('client.hello')[0]!
        socket.receive({ id: hello.id, result: { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 } })
        await waitUntil(() => events.some((event) => event.type === 'connection-changed'))

        sessions = [{ ...sessions[0]!, manualUnread: true, readStateVersion: 6 }]
        await waitUntil(() => events.some((e) => e.type === 'session-updated'), 300)
        const updated = events.filter((e) => e.type === 'session-updated')
        expect(updated).toHaveLength(1)
        expect(updated[0]).toMatchObject({
            sessionId: 's1',
            data: { readState: { readRevision: 10, manualUnread: true, version: 6 } }
        })

        subscription.dispose()
    })

    const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
    const scopeAck = { method: 'hub.subscribed', params: { scope: 'namespace', namespace: 'default' } }
    const scopeSubscribe = { method: 'client.subscribe', params: { scope: 'namespace', namespace: 'default' } }
    const notice = (sessionId: string): Record<string, unknown> => ({
        method: 'hub.sessions.changed', params: { sessions: [{ sessionId, reasons: ['session'] }] }
    })

    it('asks the hub for its notices of list changes and reads the list when one comes', async () => {
        let sessions: Record<string, unknown>[] = [
            { id: 's1', namespace: 'default', title: 'One', epoch: 1, lastSeq: 1, createdAt: 100, updatedAt: 200, status: 'active' }
        ]
        const handler: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions') return { body: { sessions, nextCursor: null } }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }
        const { bridge, ws, requests } = realBridge(handler, {})
        await bridge.listSessions({ limit: 500, archived: 'all' })
        const listReads = (): number => requests.filter((request) => request.path === '/api/v1/sessions').length
        const events: Array<Record<string, unknown>> = []
        // No periodic read: only a notice may read the list here.
        const subscription = subscribeCoreEvents({
            bridge,
            scope: 'global',
            namespace: 'default',
            pollIntervalMs: 0,
            noticeDelayMs: 5,
            heartbeatMs: 0,
            onEvent: (event) => { events.push(event as unknown as Record<string, unknown>) }
        })
        await waitUntil(() => ws.sockets.length > 0)
        const socket = ws.sockets[0]!
        socket.open()
        const hello = socket.framesByMethod('client.hello')[0]!
        socket.receive({ id: hello.id, result: { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 } })
        await waitUntil(() => events.some((event) => event.type === 'connection-changed'))

        // Asked of the hub as a notification, so that a hub which knows no
        // scopes answers nothing; until it acknowledges, it is not telling.
        expect(socket.framesByMethod('client.subscribe')).toEqual([scopeSubscribe])
        expect(bridge.sessionsNotices).toBe(false)

        const updated = (): Array<Record<string, unknown>> => events.filter((event) => event.type === 'session-updated')
        sessions = [{ ...sessions[0]!, title: 'One renamed', lastSeq: 2, updatedAt: 300 }]
        await pause(80)
        expect(updated()).toHaveLength(0)

        socket.receive(scopeAck)
        await flushMicrotasks()
        expect(bridge.sessionsNotices).toBe(true)
        const readsBefore = listReads()
        socket.receive(notice('s1'))
        await waitUntil(() => updated().length === 1, 300)
        expect(updated()[0]).toMatchObject({ sessionId: 's1' })

        // Two notices in a row are one reading of the list.
        socket.receive(notice('s1'))
        socket.receive(notice('s1'))
        await pause(60)
        expect(listReads()).toBe(readsBefore + 2)

        // The subscription lasted as long as the connection: it is asked for
        // again, and the hub is not telling until it says so.
        socket.serverClose()
        await waitUntil(() => ws.sockets.length > 1)
        expect(bridge.sessionsNotices).toBe(false)
        const second = ws.sockets[1]!
        second.open()
        const secondHello = second.framesByMethod('client.hello')[0]!
        second.receive({ id: secondHello.id, result: { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 } })
        await waitUntil(() => second.framesByMethod('client.subscribe').length === 1)
        expect(second.framesByMethod('client.subscribe')).toEqual([scopeSubscribe])
        expect(bridge.sessionsNotices).toBe(false)

        subscription.dispose()
        expect(second.framesByMethod('client.unsubscribe')).toEqual([
            { method: 'client.unsubscribe', params: { scope: 'namespace' } }
        ])
    })

    it('announces the first change after the page opened, when the page read its list after the subscription', async () => {
        let sessions: Record<string, unknown>[] = [
            { id: 's1', namespace: 'default', title: 'One', epoch: 1, lastSeq: 1, createdAt: 100, updatedAt: 200, status: 'active' }
        ]
        const handler: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions') return { body: { sessions, nextCursor: null } }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }
        const { bridge, ws } = realBridge(handler, {})
        const events: Array<Record<string, unknown>> = []
        // No periodic read and nothing cached yet: the page's own list has not been read.
        const subscription = subscribeCoreEvents({
            bridge,
            scope: 'global',
            pollIntervalMs: 0,
            noticeDelayMs: 5,
            heartbeatMs: 0,
            onEvent: (event) => { events.push(event as unknown as Record<string, unknown>) }
        })
        await waitUntil(() => ws.sockets.length > 0)
        const socket = ws.sockets[0]!
        socket.open()
        const hello = socket.framesByMethod('client.hello')[0]!
        socket.receive({ id: hello.id, result: { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 } })
        await waitUntil(() => events.some((event) => event.type === 'connection-changed'))

        // The page reads its list (as the App does), then a session changes and the hub says so.
        await bridge.listSessions({ limit: 500, archived: 'all' })
        sessions = [{ ...sessions[0]!, title: 'One renamed', lastSeq: 2, updatedAt: 300 }]
        socket.receive({ method: 'hub.subscribed', params: { scope: 'namespace', namespace: 'default' } })
        socket.receive({ method: 'hub.sessions.changed', params: { sessions: [{ sessionId: 's1', reasons: ['session'] }] } })
        await waitUntil(() => events.some((event) => event.type === 'session-updated'), 300)
        expect(events.find((event) => event.type === 'session-updated')).toMatchObject({ sessionId: 's1' })
        // Nothing else was announced: the rows the page already held are not new to it.
        expect(events.filter((event) => event.type === 'session-added')).toHaveLength(0)
        subscription.dispose()
    })

    it('tells the old Web of a bot change in its two events', async () => {
        const sessions: Record<string, unknown>[] = []
        const handler: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions') return { body: { sessions, nextCursor: null } }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }
        const { bridge, ws } = realBridge(handler, {})
        const events: Array<Record<string, unknown>> = []
        const subscription = subscribeCoreEvents({
            bridge,
            scope: 'global',
            pollIntervalMs: 0,
            noticeDelayMs: 5,
            heartbeatMs: 0,
            onEvent: (event) => { events.push(event as unknown as Record<string, unknown>) }
        })
        await waitUntil(() => ws.sockets.length > 0)
        const socket = ws.sockets[0]!
        socket.open()
        const hello = socket.framesByMethod('client.hello')[0]!
        socket.receive({ id: hello.id, result: { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 } })
        await waitUntil(() => events.some((event) => event.type === 'connection-changed'))

        // The hub names the bots that changed and the items of their ledgers that moved.
        socket.receive({
            method: 'hub.bots.changed',
            params: { changes: [{ botId: 'b1', sessionId: 'sess-home', itemIds: ['i9'] }, { botId: 'b2', sessionId: 'sess-home-2', itemIds: [] }] }
        })
        await waitUntil(() => events.filter((event) => event.type === 'bots-changed').length === 2, 300)
        expect(events.find((event) => event.type === 'bots-changed')).toMatchObject({ botId: 'b1' })
        expect(events.find((event) => event.type === 'bot-items-changed')).toMatchObject({ botId: 'b1', sessionId: 'sess-home', itemId: 'i9' })
        const second = events.filter((event) => event.type === 'bot-items-changed')[1]
        expect(second).toMatchObject({ botId: 'b2', sessionId: 'sess-home-2' })
        expect(second.itemId).toBeUndefined()
        // Not a journal frame: the core is not asked about it, and the list is not re-read for it.
        expect(events.filter((event) => event.type === 'session-updated')).toHaveLength(0)
        subscription.dispose()
    })

    it('reads the list every poll interval until the hub says it tells, and then only now and then', async () => {
        const sessions: Record<string, unknown>[] = [
            { id: 's1', namespace: 'default', title: 'One', epoch: 1, lastSeq: 1, createdAt: 100, updatedAt: 200, status: 'active' }
        ]
        const handler: FakeHttpHandler = (req) => {
            if (req.path === '/api/v1/sessions') return { body: { sessions, nextCursor: null } }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }
        const { bridge, ws, requests } = realBridge(handler, {})
        await bridge.listSessions({ limit: 500, archived: 'all' })
        const listReads = (): number => requests.filter((request) => request.path === '/api/v1/sessions').length
        const subscription = subscribeCoreEvents({
            bridge,
            scope: 'global',
            pollIntervalMs: 15,
            fallbackPollIntervalMs: 400,
            heartbeatMs: 0,
            onEvent: () => { /* the list itself is what is read here */ }
        })
        await waitUntil(() => ws.sockets.length > 0)
        const socket = ws.sockets[0]!
        socket.open()
        const hello = socket.framesByMethod('client.hello')[0]!
        socket.receive({ id: hello.id, result: { hubVersion: 'hub-1', protocolVersion: 1, apiVersion: 1 } })
        await waitUntil(() => listReads() >= 2, 300)

        // The tick that was already set runs; the ones after it wait for the hub's notices.
        const atAck = listReads()
        socket.receive({ method: 'hub.subscribed', params: { scope: 'namespace', namespace: 'default' } })
        await waitUntil(() => listReads() > atAck, 100)
        await pause(200)
        expect(listReads()).toBe(atAck + 1)

        subscription.dispose()
    })
})
// ---------------------------------------------------------------------------
// W1.6 — extended events, tool history, stream settlement / dedupe
// ---------------------------------------------------------------------------

function emitted(h: ReturnType<typeof createHubHarness>) {
    return h.events as Array<{ type: string; sessionId?: string; message?: Record<string, unknown>; data?: Record<string, unknown>; messageId?: string }>
}

function received(h: ReturnType<typeof createHubHarness>) {
    return emitted(h).filter((event) => event.type === 'message-received')
}

describe('W1.6 streams — settled fallback, late deltas, turn.ended', () => {
    it('message.settled emits the final text even when the core timeline row is missing', () => {
        const h = createHubHarness()
        h.hub.handleBerryEvent('s1', fixtureBerryEvent({
            type: 'message.settled',
            stream: { streamId: 'st1', kind: 'text' },
            itemId: 'item-missing',
            finalText: 'settled 😀 text'
        }, { seq: 7, timestamp: 1_700 }))
        expect(emitted(h).map((event) => event.type)).toEqual(['message-received', 'stream-end'])
        expect(received(h)[0]!.message).toMatchObject({ id: 'item-missing', seq: 7, createdAt: 1_700, role: 'assistant', text: 'settled 😀 text' })
        expect((received(h)[0]!.message!.content as Record<string, unknown>).role).toBe('agent')
    })

    it('ignores duplicate settled frames and late deltas for a settled stream', () => {
        const h = createHubHarness()
        h.setView(rawView({
            lastSeq: 2,
            streams: [{ streamId: 'st1', kind: 'text', text: 'hi 😀' }],
            messages: [{ id: 'm1', role: 'assistant', kind: 'message', text: 'hi 😀', streamId: 'st1', seq: 2, timestamp: 1_100 }]
        }))
        const settled = fixtureBerryEvent({ type: 'message.settled', stream: { streamId: 'st1', kind: 'text' }, itemId: 'm1', finalText: 'hi 😀' }, { seq: 2, timestamp: 1_100 })
        h.hub.handleBerryEvent('s1', settled)
        expect(emitted(h).map((event) => event.type)).toEqual(['message-received', 'stream-end'])

        // Same frame replayed (dedupe by epoch+seq+type) — no duplicate output.
        h.hub.handleBerryEvent('s1', settled)
        // A later settled seq for the same id is a new block (a runner restart
        // may number streams again): it is surfaced, not dropped.
        h.hub.handleBerryEvent('s1', fixtureBerryEvent({ type: 'message.settled', stream: { streamId: 'st1', kind: 'text' }, finalText: 'hi 😀' }, { seq: 3, timestamp: 1_500 }))
        expect(emitted(h)).toHaveLength(4)

        // A late delta whose seq is not past the settlement must not reopen a live bubble.
        h.setView(rawView({ lastSeq: 4, streams: [{ streamId: 'st1', kind: 'text', text: 'hi 😀 late' }], messages: [] }))
        h.hub.handleBerryEvent('s1', fixtureBerryEvent({
            type: 'message.delta', stream: { streamId: 'st1', kind: 'text' }, offset: 5, delta: ' late'
        }, { seq: 1, timestamp: 1_600 }))
        expect(emitted(h)).toHaveLength(4)

        // A fresh explicit snapshot for the same stream id revives it.
        h.hub.handleBerryEvent('s1', fixtureBerryEvent({
            type: 'message.snapshot', stream: { streamId: 'st1', kind: 'text' }, offset: 0, revision: 2, text: 'new run'
        }, { seq: 5, timestamp: 1_700 }))
        expect(emitted(h).at(-1)).toMatchObject({ type: 'stream-baseline', streamId: 'st1', text: 'new run' })
    })

    it('turn.ended closes open streams and surfaces the partial text', () => {
        const h = createHubHarness()
        h.setView(rawView({
            lastSeq: 3,
            streams: [{ streamId: 'st1', kind: 'text', text: 'partial reply' }],
            messages: [{ id: 'm-partial', role: 'assistant', kind: 'message', text: 'partial reply', streamId: 'st1', seq: 3, timestamp: 1_700 }]
        }))
        h.hub.markOpen('s1')
        h.hub.handleBerryEvent('s1', fixtureBerryEvent({ type: 'turn.ended', outcome: 'completed' }, { seq: 4, timestamp: 1_800 }))
        expect(emitted(h).map((event) => event.type)).toEqual(['session-updated', 'message-received', 'stream-end'])
        expect(received(h)[0]!.message).toMatchObject({ id: 'm-partial', text: 'partial reply' })
        expect(emitted(h)[2]).toMatchObject({ type: 'stream-end', streamId: 'st1', kind: 'text', finalText: 'partial reply', reason: 'completed' })

        // No second settlement for the same open stream.
        h.hub.handleBerryEvent('s1', fixtureBerryEvent({ type: 'turn.ended', outcome: 'completed' }, { seq: 5, timestamp: 1_900 }))
        expect(emitted(h).filter((event) => event.type === 'stream-end')).toHaveLength(1)
    })
})

describe('W1.6 extended events — goal / error / compaction / usage', () => {
    it('goal.updated / goal.command / goal.cleared project legacy thread-goal events', () => {
        const h = createHubHarness()
        h.setView(rawView({ lastSeq: 1, goal: goalUpdatedPayloadFixture.goal }))
        h.hub.handleBerryEvent('s1', fixtureBerryEvent(goalUpdatedPayloadFixture as unknown as Record<string, unknown>, { seq: 1, timestamp: 2_000 }))
        expect(received(h)[0]!.message).toMatchObject({ id: 'goal:goal-1', createdAt: 2_000 })
        expect(received(h)[0]!.message!.content).toEqual({
            role: 'agent',
            content: { type: 'event', data: { type: 'thread-goal-updated', threadId: 's1', goal: { threadId: 's1', objective: 'Finish W1.6', status: 'active', tokenBudget: 10_000, tokensUsed: 1_234, timeUsedSeconds: 60, createdAt: 1_000, updatedAt: 2_000 } } }
        })

        h.hub.handleBerryEvent('s1', fixtureBerryEvent(goalClearedPayloadFixture as unknown as Record<string, unknown>, { seq: 2, timestamp: 2_500 }))
        expect(received(h)[1]!.message).toMatchObject({ id: 'goal:goal-1' })
        expect(received(h)[1]!.message!.content).toEqual({
            role: 'agent',
            content: { type: 'event', data: { type: 'thread-goal-cleared', threadId: 'goal-1' } }
        })

        // goal.command set without a view goal synthesizes an active goal.
        const cmd = createHubHarness()
        cmd.hub.handleBerryEvent('s1', fixtureBerryEvent(goalCommandPayloadFixture as unknown as Record<string, unknown>, { seq: 1, timestamp: 3_000 }))
        expect(received(cmd)[0]!.message!.id).toBe('goal:command')
        expect((received(cmd)[0]!.message!.content as { content: { data: { goal: { objective: string } } } }).content.data.goal.objective).toBe('Keep going')
    })

    it('error.* folds into one error row: occurred → retry → resolved', () => {
        const h = createHubHarness()
        h.hub.handleBerryEvent('s1', fixtureBerryEvent(errorOccurredPayloadFixture as unknown as Record<string, unknown>, { seq: 1, timestamp: 1_000 }))
        expect(received(h)[0]!.message).toMatchObject({ id: 'error:current' })
        expect(received(h)[0]!.message!.content).toEqual({ role: 'agent', content: { type: 'event', data: { type: 'error', message: 'Upstream overloaded' } } })

        h.hub.handleBerryEvent('s1', fixtureBerryEvent(errorRetryPayloadFixture as unknown as Record<string, unknown>, { seq: 2, timestamp: 1_100 }))
        expect(received(h)[1]!.message).toMatchObject({ id: 'error:current' })
        expect(received(h)[1]!.message!.content).toEqual({
            role: 'agent',
            content: { type: 'event', data: { type: 'api-error', retryAttempt: 1, maxRetries: 3, error: 'Upstream overloaded', retryAfterMs: 500 } }
        })

        h.hub.handleBerryEvent('s1', fixtureBerryEvent(errorResolvedPayloadFixture as unknown as Record<string, unknown>, { seq: 3, timestamp: 1_200 }))
        expect(emitted(h).at(-1)).toEqual({ type: 'message-cancelled', sessionId: 's1', messageId: 'error:current' })
        // A second resolve with nothing pending is counted as an intentional no-op.
        h.hub.handleBerryEvent('s1', fixtureBerryEvent(errorResolvedPayloadFixture as unknown as Record<string, unknown>, { seq: 4, timestamp: 1_300 }))
        expect(h.hub.diagnostics.noopEventTypes.get('error.resolved')).toBe(1)
    })

    it('context.compaction.* builds one compact-summary row and folds failures', () => {
        const h = createHubHarness()
        h.hub.handleBerryEvent('s1', fixtureBerryEvent({ type: 'context.compaction.started', compactionId: 'cmp-1' }, { seq: 1, timestamp: 1_000 }))
        // The start is said in the conversation: one status line, replaced
        // by the outcome when the boundary lands.
        expect(received(h)).toHaveLength(1)
        expect(received(h)[0]!.message!.id).toBe('compaction-started:cmp-1')
        expect(received(h)[0]!.message!.content).toEqual({
            role: 'agent',
            content: { type: 'event', data: { type: 'compaction-started', compactionId: 'cmp-1' } }
        })

        h.hub.handleBerryEvent('s1', fixtureBerryEvent(compactionSummaryPayloadFixture as unknown as Record<string, unknown>, { seq: 2, timestamp: 1_100 }))
        expect(received(h)[1]!.message).toMatchObject({ id: 'compaction:cmp-1' })
        expect(received(h)[1]!.message!.content).toEqual({
            role: 'agent',
            content: { type: 'event', data: { type: 'compact-summary', compactionId: 'cmp-1', summary: 'Earlier turns summarized' } }
        })

        h.hub.handleBerryEvent('s1', fixtureBerryEvent(compactionCompletedPayloadFixture as unknown as Record<string, unknown>, { seq: 3, timestamp: 1_200 }))
        expect(emitted(h)).toContainEqual({ type: 'message-cancelled', sessionId: 's1', messageId: 'compaction-started:cmp-1' })
        expect(received(h)[2]!.message!.content).toEqual({
            role: 'agent',
            content: { type: 'event', data: { type: 'compact-summary', compactionId: 'cmp-1', summary: 'Earlier turns summarized', tokensBefore: 9_000, tokensAfter: 2_000 } }
        })

        h.hub.handleBerryEvent('s1', fixtureBerryEvent({ type: 'context.compaction.failed', compactionId: 'cmp-2', error: 'boom' }, { seq: 4, timestamp: 1_300 }))
        expect(received(h)[3]!.message).toMatchObject({ id: 'compaction:cmp-2' })
        expect(received(h)[3]!.message!.content).toEqual({
            role: 'agent',
            content: { type: 'event', data: { type: 'error', message: 'Context compaction failed: boom' } }
        })
    })

    it('usage.updated feeds the old codex token_count shape; rate limits project warnings/reached', () => {
        const h = createHubHarness()
        h.hub.handleBerryEvent('s1', fixtureBerryEvent(usageUpdatedPayloadFixture as unknown as Record<string, unknown>, { seq: 1, timestamp: 1_000 }))
        const usage = received(h)[0]!.message!
        expect(usage.id).toBe('usage:current')
        expect(usage.content).toEqual({
            role: 'agent',
            content: {
                type: 'codex',
                data: {
                    type: 'token_count',
                    info: {
                        last: { inputTokens: 1_500, outputTokens: 300, cachedInputTokens: 400, cacheCreationInputTokens: 100 },
                        contextTokens: 1_900,
                        modelContextWindow: 200_000,
                        model: 'claude-sonnet'
                    },
                    model: 'claude-sonnet'
                }
            }
        })

        h.hub.handleBerryEvent('s1', fixtureBerryEvent(usageRateLimitPayloadFixture as unknown as Record<string, unknown>, { seq: 2, timestamp: 1_100 }))
        expect(received(h)[1]!.message).toMatchObject({ id: 'rate-limit:current' })
        expect(received(h)[1]!.message!.content).toEqual({
            role: 'agent',
            content: { type: 'event', data: { type: 'limit-reached', endsAt: 1_700_000_000, limitType: 'five_hour' } }
        })
        h.hub.handleBerryEvent('s1', fixtureBerryEvent({ type: 'usage.rate_limit', info: { utilization: 0.82, resetsAt: 1_700_000_000, limitType: 'five_hour' } }, { seq: 3, timestamp: 1_200 }))
        expect(received(h)[2]!.message!.content).toEqual({
            role: 'agent',
            content: { type: 'event', data: { type: 'limit-warning', utilization: 0.82, endsAt: 1_700_000_000, limitType: 'five_hour' } }
        })
    })
})

describe('W1.6 extended events — subagent / workflow / artifact / notice / settings / background', () => {
    it('subagent.* maps to legacy agent-run rows (stable id, updated in place)', () => {
        const h = createHubHarness()
        h.hub.handleBerryEvent('s1', fixtureBerryEvent(subagentStartedPayloadFixture as unknown as Record<string, unknown>, { seq: 1, timestamp: 1_000 }))
        expect(received(h)[0]!.message).toMatchObject({ id: 'subagent:sub-1', createdAt: 1_000 })
        expect(received(h)[0]!.message!.content).toMatchObject({
            role: 'agent',
            content: { type: 'event', data: { type: 'agent-run-start', agentId: 'sub-1', status: 'running', startedAt: 1_000, input: { agentId: 'sub-1', prompt: 'find the bridge', agentType: 'Explore', model: 'claude-haiku' } } }
        })
        h.hub.handleBerryEvent('s1', fixtureBerryEvent(subagentCompletedPayloadFixture as unknown as Record<string, unknown>, { seq: 2, timestamp: 1_500 }))
        expect(received(h)[1]!.message).toMatchObject({ id: 'subagent:sub-1', createdAt: 1_000 })
        expect(received(h)[1]!.message!.content).toMatchObject({
            role: 'agent',
            content: { type: 'event', data: { type: 'agent-run-update', agentId: 'sub-1', status: 'completed', result: 'found bridge files' } }
        })
    })

    it('a running subagent streams live text and reasoning as trace rows, replaced in place and dropped at the end', () => {
        const h = createHubHarness()
        const base = subagentStartedPayloadFixture.subagent
        h.hub.handleBerryEvent('s1', fixtureBerryEvent({
            type: 'subagent.started',
            subagent: { ...base, liveText: 'reading', liveReasoning: 'thinking' }
        } as unknown as Record<string, unknown>, { seq: 1, timestamp: 1_000 }))
        const first = received(h)
        expect(first.map((e) => e.message!.id)).toEqual(['subagent:sub-1', 'subagent:sub-1:live', 'subagent:sub-1:thinking'])
        expect(first[1]!.message!.content).toEqual({
            role: 'agent',
            content: {
                type: 'event',
                data: { type: 'agent-run-trace', agentId: 'sub-1', message: { id: 'live', type: 'message', message: 'reading' } }
            }
        })
        expect((first[2]!.message!.content as Record<string, unknown>).content).toEqual({
            type: 'event',
            data: { type: 'agent-run-trace', agentId: 'sub-1', message: { id: 'thinking', type: 'reasoning', message: 'thinking' } }
        })
        expect((((first[0]!.message!.content as Record<string, unknown>).content as Record<string, unknown>).data as Record<string, unknown>).activity).toBe('reading')

        h.hub.handleBerryEvent('s1', fixtureBerryEvent({
            type: 'subagent.updated',
            subagent: { ...base, status: 'running', liveText: 'reading more\nnext line' }
        } as unknown as Record<string, unknown>, { seq: 2, timestamp: 1_100 }))
        const update = received(h).slice(3)
        expect(update.map((e) => e.message!.id)).toEqual(['subagent:sub-1', 'subagent:sub-1:live'])
        expect(((update[1]!.message!.content as Record<string, unknown>).content as Record<string, Record<string, unknown>>).data.message).toMatchObject({ message: 'reading more\nnext line' })

        h.hub.handleBerryEvent('s1', fixtureBerryEvent(subagentCompletedPayloadFixture as unknown as Record<string, unknown>, { seq: 3, timestamp: 1_500 }))
        const cancelled = emitted(h).filter((event) => event.type === 'message-cancelled') as Array<Record<string, unknown>>
        expect(cancelled.map((event) => event.messageId)).toEqual(['subagent:sub-1:live', 'subagent:sub-1:thinking'])
    })

    it('a subagent child\'s tool call and result project as agent-run-trace rows under its card', () => {
        const h = createHubHarness()
        h.hub.handleBerryEvent('s1', fixtureBerryEvent({
            type: 'tool.started',
            tool: {
                callId: 'subagent:sub-2:call-1',
                nativeCallId: 'call-1',
                name: 'bash',
                title: 'bash',
                status: 'in_progress',
                input: { cmd: 'ls' },
                agentId: 'sub-2'
            }
        } as unknown as Record<string, unknown>, { seq: 1, timestamp: 1_000 }))
        const started = received(h)
        expect(started.map((e) => e.message!.id)).toEqual(['subagent:sub-2:tool:subagent:sub-2:call-1'])
        expect(started[0]!.message!.content).toEqual({
            role: 'agent',
            content: {
                type: 'event',
                data: {
                    type: 'agent-run-trace',
                    agentId: 'sub-2',
                    message: {
                        id: 'subagent:sub-2:call-1',
                        type: 'tool-call',
                        callId: 'subagent:sub-2:call-1',
                        name: 'bash',
                        input: { cmd: 'ls' }
                    }
                }
            }
        })

        h.hub.handleBerryEvent('s1', fixtureBerryEvent({
            type: 'tool.completed',
            tool: {
                callId: 'subagent:sub-2:call-1',
                nativeCallId: 'call-1',
                name: 'bash',
                title: 'bash',
                status: 'completed',
                input: { cmd: 'ls' },
                output: 'file.txt',
                agentId: 'sub-2'
            }
        } as unknown as Record<string, unknown>, { seq: 2, timestamp: 1_200 }))
        const all = received(h)
        expect(all.map((e) => e.message!.id)).toEqual([
            'subagent:sub-2:tool:subagent:sub-2:call-1',
            'subagent:sub-2:tool-result:subagent:sub-2:call-1'
        ])
        expect(all[1]!.message!.content).toEqual({
            role: 'agent',
            content: {
                type: 'event',
                data: {
                    type: 'agent-run-trace',
                    agentId: 'sub-2',
                    message: {
                        id: 'subagent:sub-2:call-1:result',
                        type: 'tool-call-result',
                        callId: 'subagent:sub-2:call-1',
                        output: 'file.txt',
                        is_error: false
                    }
                }
            }
        })
    })

    it('snapshot sync does not emit orphan agent-run-trace rows for terminal subagents', () => {
        const h = createHubHarness()
        h.setToolTimings([
            ['subagent:sub-done:call-1', { firstSeen: 1_000, lastSeen: 1_200 }]
        ])
        h.setView(rawView({
            lastSeq: 10,
            subagents: [
                { agentId: 'sub-done', status: 'completed', title: 'Finished research' }
            ],
            tools: [
                {
                    callId: 'subagent:sub-done:call-1',
                    name: 'bash',
                    status: 'completed',
                    input: { cmd: 'ls' },
                    output: 'ok',
                    agentId: 'sub-done'
                } as unknown as Record<string, unknown>
            ]
        }))

        h.hub.handleStateChanges([{ type: 'snapshot_applied', sessionId: 's1', epoch: 0 }])
        expect(received(h).map((e) => e.message!.id)).toEqual([])
    })

    it('workflow.* projects a readable event row and removes it on workflow.removed', () => {
        const h = createHubHarness()
        h.hub.handleBerryEvent('s1', fixtureBerryEvent(workflowUpdatedPayloadFixture as unknown as Record<string, unknown>, { seq: 1, timestamp: 1_000 }))
        expect(received(h)[0]!.message!.content).toEqual({
            role: 'agent',
            content: {
                type: 'event',
                data: {
                    type: 'workflow',
                    workflowId: 'wf-1',
                    name: 'release-check',
                    status: 'running',
                    phases: [
                        { index: 0, title: 'lint', status: 'completed' },
                        { index: 1, title: 'test', status: 'running' },
                    ],
                },
            }
        })
        expect(received(h)[0]!.message!.text).toBe('Workflow "release-check" running (1/2 phases)')
        h.hub.handleBerryEvent('s1', fixtureBerryEvent(workflowCompletedPayloadFixture as unknown as Record<string, unknown>, { seq: 2, timestamp: 1_200 }))
        expect(received(h)[1]!.message).toMatchObject({ id: 'workflow:wf-1' })
        expect(received(h)[1]!.message!.content).toEqual({
            role: 'agent',
            content: {
                type: 'event',
                data: {
                    type: 'workflow',
                    workflowId: 'wf-1',
                    name: 'release-check',
                    status: 'completed',
                    phases: [
                        { index: 0, title: 'lint', status: 'completed' },
                        { index: 1, title: 'test', status: 'completed' },
                    ],
                    returnValue: 'ok',
                },
            }
        })
        expect(received(h)[1]!.message!.text).toBe('Workflow "release-check" completed (2/2 phases)')
        h.hub.handleBerryEvent('s1', fixtureBerryEvent(workflowRemovedPayloadFixture as unknown as Record<string, unknown>, { seq: 3, timestamp: 1_300 }))
        expect(emitted(h).at(-1)).toEqual({ type: 'message-cancelled', sessionId: 's1', messageId: 'workflow:wf-1' })
    })

    it('artifact.image / artifact.diff / notice / session.settings.changed / background.attention', () => {
        const h = createHubHarness()
        h.setView(rawView({ lastSeq: 1, title: 'T' }))
        h.hub.handleBerryEvent('s1', fixtureBerryEvent(artifactImagePayloadFixture as unknown as Record<string, unknown>, { seq: 1, timestamp: 1_000 }))
        expect(received(h)[0]!.message!.id).toBe('image:img-1')
        expect(received(h)[0]!.message!.content).toEqual({
            role: 'agent',
            content: {
                type: 'codex',
                data: {
                    type: 'generated-image',
                    imageId: 'img-1',
                    id: 'img-1',
                    fileName: 'diagram.png',
                    mimeType: 'image/png'
                }
            },
            meta: { sentFrom: 'cli' }
        })

        h.hub.handleBerryEvent('s1', fixtureBerryEvent(artifactDiffPayloadFixture as unknown as Record<string, unknown>, { seq: 2, timestamp: 1_100 }))
        expect(received(h)[1]!.message!.id).toBe('artifact:diff:call-1')
        expect(received(h)[1]!.message!.content).toEqual({ role: 'agent', content: { type: 'event', data: { type: 'message', message: 'Diff available: src/app.ts' } } })

        h.hub.handleBerryEvent('s1', fixtureBerryEvent(noticePayloadFixture as unknown as Record<string, unknown>, { seq: 3, timestamp: 1_200 }))
        expect(emitted(h).at(-1)).toEqual({
            type: 'toast',
            data: { title: 'Heads up', body: 'Compaction is near', sessionId: 's1', url: '' }
        })

        h.hub.handleBerryEvent('s1', fixtureBerryEvent(sessionSettingsPayloadFixture as unknown as Record<string, unknown>, { seq: 4, timestamp: 1_300 }))
        expect(emitted(h).at(-1)).toMatchObject({
            type: 'session-updated',
            sessionId: 's1',
            data: { model: 'claude-opus-5-5', effort: 'high', serviceTier: 'standard', updatedAt: 1_300 }
        })

        h.hub.handleBerryEvent('s1', fixtureBerryEvent(backgroundAttentionPayloadFixture as unknown as Record<string, unknown>, { seq: 5, timestamp: 1_400 }))
        const tail = emitted(h).slice(-2)
        expect(tail[0]).toMatchObject({ type: 'session-updated', data: { backgroundTaskCount: 0, backgroundTasks: [] } })
        expect(tail[1]).toEqual({
            type: 'toast',
            data: { title: 'Background task needs attention', body: 'watch build', sessionId: 's1', url: '' }
        })
    })

    it('a notice kept in the conversation is a row of the page, not a toast', () => {
        const h = createHubHarness()
        h.setView(rawView({ lastSeq: 1, title: 'T' }))
        const line = 'DSH has sent nothing for 3 minutes and the turn is still open. It may be waiting on the model.'
        h.hub.handleBerryEvent('s1', fixtureBerryEvent(
            { type: 'notice', severity: 'warning', code: 'turn.stalled', source: 'runner', inTranscript: true, message: line },
            { seq: 7, timestamp: 1_200 }
        ))
        const rows = received(h)
        expect(rows).toHaveLength(1)
        expect(rows[0]!.message).toMatchObject({ id: 'notice:1:7', seq: null, localId: null, createdAt: 1_200, invokedAt: null, role: 'assistant', text: null })
        expect(rows[0]!.message!.content).toEqual({ role: 'agent', content: { type: 'event', data: { type: 'message', message: line } } })
        expect(emitted(h).some((event) => event.type === 'toast')).toBe(false)
        // Said again on a replay of the same journal position: still one row.
        h.hub.handleBerryEvent('s1', fixtureBerryEvent(
            { type: 'notice', inTranscript: true, message: line },
            { seq: 7, timestamp: 1_200 }
        ))
        expect(received(h)).toHaveLength(1)
    })

    it('drops DSH long-tool heartbeat notices instead of toasting them every 30s', () => {
        const h = createHubHarness()
        h.setView(rawView({ lastSeq: 1, title: 'T' }))
        for (const message of [
            'DSH is still running a tool (bash): 305s so far without returning.',
            'DSH is still composing a tool call (apply_patch): 42,000 characters of arguments streamed over 90s without committing yet.',
        ]) {
            h.hub.handleBerryEvent('s1', fixtureBerryEvent(
                { type: 'notice', severity: 'warning', message },
                { seq: 8, timestamp: 1_300 }
            ))
        }
        expect(emitted(h).some((event) => event.type === 'toast')).toBe(false)
        expect(received(h)).toHaveLength(0)
    })

    it('tool.failed projects an error tool_result row', () => {
        const h = createHubHarness()
        h.setView(rawView({ lastSeq: 2, tools: [{ callId: 'call-2', name: 'Read', kind: 'read', status: 'failed', input: { file_path: '/nope' }, error: 'ENOENT: no such file' }] }))
        h.hub.handleBerryEvent('s1', fixtureBerryEvent(toolFailedPayloadFixture as unknown as Record<string, unknown>, { seq: 2, timestamp: 1_200 }))
        const rows = received(h)
        expect(rows.map((event) => event.message!.id)).toEqual(['tool-call:call-2', 'tool-result:call-2'])
        expect(rows[1]!.message!.content).toMatchObject({
            content: { data: { message: { content: [{ type: 'tool_result', tool_use_id: 'call-2', content: 'ENOENT: no such file', is_error: true }] } } }
        })
    })

    it('markOpen and snapshot resync replay snapshot tools / goal / errors as legacy rows', () => {
        const h = createHubHarness()
        h.setToolTimings([['c1', { firstSeen: 500, lastSeen: 900 }]])
        h.setView(rawView({
            lastSeq: 9,
            tools: [{ callId: 'c1', name: 'Bash', status: 'completed', input: { command: 'ls' }, output: 'ok' }],
            goal: { goalId: 'g1', threadId: 's1', objective: 'ship', status: 'active' },
            errors: [{ error: { id: 'e1', kind: 'provider_error', message: 'oops' }, resolved: false, timestamp: 900 }]
        }))
        h.hub.markOpen('s1')
        expect(received(h).map((event) => event.message!.id).sort()).toEqual(['error:current', 'goal:g1', 'tool-call:c1', 'tool-result:c1'])

        // Resync: the same synthetic rows are re-projected, and no window is emptied.
        h.events.length = 0
        h.fireState([{ type: 'snapshot_applied', sessionId: 's1', epoch: 1 }])
        expect(emitted(h).some((event) => event.type === 'messages-invalidated')).toBe(false)
        expect(received(h).map((event) => event.message!.id).sort()).toEqual(['error:current', 'goal:g1', 'tool-call:c1', 'tool-result:c1'])
    })

    it('snapshot replay leaves out tools older than the snapshot window (no timing)', () => {
        const h = createHubHarness()
        h.setToolTimings([['recent', { firstSeen: 800, lastSeen: 900 }]])
        h.setView(rawView({
            lastSeq: 9,
            tools: [
                { callId: 'old-1', name: 'Bash', status: 'completed', input: { command: 'ls' }, output: 'ok' },
                { callId: 'old-2', name: 'Read', status: 'completed', input: { path: 'x' }, output: 'y' },
                { callId: 'recent', name: 'Bash', status: 'completed', input: { command: 'pwd' }, output: '/' }
            ]
        }))
        h.hub.markOpen('s1')
        expect(received(h).map((event) => event.message!.id).sort()).toEqual(['tool-call:recent', 'tool-result:recent'])
    })
})


describe('W1.6 protocol fixtures — stream delta/settled + tool lifecycle', () => {
    it('drives message.snapshot/delta/settled fixtures with UTF-16 offsets and one tool card', () => {
        const h = createHubHarness()
        h.setView(rawView({ lastSeq: 5, streams: [{ streamId: 'st-text-1', kind: 'text', text: 'hi 😀' }] }))
        h.hub.handleBerryEvent('s1', streamSnapshotFixture as unknown as Record<string, unknown>)
        expect(emitted(h)[0]).toMatchObject({ type: 'stream-baseline', streamId: 'st-text-1', text: 'hi 😀', seq: 5 })

        h.setView(rawView({ lastSeq: 6, streams: [{ streamId: 'st-text-1', kind: 'text', text: 'hi 😀 你好' }] }))
        h.hub.handleBerryEvent('s1', streamDeltaFixture as unknown as Record<string, unknown>)
        expect(emitted(h)[1]).toMatchObject({ type: 'stream-delta', streamId: 'st-text-1', offset: 'hi 😀'.length, delta: ' 你好', seq: 6 })

        h.setView(rawView({
            lastSeq: 7,
            streams: [],
            messages: [{ id: 'item-1', role: 'assistant', kind: 'message', text: 'Final answer: 42 😀', streamId: 'st-text-1', seq: 7, timestamp: 1_700 }]
        }))
        h.hub.handleBerryEvent('s1', messageSettledFixture as unknown as Record<string, unknown>)
        expect(emitted(h).slice(2).map((event) => event.type)).toEqual(['message-received', 'stream-end'])
        expect(received(h)[0]!.message).toMatchObject({ id: 'item-1', seq: 7, createdAt: 1_700 })
        expect(received(h)[0]!.message!.content).toMatchObject({
            content: { type: 'output', data: { type: 'assistant', streamId: 'st-text-1', message: { content: [{ type: 'text', text: 'Final answer: 42 😀' }] } } }
        })

        // Tool lifecycle from fixtures: started/updated keep the call row only;
        // completed adds the tool_result row.
        const t = createHubHarness()
        t.setView(rawView({ lastSeq: 1, tools: [{ ...toolStartedPayloadFixture.tool }] }))
        t.hub.handleBerryEvent('s1', fixtureBerryEvent(toolStartedPayloadFixture as unknown as Record<string, unknown>, { seq: 1, timestamp: 2_000 }))
        t.setView(rawView({ lastSeq: 2, tools: [{ ...toolUpdatedPayloadFixture.tool }] }))
        t.hub.handleBerryEvent('s1', fixtureBerryEvent(toolUpdatedPayloadFixture as unknown as Record<string, unknown>, { seq: 2, timestamp: 2_100 }))
        expect(received(t).map((event) => event.message!.id)).toEqual(['tool-call:call-1'])
        t.setView(rawView({ lastSeq: 3, tools: [{ ...toolCompletedPayloadFixture.tool }] }))
        t.hub.handleBerryEvent('s1', fixtureBerryEvent(toolCompletedPayloadFixture as unknown as Record<string, unknown>, { seq: 3, timestamp: 2_400 }))
        expect(received(t).map((event) => event.message!.id)).toEqual(['tool-call:call-1', 'tool-result:call-1'])
        expect(received(t)[1]!.message!.content).toMatchObject({
            content: { type: 'output', data: { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'PASS 12 tests', is_error: false }] } } }
        })
        expect(t.hub.diagnostics.unmappedEventTypes.size).toBe(0)
    })
})
