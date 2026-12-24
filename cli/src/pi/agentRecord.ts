import { dirname, resolve } from 'node:path'
import { readdirSync } from 'node:fs'
import { dispatchDigest } from '@/api/dispatchJournal'
import { isRecordSessionId, readJsonlRecord, recordText, recordTime } from '@/api/agentRecordFile'
import type { AgentRecord, AgentRecordEntry, AgentRecordSource } from '@/api/deliveryEvidence'

/**
 * Pi's own record of the prompts it was given: the session file, in which a prompt that starts a turn is a `message`
 * entry with the `user` role and the text that was sent — kept as a list of text parts, read here joined as it was sent.
 *
 * Measured on pi 1.8.0 (2026-12-24, RPC mode over stdio, the model a local stand-in): the entry is on disk before the
 * model is asked. A prompt found here was taken, and at that moment nothing had been done with it yet.
 *
 * It proves nothing about a prompt that is not here. A prompt handed to Pi while a turn is running is carried into that
 * turn — the model is asked with it — and is never entered in the file as a message. A missing prompt may be one that
 * ran. So the record is never `complete`: a prompt not found in it is `unknown`, never `absent`.
 *
 * Where the file is comes from Pi itself (`get_state` names it). Nothing here works out where Pi keeps its sessions:
 * that knowledge is the local-session importer's (`modules/common/piSessions.ts`), which is not this module's to import.
 */

export const PI_AGENT_RECORD_CLOCK_SLACK_MS = 5_000

/** The prompts on one Pi session file; `null` when it cannot be read. */
export function readPiAgentRecordFile(path: string, since?: number): AgentRecord | null {
    const read = readJsonlRecord(path, { since, keep: (line) => line.type === 'message' })
    if (!read) return null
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
    return { entries, complete: false, clockSlackMs: PI_AGENT_RECORD_CLOCK_SLACK_MS }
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
            if (nativeSession === null || nativeSession === session.nativeSessionId()) return readPiAgentRecordFile(current, since)
            const beside = isRecordSessionId(nativeSession) ? filedBeside(current, nativeSession) : null
            return beside ? readPiAgentRecordFile(beside, since) : null
        },
    }
}
