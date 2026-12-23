import { join } from 'node:path'
import { dispatchDigest } from '@/api/dispatchJournal'
import { coveredSince, isRecordSessionId, readJsonlTail, recordTime } from '@/api/agentRecordFile'
import type { AgentRecord, AgentRecordEntry, AgentRecordSource } from '@/api/deliveryEvidence'
import { getProjectPath } from './utils/path'
import { extractRawUserTextContent, isExternalUserMessage } from './utils/transcriptEntry'

/**
 * Claude Code's own record of the prompts it was given: the session transcript, `~/.claude/projects/<cwd>/<session>.jsonl`.
 *
 * A prompt is written to it as a `user` entry when the turn for it begins — before any work on it — and the text is the
 * string that was pushed to the process. So a prompt that is on the record was taken, and a plain prompt that is not on
 * it never began. The second half is why only plain prompts are written down as `written` for Claude: a slash command
 * is logged as the XML Claude Code expands it into, which is not the text that was sent and cannot be looked up.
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

export function readClaudeAgentRecord(workingDirectory: string, nativeSession: string): AgentRecord | null {
    if (!isRecordSessionId(nativeSession)) return null
    return readClaudeAgentRecordFile(join(getProjectPath(workingDirectory), `${nativeSession}.jsonl`))
}

/** The prompts on one transcript's end; `null` when it cannot be read. */
export function readClaudeAgentRecordFile(path: string): AgentRecord | null {
    const read = readJsonlTail(path)
    if (!read) return null
    const entries: AgentRecordEntry[] = []
    for (const body of read.objects) {
        if (!isExternalUserMessage(body as never)) continue
        const content = (body as { message?: { content?: unknown } }).message?.content
        if (extractRawUserTextContent(content) === null) continue
        const at = recordTime(body.timestamp)
        const nativeId = typeof body.uuid === 'string' ? body.uuid : undefined
        for (const text of submittedTexts(content)) {
            entries.push({ digest: dispatchDigest(text), ...(nativeId ? { nativeId } : {}), ...(at !== undefined ? { at } : {}) })
        }
    }
    const coversSince = coveredSince(read.objects, read.cut, (line) => recordTime(line.timestamp))
    if (coversSince === null) return null
    return { entries, complete: true, clockSlackMs: CLAUDE_AGENT_RECORD_CLOCK_SLACK_MS, ...(coversSince !== undefined ? { coversSince } : {}) }
}

/** The record of the session a prompt was written into; without one, of the session the agent is in now. */
export function claudeAgentRecordSource(session: { path: string; sessionId: string | null }): AgentRecordSource {
    return {
        read: async (nativeSession, since) => {
            const id = nativeSession ?? session.sessionId
            return id ? readClaudeAgentRecord(session.path, id) : null
        },
    }
}
