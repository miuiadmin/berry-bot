import { describe, expect, it } from 'vitest'
import { AGENT_RECORD_FLAVORS, judgeByAgentRecord, type AgentRecord } from './deliveryEvidence'

const digestOf = (letter: string): string => letter.repeat(64)

const WRITTEN_AT = 1_000_000
/** A clock reading well after the grace that follows a write. */
const LATER = WRITTEN_AT + 60_000
const written = { digest: digestOf('a'), session: 'native-1', at: WRITTEN_AT }

const record = (entries: AgentRecord['entries'], complete = true): AgentRecord => ({ entries, complete, clockSlackMs: 5_000 })

describe('judgeByAgentRecord', () => {
    /** A record that may drop prompts: it can prove a prompt was taken, never that one was not. */
    const partial = (entries: AgentRecord['entries']): AgentRecord => record(entries, false)

    it('reads the same words twice as two prompts: an entry older than the write belongs to the other one', () => {
        // "continue" was sent an hour ago and ran. It was sent again just before the process died. The hour-old entry
        // is not evidence that the second one was taken.
        const stale = [{ digest: digestOf('a'), at: WRITTEN_AT - 60 * 60_000 }]
        expect(judgeByAgentRecord(written, partial(stale))).toBe('unknown')
        // From a record that cannot have missed the second one, the same entries say it never arrived.
        expect(judgeByAgentRecord(written, record(stale))).toBe('absent')
    })

    it('counts an entry from the moment the prompt was written down, a little before it included', () => {
        // The agent's own clock reading for the entry may trail the write by its resolution.
        expect(judgeByAgentRecord(written, partial([{ digest: digestOf('a'), at: WRITTEN_AT }]))).toBe('invoked')
        expect(judgeByAgentRecord(written, partial([{ digest: digestOf('a'), at: WRITTEN_AT - 5_000 }]))).toBe('invoked')
        expect(judgeByAgentRecord(written, partial([{ digest: digestOf('a'), at: WRITTEN_AT - 5_001 }]))).toBe('unknown')
    })

    it('matches on the id the launcher chose, whatever the record says about the time', () => {
        expect(judgeByAgentRecord({ ...written, nativeId: 'uuid-7' }, partial([{ nativeId: 'uuid-7' }]))).toBe('invoked')
        expect(judgeByAgentRecord({ ...written, nativeId: 'uuid-7' }, partial([{ nativeId: 'uuid-8' }]))).toBe('unknown')
    })

    it('calls a prompt absent only from a complete record of the very session it was written into', () => {
        // Complete, the right session: a prompt missing from it never began, and the hub may send it again.
        expect(judgeByAgentRecord(written, record([]))).toBe('absent')
        expect(judgeByAgentRecord(written, record([{ digest: digestOf('b'), at: WRITTEN_AT }]))).toBe('absent')
        // A record that may drop prompts proves only what it holds.
        expect(judgeByAgentRecord(written, partial([]))).toBe('unknown')
        // The session was not known at the write, so the record read is only "the one the agent is in now".
        expect(judgeByAgentRecord({ ...written, session: undefined }, record([]))).toBe('unknown')
    })

    it('never calls absent a prompt the agent may have kept under another text, unless one of its forms is found', () => {
        // Pi writes `/skill:review src` as the skill's text. Missing by the text sent is then not "never arrived" —
        // sending it again would run the skill twice — even from a record that cannot miss a prompt.
        const command = { ...written, rewritten: true }
        expect(judgeByAgentRecord(command, record([]), LATER)).toBe('unknown')
        expect(judgeByAgentRecord(command, record([{ digest: digestOf('b'), at: WRITTEN_AT }]), LATER)).toBe('unknown')
        // The launcher saw the agent write it, and named the text it kept: found by that.
        const kept = { ...command, digests: [digestOf('b')] }
        expect(judgeByAgentRecord(kept, record([{ digest: digestOf('b'), at: WRITTEN_AT }]), LATER)).toBe('invoked')
        expect(judgeByAgentRecord(kept, record([]), LATER)).toBe('unknown')
    })

    it('does not call absent a prompt written before where a record that was only partly read begins', () => {
        // Only the end of a long transcript was read, back to this instant; the prompt was written down before it.
        const cut = { ...record([]), coversSince: WRITTEN_AT + 1 }
        expect(judgeByAgentRecord(written, cut, LATER)).toBe('unknown')
        // Written after where the read begins, it was looked for and is not there.
        expect(judgeByAgentRecord(written, { ...cut, coversSince: WRITTEN_AT }, LATER)).toBe('absent')
    })

    it('concludes nothing from a record that was not read, or has nothing to look for', () => {
        expect(judgeByAgentRecord(written, null)).toBe('unknown')
        expect(judgeByAgentRecord({ at: WRITTEN_AT }, record([{ digest: digestOf('a'), at: WRITTEN_AT }]))).toBe('unknown')
        // A "complete" record that stamps an entry with no time cannot vouch that the entry is not this prompt.
        expect(judgeByAgentRecord(written, record([{ digest: digestOf('b') }]))).toBe('unknown')
    })
})

describe('AGENT_RECORD_FLAVORS', () => {
    it('lists every flavor with a reader of the agent\'s own record, and leaves out the ones without', () => {
        // `opencode` and `berry` read a SQLite database of the agent's (2026-12-24); opencode's reader had been wired into
        // its session on 2026-12-24 without its flavor being listed here.
        expect([...AGENT_RECORD_FLAVORS].sort()).toEqual(['agy', 'berry', 'claude', 'codex', 'dsh', 'opencode', 'pi'])
    })
})
