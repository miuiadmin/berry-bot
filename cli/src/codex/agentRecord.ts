import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { dispatchDigest } from '@/api/dispatchJournal'
import { isRecordSessionId, readJsonlRecord, readJsonlRecordAsync, recordTime } from '@/api/agentRecordFile'
import type { JsonlRecordRead, Keep } from '@/api/agentRecordFile'
import type { AgentRecord, AgentRecordEntry, AgentRecordSource } from '@/api/deliveryEvidence'

/**
 * Codex's own record of the prompts it was given: the thread's rollout, `~/.codex/sessions/<Y>/<M>/<D>/rollout-<time>-<thread>.jsonl`.
 *
 * A prompt is on it before any work on it begins. The line is written as the turn takes the prompt in — on 0.175.0,
 * 5–13 ms after `turn/start` is answered and 2–5 ms before the model is first asked — and a thread resumed is continued
 * in the same file. So a prompt that is on the rollout was taken.
 *
 * What a prompt looks like on it has changed from one version to the next, and nothing here is told when it does:
 *
 * - up to 0.146: an `event_msg` of kind `user_message`, carrying the typed text;
 * - from 0.175: an `event_msg` of kind `item_completed` whose item is a `UserMessage` — under the client id the turn
 *   was started with — and the same message once more as a `response_item` of role `user`.
 *
 * Each is read. And the record vouches for a prompt that is *not* on it (`AgentRecord.complete`) only when it has made
 * sense of the file at all: every turn the rollout says began (`task_started`) has its prompt on it. On 2026-12-24 a
 * build that knew only the first shape read a rollout written by 0.175.0, found no prompt in a thread that had run
 * three, and called the record complete — which would have settled every prompt an earlier process had written down as
 * never arrived, and had the hub send each of them again.
 *
 * The prompt is looked up by its client id where the rollout keeps one, and otherwise by its text. A prompt that names
 * files (`@"…"`) goes out as pieces of text, and is kept as pieces: it is held here in each of the ways the launcher
 * may have written those pieces down (`DispatchRecord.digests`).
 */

export const CODEX_AGENT_RECORD_CLOCK_SLACK_MS = 5_000

function sessionsRoot(env: NodeJS.ProcessEnv = process.env): string {
    return join(env.CODEX_HOME?.trim() || join(homedir(), '.codex'), 'sessions')
}

const asRecord = (value: unknown): Record<string, unknown> | null => (
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
)

/** The text parts of a message's content, in order; `null` when there is no text in it. */
function textParts(content: unknown): string[] | null {
    if (typeof content === 'string') return [content]
    if (!Array.isArray(content)) return null
    const texts: string[] = []
    for (const part of content) {
        const record = asRecord(part)
        if (record?.type !== 'text' && record?.type !== 'input_text') continue
        if (typeof record.text === 'string') texts.push(record.text)
    }
    return texts.length > 0 ? texts : null
}

/** The ways a launcher may have written pieces of one prompt down as one text. */
const JOINERS: readonly string[] = ['\n', '', ' ']

/**
 * The forms a launcher is to write a prompt down in, beyond its text as the hub sent it: a prompt that goes to the
 * app-server as pieces of text is kept as pieces, and is found again only if one of these was written down
 * (`ApiSessionClient.notePromptWritten`). `undefined` when the prompt goes out as one text, which is its text itself.
 */
export function codexPromptForms(input: readonly unknown[]): string[] | undefined {
    const texts = input.flatMap((item) => {
        const record = asRecord(item)
        return record?.type === 'text' && typeof record.text === 'string' ? [record.text] : []
    })
    return texts.length > 1 ? [...new Set(JOINERS.map((joiner) => texts.join(joiner)))] : undefined
}

export function readCodexAgentRecord(threadId: string, env: NodeJS.ProcessEnv = process.env, since?: number): AgentRecord | null {
    if (!isRecordSessionId(threadId)) return null
    const root = sessionsRoot(env)
    let files: string[]
    try {
        files = readdirSync(root, { recursive: true }) as string[]
    } catch {
        return null
    }
    const rollout = files.find((file) => file.endsWith(`-${threadId}.jsonl`))
    return rollout ? readCodexAgentRecordFile(join(root, rollout), since) : null
}

/** `readCodexAgentRecord` without holding the process up for a long rollout (see `readCodexAgentRecordFileAsync`). */
export async function readCodexAgentRecordAsync(threadId: string, env: NodeJS.ProcessEnv = process.env, since?: number): Promise<AgentRecord | null> {
    if (!isRecordSessionId(threadId)) return null
    const root = sessionsRoot(env)
    let files: string[]
    try {
        files = readdirSync(root, { recursive: true }) as string[]
    } catch {
        return null
    }
    const rollout = files.find((file) => file.endsWith(`-${threadId}.jsonl`))
    return rollout ? readCodexAgentRecordFileAsync(join(root, rollout), since) : null
}

/**
 * What is read of a rollout for the record: the header row, the events that say a turn began or hold a prompt as it was
 * taken, and the messages themselves. The other events — the agent's own words and what the commands printed, most of a
 * long rollout — are read past, so that a long read costs time and not memory.
 */
const codexRead = (since?: number): { since: number | undefined; keep: Keep } => ({
    since,
    keep: (line) => {
        if (line.type === 'session_meta') return true
        const payload = asRecord(line.payload)
        if (line.type === 'event_msg') return payload?.type === 'task_started' || payload?.type === 'user_message'
            || (payload?.type === 'item_completed' && asRecord(payload.item)?.type === 'UserMessage')
        return line.type === 'response_item' && payload?.type === 'message' && payload.role === 'user'
    },
})

/** The prompts on one rollout — from `since` on, when given; `null` when it cannot be read or is not a rollout. */
export function readCodexAgentRecordFile(path: string, since?: number): AgentRecord | null {
    const read = readJsonlRecord(path, codexRead(since))
    return read ? codexRecordOf(read) : null
}

/**
 * `readCodexAgentRecordFile` without holding the process up for a long rollout: the same answer, with a long stretch
 * read a piece at a time and the event loop let go between the pieces (`readJsonlRecordAsync`).
 */
export async function readCodexAgentRecordFileAsync(path: string, since?: number): Promise<AgentRecord | null> {
    const read = await readJsonlRecordAsync(path, codexRead(since))
    return read ? codexRecordOf(read) : null
}

/** The record the rollout's kept lines make; `null` when they are not a rollout's. */
function codexRecordOf(read: JsonlRecordRead): AgentRecord | null {
    const entries: AgentRecordEntry[] = []
    /** One recorded prompt: by each of its forms, once. */
    const hold = (texts: string[] | null, nativeId: string | undefined, at: number | undefined): void => {
        if (!texts) return
        const forms = texts.length === 1 ? [texts[0]!] : JOINERS.map((joiner) => texts.join(joiner))
        for (const form of new Set(forms)) {
            entries.push({ digest: dispatchDigest(form), ...(nativeId ? { nativeId } : {}), ...(at !== undefined ? { at } : {}) })
        }
    }
    let isTheThread = false
    let turns = 0
    let userMessages = 0
    let userItems = 0
    let userResponseItems = 0
    for (const line of read.objects) {
        if (line.type === 'session_meta') isTheThread = true
        const payload = asRecord(line.payload)
        const at = recordTime(line.timestamp)
        if (line.type === 'event_msg' && payload?.type === 'task_started') turns++
        if (line.type === 'event_msg' && payload?.type === 'user_message') {
            userMessages++
            hold(typeof payload.message === 'string' ? [payload.message] : null, undefined, at)
        } else if (line.type === 'event_msg' && payload?.type === 'item_completed') {
            const item = asRecord(payload.item)
            if (item?.type !== 'UserMessage') continue
            userItems++
            hold(textParts(item.content), typeof item.client_id === 'string' ? item.client_id : undefined, at)
        } else if (line.type === 'response_item' && payload?.type === 'message' && payload.role === 'user') {
            // The context Codex itself puts in the thread's mouth is a user message too; a person's is marked as their text.
            if (!JSON.stringify(payload.internal_chat_message_metadata_passthrough ?? '').includes('user.text')) continue
            userResponseItems++
            hold(textParts(payload.content), undefined, at)
        }
    }
    // A file that is not a rollout says nothing: a log format that no longer records user messages would otherwise
    // read as "no prompt ever arrived".
    // A cut read no longer holds the header row: the file was found by its thread id, which is what the row would say.
    if (!isTheThread && !read.cut) return null
    const recognised = Math.max(userMessages, userItems, userResponseItems)
    return { entries, complete: read.whole && recognised >= turns, clockSlackMs: CODEX_AGENT_RECORD_CLOCK_SLACK_MS, coversSince: read.whole ? undefined : null }
}

export function codexAgentRecordSource(session: { sessionId: string | null }): AgentRecordSource {
    return {
        read: async (nativeSession, since) => {
            const id = nativeSession ?? session.sessionId
            return id ? readCodexAgentRecordAsync(id, process.env, since) : null
        },
    }
}
