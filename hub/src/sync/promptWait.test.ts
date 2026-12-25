import { describe, expect, it } from 'bun:test'
import type { SyncEvent } from '@berry/protocol/types'
import type { Session } from '@berry/protocol/types'
import { PromptWaitTracker, promptWaitSessionFacts, readPromptWait, type PromptWaitFacts } from './promptWait'

const NOW = 1_800_000_000_000
const MINUTE = 60_000

function facts(overrides: Partial<PromptWaitFacts> = {}): PromptWaitFacts {
    return {
        queuedCount: 1,
        oldestQueuedAt: NOW - MINUTE,
        active: true,
        lifecycleState: 'running',
        agentTurnOpen: false,
        turnStartedAt: null,
        lastProgressAt: null,
        awaitingUser: false,
        attempts: 0,
        ...overrides
    }
}

describe('readPromptWait', () => {
    it('says nothing when nothing waits', () => {
        expect(readPromptWait(facts({ queuedCount: 0, oldestQueuedAt: null }))).toBeNull()
    })

    it('the night of 2026-12-25: a prompt behind a working turn waits for that turn', () => {
        expect(readPromptWait(facts({
            agentTurnOpen: true, turnStartedAt: NOW - 19 * MINUTE, lastProgressAt: NOW - 3_000
        }))).toEqual({
            reason: 'agent_turn', since: NOW - MINUTE, turnStartedAt: NOW - 19 * MINUTE, lastProgressAt: NOW - 3_000
        })
    })

    it('a turn held by a question or an approval waits for the person', () => {
        expect(readPromptWait(facts({ agentTurnOpen: true, awaitingUser: true }))).toEqual({
            reason: 'awaiting_user', since: NOW - MINUTE, lastProgressAt: null
        })
    })

    it('a process that is not there outranks an open turn: the prompt moves when the process is back', () => {
        expect(readPromptWait(facts({ active: false, agentTurnOpen: true }))).toEqual({ reason: 'agent_offline', since: NOW - MINUTE })
    })

    it('a session being brought back is starting, not gone', () => {
        expect(readPromptWait(facts({ active: false, lifecycleState: 'resuming' }))).toEqual({ reason: 'agent_starting', since: NOW - MINUTE })
    })

    it('an archived session is not a process that comes back: nothing moves until a person reopens it (0.2.80)', () => {
        expect(readPromptWait(facts({ active: false, lifecycleState: 'archived', agentTurnOpen: true }))).toEqual({
            reason: 'session_archived', since: NOW - MINUTE
        })
    })

    it('an attached, idle process is being handed the prompt', () => {
        expect(readPromptWait(facts())).toEqual({ reason: 'dispatching', since: NOW - MINUTE })
    })

    it('counts the times it has handed the prompt over again', () => {
        expect(readPromptWait(facts({ attempts: 2 }))).toEqual({ reason: 'dispatching', since: NOW - MINUTE, attempts: 2 })
    })
})

describe('promptWaitSessionFacts', () => {
    const session = {
        active: true,
        updatedAt: NOW,
        metadata: { lifecycleState: 'running' },
        agentState: { controlledByUser: false, requests: {}, completedRequests: {} }
    } as unknown as Session

    it('a question and a permission both hold the turn for the person', () => {
        const asked = { ...session, agentState: { requests: { r1: { tool: 'AskUserQuestion', createdAt: NOW - 1 } } } } as unknown as Session
        const allowed = { ...session, agentState: { requests: { r1: { tool: 'Bash' } } } } as unknown as Session
        expect(promptWaitSessionFacts(asked, true, NOW - 5 * MINUTE, NOW - MINUTE, 0).awaitingUser).toBe(true)
        expect(promptWaitSessionFacts(allowed, true, NOW - 5 * MINUTE, NOW - MINUTE, 0).awaitingUser).toBe(true)
        expect(promptWaitSessionFacts(session, true, NOW - 5 * MINUTE, NOW - MINUTE, 0).awaitingUser).toBe(false)
    })

    it('carries the turn only when the turn is the agent\'s own', () => {
        expect(promptWaitSessionFacts(session, false, NOW - 5 * MINUTE, NOW - MINUTE, 1)).toEqual({
            active: true, lifecycleState: 'running', agentTurnOpen: false, turnStartedAt: null, lastProgressAt: null,
            awaitingUser: false, attempts: 1
        })
        expect(promptWaitSessionFacts(session, true, NOW - 5 * MINUTE, NOW - MINUTE, 1)).toMatchObject({
            agentTurnOpen: true, turnStartedAt: NOW - 5 * MINUTE, lastProgressAt: NOW - MINUTE
        })
    })
})

function tracker(initial: Record<string, PromptWaitFacts | null>, stored: string[] = []) {
    const state = new Map<string, PromptWaitFacts | null>(Object.entries(initial))
    const events: SyncEvent[] = []
    let queueReads = 0
    const instance = new PromptWaitTracker({
        sessionsWithQueuedPrompts: () => [...new Set([
            ...stored,
            ...[...state.entries()].filter(([, value]) => (value?.queuedCount ?? 0) > 0).map(([id]) => id)
        ])],
        queuedPromptsOf: (sessionId) => {
            queueReads += 1
            const value = state.get(sessionId)
            return { count: value?.queuedCount ?? 0, oldestCreatedAt: value?.oldestQueuedAt ?? null }
        },
        sessionFactsOf: (sessionId) => {
            const value = state.get(sessionId)
            if (!value) return null
            const { queuedCount: _count, oldestQueuedAt: _oldest, ...rest } = value
            return rest
        },
        publish: (event) => { events.push(event) }
    })
    return { instance, events, state, queueReads: () => queueReads }
}

describe('PromptWaitTracker', () => {
    it('announces a wait once, and again only when what it waits for changes', () => {
        const { instance, events, state } = tracker({ s1: facts({ agentTurnOpen: true, turnStartedAt: NOW - 2 * MINUTE, lastProgressAt: NOW - 1_000 }) })
        instance.refresh('s1')
        instance.refresh('s1')
        instance.sweep()
        expect(events).toEqual([{
            type: 'prompt-wait-changed', sessionId: 's1',
            wait: { reason: 'agent_turn', since: NOW - MINUTE, turnStartedAt: NOW - 2 * MINUTE, lastProgressAt: NOW - 1_000 }
        }])
        // The agent produced something: the person is told the turn is alive.
        state.set('s1', facts({ agentTurnOpen: true, turnStartedAt: NOW - 2 * MINUTE, lastProgressAt: NOW }))
        instance.sweep()
        expect(events).toHaveLength(2)
        // The turn gave way to a question: a different wait.
        state.set('s1', facts({ agentTurnOpen: true, awaitingUser: true, turnStartedAt: NOW - 2 * MINUTE, lastProgressAt: NOW }))
        instance.sweep()
        expect(events[2]).toMatchObject({ wait: { reason: 'awaiting_user' } })
    })

    it('says null once when the last prompt is taken, and nothing more', () => {
        const { instance, events, state } = tracker({ s1: facts() })
        instance.sweep()
        expect(events).toHaveLength(1)
        expect(instance.currentOf('s1')).toEqual({ reason: 'dispatching', since: NOW - MINUTE })
        state.set('s1', facts({ queuedCount: 0, oldestQueuedAt: null }))
        instance.sweep()
        expect(events).toEqual([
            { type: 'prompt-wait-changed', sessionId: 's1', wait: { reason: 'dispatching', since: NOW - MINUTE } },
            { type: 'prompt-wait-changed', sessionId: 's1', wait: null }
        ])
        expect(instance.currentOf('s1')).toBeUndefined()
        instance.sweep()
        expect(events).toHaveLength(2)
    })

    it('says nothing about a session that never had a queue', () => {
        const { instance, events } = tracker({ idle: facts({ queuedCount: 0, oldestQueuedAt: null }) })
        instance.sweep()
        instance.refresh('idle')
        instance.refresh('unknown')
        expect(events).toEqual([])
    })

    it('the list reads the last sweep, and never the store', () => {
        const { instance, queueReads } = tracker({ s1: facts(), s2: facts({ active: false }) })
        instance.sweep()
        expect(queueReads()).toBe(2)
        expect(instance.currentOf('s1')).toEqual({ reason: 'dispatching', since: NOW - MINUTE })
        expect(instance.currentOf('s2')).toEqual({ reason: 'agent_offline', since: NOW - MINUTE })
        for (let i = 0; i < 100; i += 1) {
            expect(instance.currentOf('s1')).toBeDefined()
            expect(instance.currentOf('s3')).toBeUndefined()
        }
        expect(queueReads()).toBe(2)
    })

    it('a prompt the store holds for a session the cache does not have is not spoken of', () => {
        const { instance, events } = tracker({}, ['ghost'])
        instance.sweep()
        expect(events).toEqual([])
        expect(instance.currentOf('ghost')).toBeUndefined()
    })
})
