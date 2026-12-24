/**
 * The agent's own record of the prompts it was given, read back to settle a prompt that was written down as about to
 * go out (`DispatchJournal`) and then never heard of again: the process crashed after the write and before the agent's
 * receipt came back, or the agent took it and the answer never arrived.
 *
 * Until 2026-12-24 such a prompt could only be "unknown" — the process that sent it was gone, and the one after it
 * remembered nothing. The hub asked the clock instead, and after ten minutes the row was `lost`: "may have run — resend
 * or cancel?". But the answer was on disk the whole time. Every agent keeps a record of what it accepted — Claude its
 * transcript, Codex its rollout, Pi and DSH and agy their session files — and that record was written by the agent, not
 * by a process that has since died.
 *
 * What may be concluded from it is deliberately narrow:
 *
 * - The prompt is on the record → `invoked`. The agent took it; the hub is told so and the row is closed.
 * - The prompt is not on the record → `absent` **only** from a record that cannot miss a prompt it was given
 *   (`AgentRecord.complete`), read for the very session the prompt was written into, read at least as far back as the
 *   prompt (`AgentRecord.coversSince`), and only once `AGENT_ABSENT_GRACE_MS` has passed since the write. `absent` is what makes the hub send the prompt again, so
 *   "not found" in a record that might merely be incomplete, in the wrong session's record, or read too soon, stays
 *   `unknown`.
 *
 * The same words sent twice are two prompts. An entry is taken for a prompt only when it is not older than the moment
 * that prompt was written down (`clockSlackMs` aside), so a prompt written down after an identical one ran is not
 * credited with that one's entry.
 */

/** One prompt the agent's record holds. */
export type AgentRecordEntry = {
    /** sha256 of the prompt as it was sent, when the record keeps the prompt's text. */
    digest?: string
    /** An id the launcher chose for the prompt and the agent wrote down with it. */
    nativeId?: string
    /** When the agent wrote the entry down (ms since epoch). Every entry of a `complete` record carries one. */
    at?: number
}

export type AgentRecord = {
    /** Every prompt the record holds, oldest first. */
    entries: readonly AgentRecordEntry[]
    /**
     * The record is written down before any work on a prompt begins, so a prompt missing from it never began. Only a
     * record with this property may turn "not found" into `absent`. One that is written later, or that may drop
     * prompts, only ever proves that a prompt was taken.
     */
    complete: boolean
    /** How far behind the moment the prompt was written down the agent's own timestamp for it may fall. */
    clockSlackMs: number
    /**
     * How much of the record was read, which decides whether a prompt missing from it may be called never arrived:
     *
     * - `undefined` — all of it. A prompt missing from the whole record never arrived.
     * - a number — a record whose lines are in time order, read whole from that instant on. A prompt written down
     *   before it was not looked for.
     * - `null` — a part of one whose lines are not in time order (Claude Code's, for one), so where the part begins
     *   says nothing about what was written before it. A prompt missing from it may merely be earlier: `unknown`.
     */
    coversSince?: number | null
}

export type AgentRecordSource = {
    /**
     * The record of `nativeSession` — the agent's own session a prompt was written into — or, with `null`, of the
     * session the agent is in now. `null` when it cannot be read: nothing is concluded from a record that was not read.
     *
     * Without `since` only the end of a long record need be read: a prompt found there was taken, and the caller asks
     * again with `since` — the earliest moment a prompt in question was written down — when one is missing. With it the
     * record is to be read as far back as anything reads one, for only what was read can be said not to hold the prompt.
     */
    read: (nativeSession: string | null, since?: number) => Promise<AgentRecord | null>
};

/**
 * Give a session client its read of the agent's own record. A client that has no such method — a stand-in for one, in
 * a test of something next to this — is left as it is, exactly as the delivery verifier and the held-list source are
 * installed (`AgentSessionBase`).
 */
export function installAgentRecordSource(
    client: { setAgentRecordSource?: (source: AgentRecordSource) => void },
    source: AgentRecordSource
): void {
    if (typeof client.setAgentRecordSource === 'function') client.setAgentRecordSource(source);
}

/** What a process wrote down about a prompt before sending it (`DispatchRecord`, at hop `written`). */
export type WrittenPrompt = {
    digest?: string;
    /** The prompt in the other forms its text took on the way to the agent (`DispatchRecord.digests`). */
    digests?: readonly string[];
    nativeId?: string;
    session?: string;
    at: number;
    /** The agent may keep the prompt under another text (`DispatchRecord.rewritten`). */
    rewritten?: boolean;
};

export type AgentRecordVerdict = 'invoked' | 'absent' | 'unknown';

/**
 * How long after a prompt was written down "it is not on the agent's record" is allowed to mean "it never arrived".
 * An agent may hold what it was given for a moment before putting it on the record; one that outlived the process that
 * wrote the prompt down may still be writing. Before this has passed, a prompt missing from the record is only `unknown`.
 */
export const AGENT_ABSENT_GRACE_MS = 15_000;

/**
 * The flavors whose session reads the agent's own record back (`AgentRecordSource`), from a file the agent keeps
 * whatever state its process is in. For these a prompt an earlier process wrote down as about to go out is looked up
 * before it is run again — and only these: a launcher that cannot read the record may not leave a prompt unrun.
 *
 * `opencode` and `berry` read a SQLite database of the agent's (`api/agentRecordSqlite.ts`), each measured on the real
 * agent (`opencode/agentRecord.ts`, `berry/agentRecord.ts`). OpenCode's reader was wired into its session on 2026-12-24
 * and answered the hub's questions from then; its flavor was left out of here, so a prompt replayed to a new process
 * was still run again without asking that record first — set right the same day.
 *
 * Not here: `cursor`, `copilot`, `kimi`, `grok`, `zcode` and `hermes`, whose conversation nothing in this codebase can
 * read back (Cursor's lives in a store of its own). For these such a prompt is run again as it always was.
 */
export const AGENT_RECORD_FLAVORS: ReadonlySet<string> = new Set(['claude', 'codex', 'pi', 'dsh', 'agy', 'opencode', 'berry']);

/**
 * Decide, from what was written down before the send and what the agent wrote down about it, whether the agent took
 * the prompt. `record` is what `AgentRecordSource.read(written.session ?? null)` answered; `now` is the clock.
 */
export function judgeByAgentRecord(written: WrittenPrompt, record: AgentRecord | null, now: number = Date.now()): AgentRecordVerdict {
    if (!record) return 'unknown'
    const wanted = new Set<string>()
    if (written.digest !== undefined) wanted.add(written.digest)
    for (const digest of written.digests ?? []) wanted.add(digest)
    if (wanted.size === 0 && written.nativeId === undefined) return 'unknown'
    // The agent stamps an entry with its own clock reading, taken after the bytes left this process; allow for its
    // resolution and for the two reading the same instant differently.
    const since = written.at - record.clockSlackMs
    const found = record.entries.some((entry) => {
        if (written.nativeId !== undefined && entry.nativeId === written.nativeId) return true
        return entry.digest !== undefined && entry.at !== undefined && entry.at >= since && wanted.has(entry.digest)
    });
    if (found) return 'invoked'
    if (now - written.at < AGENT_ABSENT_GRACE_MS) return 'unknown'
    // A record that claims to be complete but stamps an entry with no time cannot vouch that the entry is not this prompt.
    const complete = record.complete && record.entries.every((entry) => entry.at !== undefined)
    // Only part of the record was read, and it cannot vouch for the moment the prompt was written down.
    const covered = record.coversSince === undefined || (record.coversSince !== null && record.coversSince <= written.at)
    // A prompt the agent may have written under another text is not on the record by its own, and nothing says it is not here.
    if (written.rewritten === true) return 'unknown'
    return complete && covered && written.session !== undefined ? 'absent' : 'unknown'
}
