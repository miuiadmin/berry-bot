import { describe, expect, it } from 'bun:test'
import { SessionPatchSchema, SessionSchema } from '@berry/protocol/schemas'
import type { AgentState, AgentStateCompletedRequest, Metadata, Session, SyncEvent } from '@berry/protocol/types'
import {
    CLIENT_COMPLETED_REQUEST_ARGUMENTS_MAX_BYTES,
    CLIENT_MAX_COMPLETED_REQUESTS,
    CLIENT_OMITTED_METADATA_KEYS,
    computeSessionDetailWeakEtag,
    toClientAgentState,
    toClientSession,
    toClientSessionMetadata,
    toSummaryOnlySessionUpdatedEvent
} from './clientSession'

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'session-1',
        namespace: 'default',
        seq: 1,
        createdAt: 100,
        updatedAt: 200,
        active: true,
        activeAt: 200,
        metadata: {
            path: '/work/project',
            host: 'dev-box.example.com',
            flavor: 'claude',
            summary: { text: 'Test session', updatedAt: 200 }
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 0,
        model: null,
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        ...overrides
    }
}

describe('toClientSession / toClientSessionMetadata / toClientAgentState (R3-05)', () => {
    it('strips all 13 CLI-internal metadata keys without mutating input and keeps client-read fields', () => {
        const metadata: Metadata = {
            path: '/work/project',
            host: 'dev-box.example.com',
            flavor: 'pi',
            name: 'Keep Me',
            tools: ['Read', 'Write'],
            conversationHistoryPoints: { 'local-1': true },
            conversationHistoryEntryIds: { 'local-1': 'entry-1' },
            conversationHistoryTurns: { 'local-1': 'turn-1' },
            conversationHistoryIndexes: { 'local-1': 0 },
            opencodeHistoryCheckpoint: {
                sessionId: 'oc-1',
                messageIds: ['m1'],
                userMessageIds: ['u1']
            },
            opencodeWorkerProcess: { workerId: 'w1', pid: 42, startMarker: 'marker-1' },
            happyToolsDir: '/tmp/tools',
            happyLibDir: '/tmp/lib',
            happyHomeDir: '/tmp/home',
            hostStartMarker: 'start-1',
            titleSuggestionTurn: { first: true, completed: true },
            titleSuggestionAutoAttemptedAt: 123456,
            jobsAcceptedFromSessionIds: ['old-session-1'],
            jobKeyRedirects: { 'old-session-1/job': 'job-2' }
        }
        const before = structuredClone(metadata)

        const projected = toClientSessionMetadata(metadata)
        expect(projected).not.toBeNull()
        for (const key of CLIENT_OMITTED_METADATA_KEYS) {
            expect(key in (projected as Record<string, unknown>)).toBe(false)
        }
        // Client-read fields remain untouched.
        expect(projected?.path).toBe('/work/project')
        expect(projected?.name).toBe('Keep Me')
        expect(projected?.tools).toEqual(['Read', 'Write'])
        expect(projected?.conversationHistoryPoints).toEqual({ 'local-1': true })
        // Input object was never mutated.
        expect(metadata).toEqual(before)

        // Clean metadata returns original reference (no-op fast path).
        const clean: Metadata = { path: '/work', host: 'box.example.com' }
        expect(toClientSessionMetadata(clean)).toBe(clean)
        expect(toClientSessionMetadata(null)).toBeNull()
    })

    it('trims completedRequests to the newest 30 by completedAt desc and omits >512B non-interactive arguments while preserving interactive tools', () => {
        const completedRequests: Record<string, AgentStateCompletedRequest> = {}
        for (let i = 1; i <= 40; i += 1) {
            completedRequests[`req-${i}`] = {
                tool: 'Bash',
                arguments: { command: `echo ${i}` },
                createdAt: i * 10,
                completedAt: i * 100,
                status: 'approved'
            }
        }
        const hugePayload = 'x'.repeat(CLIENT_COMPLETED_REQUEST_ARGUMENTS_MAX_BYTES + 200)
        // Make req-40 a large non-interactive tool call (>512 B)
        completedRequests['req-40'] = {
            tool: 'Write',
            arguments: { file_path: '/tmp/big.txt', content: hugePayload },
            createdAt: 400,
            completedAt: 4000,
            status: 'approved'
        }
        // Make req-39 a large AskUserQuestion (interactive -> must KEEP arguments!)
        completedRequests['req-39'] = {
            tool: 'AskUserQuestion',
            arguments: { questions: [{ question: hugePayload, options: [] }] },
            createdAt: 390,
            completedAt: 3900,
            status: 'resolved'
        }
        // Make req-38 a large request_user_input (interactive -> must KEEP arguments!)
        completedRequests['req-38'] = {
            tool: 'request_user_input',
            arguments: { questions: [{ id: 'q1', prompt: hugePayload }] },
            createdAt: 380,
            completedAt: 3800,
            status: 'resolved'
        }

        const agentState: AgentState = {
            controlledByUser: false,
            requests: {
                pending1: { tool: 'Write', arguments: { content: hugePayload }, createdAt: 5000 }
            },
            completedRequests
        }
        const before = structuredClone(agentState)

        const projected = toClientAgentState(agentState)!
        const keys = Object.keys(projected.completedRequests ?? {})
        expect(keys).toHaveLength(CLIENT_MAX_COMPLETED_REQUESTS)
        // Oldest 10 (req-1..req-10) dropped; newest 30 (req-11..req-40) retained.
        expect(keys).not.toContain('req-1')
        expect(keys).not.toContain('req-10')
        expect(keys).toContain('req-11')
        expect(keys).toContain('req-40')

        // Large non-interactive arguments omitted + marked.
        expect(projected.completedRequests!['req-40']!.arguments).toBeUndefined()
        expect(projected.completedRequests!['req-40']!.argumentsOmitted).toBe(true)
        // Small non-interactive arguments preserved.
        expect(projected.completedRequests!['req-37']!.arguments).toEqual({ command: 'echo 37' })
        expect(projected.completedRequests!['req-37']!.argumentsOmitted).toBeUndefined()
        // Interactive tools keep large arguments verbatim.
        expect(projected.completedRequests!['req-39']!.arguments).toEqual({ questions: [{ question: hugePayload, options: [] }] })
        expect(projected.completedRequests!['req-39']!.argumentsOmitted).toBeUndefined()
        expect(projected.completedRequests!['req-38']!.arguments).toEqual({ questions: [{ id: 'q1', prompt: hugePayload }] })
        expect(projected.completedRequests!['req-38']!.argumentsOmitted).toBeUndefined()
        // Active pending requests are never trimmed.
        expect(projected.requests?.pending1?.arguments).toEqual({ content: hugePayload })
        // Input never mutated.
        expect(agentState).toEqual(before)

        // Projected full session validates cleanly against SessionSchema.
        const clientSession = toClientSession(makeSession({ agentState }))
        const parsed = SessionSchema.parse(clientSession)
        expect(parsed.agentState?.completedRequests?.['req-40']?.argumentsOmitted).toBe(true)
    })

    it('computeSessionDetailWeakEtag is stable across activeAt heartbeats and changes on version/state mutations', () => {
        const base = makeSession({ activeAt: 1000, metadataVersion: 3, agentStateVersion: 5, thinking: false })
        const tagBase = computeSessionDetailWeakEtag(base)
        expect(tagBase).toMatch(/^W\/"[A-Za-z0-9_-]{22}"$/)

        // Heartbeat activeAt advances -> ETag stays identical.
        expect(computeSessionDetailWeakEtag({ ...base, activeAt: 21_000 })).toBe(tagBase)

        // Real mutations invalidate the ETag.
        expect(computeSessionDetailWeakEtag({ ...base, metadataVersion: 4 })).not.toBe(tagBase)
        expect(computeSessionDetailWeakEtag({ ...base, agentStateVersion: 6 })).not.toBe(tagBase)
        expect(computeSessionDetailWeakEtag({ ...base, contentRevision: 1 })).not.toBe(tagBase)
        expect(computeSessionDetailWeakEtag({ ...base, thinking: true })).not.toBe(tagBase)
        expect(computeSessionDetailWeakEtag({ ...base, model: 'claude-opus-4-6' })).not.toBe(tagBase)
    })

    it('computeSessionDetailWeakEtag moves with what a waiting prompt waits for, and only when there is one', () => {
        const base = makeSession({ thinking: true })
        const tagBase = computeSessionDetailWeakEtag(base)
        // Nothing waits, in either way of saying it.
        expect(computeSessionDetailWeakEtag(base, undefined)).toBe(tagBase)
        expect(computeSessionDetailWeakEtag(base, null)).toBe(tagBase)

        const waiting = computeSessionDetailWeakEtag(base, { reason: 'agent_turn', since: 1_000, lastProgressAt: 2_000 })
        expect(waiting).not.toBe(tagBase)
        // Every fact the body would carry moves the validator with it.
        expect(computeSessionDetailWeakEtag(base, { reason: 'awaiting_user', since: 1_000, lastProgressAt: 2_000 })).not.toBe(waiting)
        expect(computeSessionDetailWeakEtag(base, { reason: 'agent_turn', since: 1_001, lastProgressAt: 2_000 })).not.toBe(waiting)
        expect(computeSessionDetailWeakEtag(base, { reason: 'agent_turn', since: 1_000, lastProgressAt: 2_001 })).not.toBe(waiting)
        expect(computeSessionDetailWeakEtag(base, { reason: 'agent_turn', since: 1_000, turnStartedAt: 500, lastProgressAt: 2_000 })).not.toBe(waiting)
        expect(computeSessionDetailWeakEtag(base, { reason: 'dispatching', since: 1_000 })).not.toBe(waiting)
        expect(computeSessionDetailWeakEtag(base, { reason: 'dispatching', since: 1_000, attempts: 1 })).not.toBe(waiting)
    })

    it('toSummaryOnlySessionUpdatedEvent slims both full Session and versioned SessionPatch payloads', () => {
        const fullSessionEvent: Extract<SyncEvent, { type: 'session-updated' }> = {
            type: 'session-updated',
            sessionId: 'session-1',
            namespace: 'default',
            data: makeSession({
                metadata: {
                    path: '/work/project',
                    host: 'dev-box.example.com',
                    tools: Array.from({ length: 80 }, (_, i) => `tool_${i}`),
                    conversationHistoryEntryIds: { a: 'b' },
                    happyHomeDir: '/tmp/berry-bot'
                },
                agentState: {
                    controlledByUser: false,
                    requests: { r1: { tool: 'AskUserQuestion', arguments: { q: 1 }, createdAt: 10 } },
                    completedRequests: {
                        c1: { tool: 'Bash', arguments: { command: 'ls' }, status: 'approved', completedAt: 20 }
                    }
                }
            })
        }

        const slimFull = toSummaryOnlySessionUpdatedEvent(fullSessionEvent)
        const slimFullData = slimFull.data as Session
        expect(slimFullData.metadata?.tools).toBeUndefined()
        expect(slimFullData.metadata?.conversationHistoryEntryIds).toBeUndefined()
        expect(slimFullData.metadata?.happyHomeDir).toBeUndefined()
        expect(slimFullData.metadata?.path).toBe('/work/project')
        expect(slimFullData.agentState?.completedRequests).toBeUndefined()
        expect(slimFullData.agentState?.requests?.r1?.tool).toBe('AskUserQuestion')
        expect(SessionSchema.safeParse(slimFullData).success).toBe(true)
        // Original event untouched.
        expect((fullSessionEvent.data as Session).metadata?.tools).toHaveLength(80)
        expect((fullSessionEvent.data as Session).agentState?.completedRequests?.c1).toBeDefined()

        const patchEvent: Extract<SyncEvent, { type: 'session-updated' }> = {
            type: 'session-updated',
            sessionId: 'session-1',
            namespace: 'default',
            data: {
                metadata: {
                    version: 7,
                    value: {
                        path: '/work/project',
                        host: 'dev-box.example.com',
                        tools: ['Read', 'Write'],
                        hostStartMarker: 'marker-1',
                        jobsAcceptedFromSessionIds: ['s-old']
                    }
                },
                agentState: {
                    version: 9,
                    value: {
                        controlledByUser: false,
                        requests: { r2: { tool: 'Bash', arguments: { cmd: 'pwd' }, createdAt: 30 } },
                        completedRequests: {
                            c2: { tool: 'Write', arguments: { content: 'huge' }, status: 'approved', completedAt: 40 }
                        }
                    }
                }
            }
        }

        const slimPatch = toSummaryOnlySessionUpdatedEvent(patchEvent)
        const parsedPatch = SessionPatchSchema.parse(slimPatch.data)
        expect(parsedPatch.metadata?.version).toBe(7)
        expect(parsedPatch.metadata?.value?.tools).toBeUndefined()
        expect(parsedPatch.metadata?.value?.hostStartMarker).toBeUndefined()
        expect(parsedPatch.metadata?.value?.jobsAcceptedFromSessionIds).toBeUndefined()
        expect(parsedPatch.agentState?.version).toBe(9)
        expect(parsedPatch.agentState?.value?.completedRequests).toBeUndefined()
        expect(parsedPatch.agentState?.value?.requests?.r2?.tool).toBe('Bash')
    })
})
