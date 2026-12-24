import { dirname, resolve } from 'node:path'
import { readdirSync } from 'node:fs'
import { dispatchDigest } from '@/api/dispatchJournal'
import { isRecordSessionId, readJsonlRecord, readJsonlRecordAsync, recordText, recordTime } from '@/api/agentRecordFile'
import type { JsonlRecordRead, Keep } from '@/api/agentRecordFile'
import type { AgentRecord, AgentRecordEntry, AgentRecordSource } from '@/api/deliveryEvidence'

const asRecord = (value: unknown): Record<string, unknown> | null => (
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
)

/**
 * Pi's own record of the prompts it was given: the session file, in which a prompt is a `message` entry with the `user`
 * role and the text Pi kept it as — as sent, or, for a command, as what Pi expanded it into.
 *
 * Measured on pi 1.8.0 (2026-12-24; RPC mode over stdio, the model a local stand-in; and read off its turn loop):
 *
 * - a prompt that starts a turn is written to the file before the model is asked with it;
 * - a steer is only in Pi's memory when Pi answers `queued`. At the next turn boundary Pi writes it into the file as a
 *   user message and then asks the model. If the turn is stopped first it stays in memory, and there is nothing on disk;
 * - every other way a turn ends — a model error, which Pi retries or goes on from — writes queued steers just so. No path
 *   runs a prompt without writing it first.
 *
 * So the record is written down before any work on a prompt begins, and a prompt missing from it — read whole, from the
 * session it was sent into — never began: `complete`. Until 2026-12-24 this read the other way (that a mid-turn prompt
 * was never written to the file), and so every Pi prompt an earlier process had sent and not seen acknowledged was
 * `unknown`: a question left to a person after ten minutes, while the file held the answer.
 *
 * Not this record's to say: a command Pi may keep under another text (`DispatchRecord.rewritten`). The launcher marks it,
 * and the judge leaves such a prompt `unknown` unless one of its forms is found.
 *
 * Where the file is comes from Pi itself (`get_state` names it). Nothing here works out where Pi keeps its sessions:
 * that knowledge is the local-session importer's (`modules/common/piSessions.ts`), which is not this module's to import.
 */

export const PI_AGENT_RECORD_CLOCK_SLACK_MS = 5_000

/** What is read of a session file for the record: the user's messages, which are where a prompt is kept. The rest is read past. */
const piRead = (since?: number): { since: number | undefined; keep: Keep } => ({
    since,
    keep: (line) => line.type === 'message' && asRecord(line.message)?.role === 'user',
})

/** The prompts on one Pi session file; `null` when it cannot be read. */
export function readPiAgentRecordFile(path: string, since?: number): AgentRecord | null {
    const read = readJsonlRecord(path, piRead(since))
    return read ? piRecordOf(read, since) : null
}

/**
 * `readPiAgentRecordFile` without holding the process up for a long session file: the same answer, with a long stretch
 * read a piece at a time and the event loop let go between the pieces (`readJsonlRecordAsync`).
 */
export async function readPiAgentRecordFileAsync(path: string, since?: number): Promise<AgentRecord | null> {
    const read = await readJsonlRecordAsync(path, piRead(since))
    return read ? piRecordOf(read, since) : null
}

/** The record the session file's kept lines make. */
function piRecordOf(read: JsonlRecordRead, since: number | undefined): AgentRecord {
    const entries: AgentRecordEntry[] = []
    for (const line of read.objects) {
        const message = line.message
        if (message === null || typeof message !== 'object' || Array.isArray(message)) continue
        if ((message as Record<string, unknown>).role !== 'user') continue
        const text = recordText((message as Record<string, unknown>).content)
        if (text === null) continue
        const at = recordTime(line.timestamp)
        entries.push({ digest: dispatchDigest(text), ...(at !== undefined ? { at } : {}) })
    }
    // The file is in time order: what was read reaches back to `since`, and a read of the end only says nothing about before it.
    return {
        entries,
        complete: true,
        clockSlackMs: PI_AGENT_RECORD_CLOCK_SLACK_MS,
        ...(read.cut ? { coversSince: since ?? null } : {}),
    }
}

/** Another session filed beside `current`: Pi keeps the sessions of one project in one directory, `<time>_<session>.jsonl`. */
function filedBeside(current: string, nativeSession: string): string | null {
    let names: string[]
    try {
        names = readdirSync(dirname(current))
    } catch {
        return null
    }
    const name = names.find((candidate) => candidate.endsWith(`_${nativeSession}.jsonl`))
    return name ? resolve(dirname(current), name) : null
}

/**
 * The record of the session a prompt was written into. For the session Pi is in now that is the file Pi itself named;
 * another session of the same project is found filed beside it. `null` until Pi has said where its session is, and for
 * a session that is filed nowhere near it: nothing is concluded from a record that was not read.
 */
export function piAgentRecordSource(session: {
    nativeSessionId: () => string | null
    nativeSessionFile: () => string | null
}): AgentRecordSource {
    return {
        read: async (nativeSession, since) => {
            const current = session.nativeSessionFile()
            if (!current) return null
            if (nativeSession === null || nativeSession === session.nativeSessionId()) return readPiAgentRecordFileAsync(current, since)
            const beside = isRecordSessionId(nativeSession) ? filedBeside(current, nativeSession) : null
            return beside ? readPiAgentRecordFileAsync(beside, since) : null
        },
    }
}
