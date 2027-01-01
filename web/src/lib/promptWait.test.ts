import { describe, expect, it } from 'vitest'
import type { QueuedPromptWait } from '@berry/protocol'
import {
    DISPATCH_STUCK_MS,
    TURN_SILENCE_MS,
    notePromptWaitSaid,
    promptWaitNextChangeAt,
    promptWaitNotice,
    promptWaitSaidSince,
    samePromptWait
} from '@/lib/promptWait'

const NOW = 1_800_000_000_000
const MINUTE = 60_000

const wait = (over: Partial<QueuedPromptWait>): QueuedPromptWait => ({ reason: 'agent_turn', since: NOW - MINUTE, lastProgressAt: NOW - 1_000, ...over })

describe('promptWaitNotice', () => {
    it('a prompt behind a working turn waits for the turn, however long it has waited', () => {
        expect(promptWaitNotice(wait({ since: NOW - 19.5 * MINUTE, turnStartedAt: NOW - 20 * MINUTE }), NOW))
            .toEqual({ key: 'queuedMessages.waitTurn' })
    })

    it('a turn that has produced nothing for three minutes is said to be, in minutes', () => {
        expect(promptWaitNotice(wait({ lastProgressAt: NOW - TURN_SILENCE_MS }), NOW))
            .toEqual({ key: 'queuedMessages.waitTurnSilent', params: { minutes: 3 } })
        expect(promptWaitNotice(wait({ lastProgressAt: NOW - TURN_SILENCE_MS + 1 }), NOW)).toEqual({ key: 'queuedMessages.waitTurn' })
        expect(promptWaitNotice(wait({ lastProgressAt: NOW - 7.9 * MINUTE }), NOW))
            .toEqual({ key: 'queuedMessages.waitTurnSilent', params: { minutes: 7 } })
        // Of a turn the hub has no measure of, nothing quiet is said.
        expect(promptWaitNotice(wait({ lastProgressAt: null }), NOW)).toEqual({ key: 'queuedMessages.waitTurn' })
        expect(promptWaitNotice(wait({ lastProgressAt: undefined }), NOW)).toEqual({ key: 'queuedMessages.waitTurn' })
    })

    it('names a full machine as a slot wait, not as a turn or a hand-over', () => {
        const slotWait = wait({ reason: 'machine_capacity', since: NOW - 6 * MINUTE, machineBusy: 8, machineCapacity: 8 })
        expect(promptWaitNotice(slotWait, NOW)).toEqual({ key: 'queuedMessages.waitMachineCapacity' })
        expect(promptWaitNextChangeAt(slotWait, NOW)).toBeNull()
        // The capacity numbers are part of the wait identity: a newly freed slot changes the sentence's data.
        expect(samePromptWait(slotWait, { ...slotWait, machineBusy: 7 })).toBe(false)
    })

    it('waits for the person, for a process to start, and for a process to come back', () => {
        expect(promptWaitNotice(wait({ reason: 'awaiting_user' }), NOW)).toEqual({ key: 'queuedMessages.waitUser' })
        expect(promptWaitNotice(wait({ reason: 'agent_starting', since: NOW - 10 * MINUTE }), NOW)).toEqual({ key: 'queuedMessages.waitStarting' })
        expect(promptWaitNotice(wait({ reason: 'agent_offline', since: NOW - 10 * MINUTE }), NOW)).toEqual({ key: 'queuedMessages.waitOffline' })
        // No process comes back to an archived session: it waits for a person to reopen it (2026-12-25: the only three
        // prompts waiting on the production hub were all in archived sessions, and 0.2.79 said the agent was coming).
        expect(promptWaitNotice(wait({ reason: 'session_archived', since: NOW - 10 * MINUTE }), NOW)).toEqual({ key: 'queuedMessages.waitArchived' })
    })

    it('a prompt being handed over is through in a moment; a minute, or the hub out of tries, is stuck', () => {
        expect(promptWaitNotice(wait({ reason: 'dispatching', since: NOW - 10_000 }), NOW)).toEqual({ key: 'queuedMessages.waitDispatch' })
        expect(promptWaitNotice(wait({ reason: 'dispatching', since: NOW - DISPATCH_STUCK_MS }), NOW))
            .toEqual({ key: 'queuedMessages.waitStuck', params: { minutes: 1 } })
        expect(promptWaitNotice(wait({ reason: 'dispatching', attempts: 1 }), NOW))
            .toEqual({ key: 'queuedMessages.waitDispatchRetry', params: { attempts: 1 } })
        expect(promptWaitNotice(wait({ reason: 'dispatching', attempts: 2, since: NOW - 3 * MINUTE }), NOW))
            .toEqual({ key: 'queuedMessages.waitDispatchRetry', params: { attempts: 2 } })
        expect(promptWaitNotice(wait({ reason: 'dispatching', attempts: 3, since: NOW - 3 * MINUTE }), NOW))
            .toEqual({ key: 'queuedMessages.waitStuck', params: { minutes: 3 } })
        // Nothing says when the prompt arrived: no age is invented, and never a huge one.
        expect(promptWaitNotice(wait({ reason: 'dispatching', since: 0 }), NOW)).toEqual({ key: 'queuedMessages.waitDispatch' })
        expect(promptWaitNotice(wait({ reason: 'dispatching', since: 0, attempts: 3 }), NOW)).toEqual({ key: 'queuedMessages.waitStuck', params: { minutes: 1 } })
    })
})

describe('promptWaitNextChangeAt', () => {
    it('wakes a waiting row when the turn goes quiet, and then every minute for its number', () => {
        const working = wait({ lastProgressAt: NOW - MINUTE })
        expect(promptWaitNextChangeAt(working, NOW)).toBe(working.lastProgressAt! + TURN_SILENCE_MS)
        const quiet = wait({ lastProgressAt: NOW - 5 * MINUTE })
        // The mocked clock reads whole minutes: the next one is a minute away.
        expect(promptWaitNextChangeAt(quiet, NOW)).toBe(NOW + MINUTE)
        expect(promptWaitNextChangeAt(wait({ lastProgressAt: null }), NOW)).toBeNull()
    })

    it('wakes a row being handed over when that has taken a minute, and never for a wait only someone else can end', () => {
        expect(promptWaitNextChangeAt(wait({ reason: 'dispatching', since: NOW - 10_000 }), NOW)).toBe(NOW - 10_000 + DISPATCH_STUCK_MS)
        expect(promptWaitNextChangeAt(wait({ reason: 'awaiting_user' }), NOW)).toBeNull()
        expect(promptWaitNextChangeAt(wait({ reason: 'agent_starting' }), NOW)).toBeNull()
        expect(promptWaitNextChangeAt(wait({ reason: 'agent_offline' }), NOW)).toBeNull()
        expect(promptWaitNextChangeAt(wait({ reason: 'session_archived' }), NOW)).toBeNull()
        expect(promptWaitNextChangeAt(wait({ reason: 'machine_capacity' }), NOW)).toBeNull()
    })
})

describe('samePromptWait', () => {
    const base = wait({ turnStartedAt: NOW - 2 * MINUTE })
    it('is the same sentence for the same facts, and another for any fact that moved', () => {
        expect(samePromptWait(base, { ...base })).toBe(true)
        expect(samePromptWait(undefined, undefined)).toBe(true)
        expect(samePromptWait(null, null)).toBe(true)
        expect(samePromptWait(base, null)).toBe(false)
        expect(samePromptWait(undefined, null)).toBe(false)
        expect(samePromptWait(base, { ...base, lastProgressAt: NOW })).toBe(false)
        expect(samePromptWait(base, { ...base, reason: 'awaiting_user', lastProgressAt: null })).toBe(false)
    })
})

describe('what the stream last said', () => {
    it('answers only for a read that began before it was said', () => {
        const id = 'said-' + Math.random().toString(36).slice(2, 8)
        expect(promptWaitSaidSince(id, NOW - 1)).toBeUndefined()
        const said = wait({ reason: 'dispatching' })
        notePromptWaitSaid(id, said, NOW)
        expect(promptWaitSaidSince(id, NOW - 1)).toBe(said)
        // A read that began after: the stream's answer is not newer than what it will bring.
        expect(promptWaitSaidSince(id, NOW + 1)).toBeUndefined()
        notePromptWaitSaid(id, null, NOW + 2)
        expect(promptWaitSaidSince(id, NOW)).toBeNull()
    })
})
