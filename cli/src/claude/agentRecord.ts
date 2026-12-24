import { join } from 'node:path'
import { dispatchDigest } from '@/api/dispatchJournal'
import { isRecordSessionId, readJsonlRecord, readJsonlRecordAsync, recordTime } from '@/api/agentRecordFile'
import type { JsonlRecordRead, Keep } from '@/api/agentRecordFile'
import type { AgentRecord, AgentRecordEntry, AgentRecordSource } from '@/api/deliveryEvidence'
import { getProjectPath } from './utils/path'
import { extractRawUserTextContent, isExternalUserMessage } from './utils/transcriptEntry'

/**
 * Claude Code's own record of the prompts it was given: the session transcript, `~/.claude/projects/<cwd>/<session>.jsonl`.
 *
 * A prompt is written to it as a `user` entry when the turn for it begins — before any work on it — under the very
 * `uuid` it was sent with (the stdin message's `uuid`; verified on Claude Code 2.1.357), and a plain prompt's text is
 * the string that was pushed to the process. So a prompt that is on the record was taken, and a plain prompt that is
 * not on it never began.
 *
 * A slash command is on the record under that same `uuid` too, as the XML Claude Code expands it into — in a layout
 * that differs between versions, so it is looked up by the id alone and never by its text. One limit: a command Claude
 * Code runs without writing an entry (on 2.1.357: `/status`, `/export`, `/add-dir`, …) is not on the record after it
 * ran. Such a command is only ever at issue in the moment between being sent and its result, and sending one of those
 * a second time does the same thing again.
 *
 * The entry reaches the file a little after the turn begins — within the time the agent takes to answer, and long
 * before the grace `deliveryEvidence.ts` gives a missing prompt.
 */

export const CLAUDE_AGENT_RECORD_CLOCK_SLACK_MS = 5_000

/** Every form the submitted text may have been written down in: the string itself, or the text blocks it became. */
function submittedTexts(content: unknown): string[] {
    if (typeof content === 'string') return [content]
    if (!Array.isArray(content)) return []
    const typed: string[] = []
    for (const block of content) {
        if (block === null || typeof block !== 'object' || Array.isArray(block)) continue
        const record = block as Record<string, unknown>
        if (record.type !== 'text' || typeof record.text !== 'string') continue
        // What Claude Code attaches around the prompt (file contents, context) is not the prompt.
        if (record.text.trimStart().startsWith('<system-reminder>')) continue
        typed.push(record.text)
    }
    // The whole of what was typed, then each block of it on its own: an attachment splits a prompt into blocks.
    return typed.length > 1 ? [typed.join('\n'), ...typed] : typed
}

export function readClaudeAgentRecord(workingDirectory: string, nativeSession: string, since?: number): AgentRecord | null {
    if (!isRecordSessionId(nativeSession)) return null
    return readClaudeAgentRecordFile(join(getProjectPath(workingDirectory), `${nativeSession}.jsonl`), since)
}

/** The text of a transcript entry, whatever form its content takes; `null` when there is none. */
function entryText(content: unknown): string | null {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return null
    const texts: string[] = []
    for (const block of content) {
        if (block === null || typeof block !== 'object' || Array.isArray(block)) continue
        const record = block as Record<string, unknown>
        if (record.type === 'text' && typeof record.text === 'string') texts.push(record.text)
    }
    return texts.length > 0 ? texts.join('\n') : null
}

/**
 * Whether a `user` entry is Claude Code's own echo of a slash command it was given: not a person's text, but the
 * record that the command was taken.
 */
function isCommandEcho(content: unknown): boolean {
    const text = entryText(content)?.trimStart() ?? ''
    return text.startsWith('<command-name>') || text.startsWith('<command-message>')
}

/**
 * Whether a `user` line can carry a prompt at all: its content is a text, or has a text block — what both a person's
 * text and the echo of a command are made of. The other `user` lines are tool results, which are most of a long
 * transcript, and are read past: a long read then costs time and not memory.
 */
function holdsText(line: Record<string, unknown>): boolean {
    if (line.type !== 'user') return false
    const message = (line as { message?: { content?: unknown } }).message
    const content = message !== null && typeof message === 'object' ? message.content : undefined
    if (typeof content === 'string') return true
    if (!Array.isArray(content)) return false
    return content.some((block) => block !== null && typeof block === 'object' && !Array.isArray(block)
        && (block as Record<string, unknown>).type === 'text' && typeof (block as Record<string, unknown>).text === 'string')
}

/** What is read of a transcript for the record: only what can be a prompt on it — a person's text, or the echo of a command. The rest is read past. */
const claudeRead = (since?: number): { since: number | undefined; keep: Keep } => ({ since, keep: holdsText })

/** The record the transcript's kept lines make. */
function claudeRecordOf(read: JsonlRecordRead): AgentRecord {
    const entries: AgentRecordEntry[] = []
    for (const body of read.objects) {
        if (body.isMeta === true || body.isSidechain === true) continue
        const content = (body as { message?: { content?: unknown } }).message?.content
        const at = recordTime(body.timestamp)
        const nativeId = typeof body.uuid === 'string' ? body.uuid : undefined
        // The echo of a command first: in one of its layouts it opens with a tag the transcript classifier does not
        // know as Claude's own, and would take for a person's text.
        if (isCommandEcho(content)) {
            if (nativeId) entries.push({ nativeId, ...(at !== undefined ? { at } : {}) })
        } else if (isExternalUserMessage(body as never)) {
            if (extractRawUserTextContent(content) === null) continue
            for (const text of submittedTexts(content)) {
                entries.push({ digest: dispatchDigest(text), ...(nativeId ? { nativeId } : {}), ...(at !== undefined ? { at } : {}) })
            }
        }
    }
    // Only the whole transcript can show that a prompt is not on it: its lines are not in time order, so where the
    // part read begins says nothing about what lies before it.
    return { entries, complete: true, clockSlackMs: CLAUDE_AGENT_RECORD_CLOCK_SLACK_MS, coversSince: read.whole ? undefined : null }
}

/** The prompts on one transcript's end — from `since` on, when given; `null` when it cannot be read. */
export function readClaudeAgentRecordFile(path: string, since?: number): AgentRecord | null {
    const read = readJsonlRecord(path, claudeRead(since))
    return read ? claudeRecordOf(read) : null
}

/**
 * `readClaudeAgentRecordFile` without holding the process up for a long transcript: the same answer, with a long
 * stretch read a piece at a time and the event loop let go between the pieces (`readJsonlRecordAsync`).
 */
export async function readClaudeAgentRecordFileAsync(path: string, since?: number): Promise<AgentRecord | null> {
    const read = await readJsonlRecordAsync(path, claudeRead(since))
    return read ? claudeRecordOf(read) : null
}

/** The record of the session a prompt was written into; without one, of the session the agent is in now. */
export function claudeAgentRecordSource(session: { path: string; sessionId: string | null }): AgentRecordSource {
    return {
        read: async (nativeSession, since) => {
            const id = nativeSession ?? session.sessionId
            return id && isRecordSessionId(id) ? readClaudeAgentRecordFileAsync(join(getProjectPath(session.path), `${id}.jsonl`), since) : null
        },
    }
}
