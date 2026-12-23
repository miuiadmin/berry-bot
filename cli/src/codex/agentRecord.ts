import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { dispatchDigest } from '@/api/dispatchJournal'
import { coveredSince, isRecordSessionId, readJsonlTail, recordTime } from '@/api/agentRecordFile'
import type { AgentRecord, AgentRecordEntry, AgentRecordSource } from '@/api/deliveryEvidence'

/**
 * Codex's own record of the prompts it was given: the thread's rollout, `~/.codex/sessions/<Y>/<M>/<D>/rollout-<time>-<thread>.jsonl`.
 *
 * The app-server appends an `event_msg` of kind `user_message`, carrying the typed text, when the turn for it begins —
 * before any work on it — and resumes a thread into the same file. So a prompt on the record was taken, and one that is
 * not on it never began. (The `clientId` a turn is started with is echoed by `thread/read` but not written here, so the
 * prompt is looked up by its text and its time.)
 */

export const CODEX_AGENT_RECORD_CLOCK_SLACK_MS = 5_000

function sessionsRoot(env: NodeJS.ProcessEnv = process.env): string {
    return join(env.CODEX_HOME?.trim() || join(homedir(), '.codex'), 'sessions')
}

export function readCodexAgentRecord(threadId: string, env: NodeJS.ProcessEnv = process.env): AgentRecord | null {
    if (!isRecordSessionId(threadId)) return null
    const root = sessionsRoot(env)
    let files: string[]
    try {
        files = readdirSync(root, { recursive: true }) as string[]
    } catch {
        return null
    }
    const rollout = files.find((file) => file.endsWith(`-${threadId}.jsonl`))
    return rollout ? readCodexAgentRecordFile(join(root, rollout)) : null
}

/** The prompts on one rollout's end; `null` when it cannot be read or is not a rollout. */
export function readCodexAgentRecordFile(path: string): AgentRecord | null {
    const read = readJsonlTail(path)
    if (!read) return null
    let isTheThread = false
    const entries: AgentRecordEntry[] = []
    for (const line of read.objects) {
        if (line.type === 'session_meta') isTheThread = true
        if (line.type !== 'event_msg') continue
        const payload = line.payload
        if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) continue
        const event = payload as Record<string, unknown>
        if (event.type !== 'user_message' || typeof event.message !== 'string') continue
        const at = recordTime(line.timestamp)
        entries.push({ digest: dispatchDigest(event.message), ...(at !== undefined ? { at } : {}) })
    }
    // A file that is not a rollout says nothing: a log format that no longer records user messages would otherwise
    // read as "no prompt ever arrived".
    // A cut read no longer holds the header row: the file was found by its thread id, which is what the row would say.
    if (!isTheThread && !read.cut) return null
    const coversSince = coveredSince(read.objects, read.cut, (line) => recordTime(line.timestamp))
    if (coversSince === null) return null
    return { entries, complete: true, clockSlackMs: CODEX_AGENT_RECORD_CLOCK_SLACK_MS, ...(coversSince !== undefined ? { coversSince } : {}) }
}

export function codexAgentRecordSource(session: { sessionId: string | null }): AgentRecordSource {
    return {
        read: async (nativeSession, since) => {
            const id = nativeSession ?? session.sessionId
            return id ? readCodexAgentRecord(id) : null
        },
    }
}
