import { basename, join } from 'node:path'
import { readdirSync } from 'node:fs'
import { dispatchDigest } from '@/api/dispatchJournal'
import { isRecordSessionId, readJsonlTail, recordText, recordTime } from '@/api/agentRecordFile'
import type { AgentRecord, AgentRecordEntry, AgentRecordSource } from '@/api/deliveryEvidence'
import { getPiSessionsRoot } from '@/modules/common/piSessions'

/**
 * Pi's own record of the prompts it was given: the session file under its sessions root,
 * `<time>_<session>.jsonl`, where a prompt is a `message` entry with the `user` role and the text that was sent.
 *
 * It proves a prompt was taken. It does not prove one was not: a prompt handed to Pi while a turn is running is
 * entered when Pi gets to it, so one missing from the file may only be waiting.
 */

export const PI_AGENT_RECORD_CLOCK_SLACK_MS = 5_000

export function readPiAgentRecord(nativeSession: string, env: NodeJS.ProcessEnv = process.env): AgentRecord | null {
    if (!isRecordSessionId(nativeSession)) return null
    const root = getPiSessionsRoot()
    let files: string[]
    try {
        files = readdirSync(root, { recursive: true }) as string[]
    } catch {
        return null
    }
    const file = files.find((candidate) => basename(candidate).endsWith(`_${nativeSession}.jsonl`))
    return file ? readPiAgentRecordFile(join(root, file)) : null
}

/** The prompts on one Pi session file; `null` when it cannot be read. */
export function readPiAgentRecordFile(path: string): AgentRecord | null {
    const read = readJsonlTail(path)
    if (!read) return null
    const entries: AgentRecordEntry[] = []
    for (const line of read.objects) {
        if (line.type !== 'message') continue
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

/**
 * The record of the session a prompt was written into. For the session Pi is in now that is the file Pi itself named;
 * any other session is found by its id.
 */
export function piAgentRecordSource(session: {
    nativeSessionId: () => string | null
    nativeSessionFile: () => string | null
}): AgentRecordSource {
    return {
        read: async (nativeSession, since) => {
            const current = session.nativeSessionId()
            const file = session.nativeSessionFile()
            const id = nativeSession ?? current
            if (!id) return null
            if (file && (nativeSession === null || nativeSession === current)) return readPiAgentRecordFile(file)
            return readPiAgentRecord(id)
        },
    }
}
