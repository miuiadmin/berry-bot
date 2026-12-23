import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { dispatchDigest } from '@/api/dispatchJournal'
import { isRecordSessionId, readJsonlLines, recordText, recordTime } from '@/api/agentRecordFile'
import type { AgentRecord, AgentRecordEntry, AgentRecordSource } from '@/api/deliveryEvidence'
import { decodeZstdFramesTolerant, listZstdFrames, resolveDshHome } from './utils/dshSessionLog'

/**
 * DSH's own record of the prompts it was given: its session log, `~/.dsh/sessions/<project>/<session>/session.v4.jsonl`
 * (compressed into zstd frames by default). The operator's prompt is a `user/message` row whose source is `user`, with
 * the text blocks exactly as they were sent, appended when the turn for it begins — before any work on it.
 *
 * Rows other than the operator's (context it injects for itself, a skill catalogue) share the event type under another
 * source and are not looked at.
 */

export const DSH_AGENT_RECORD_CLOCK_SLACK_MS = 5_000

/** How much of a compressed log is decoded at the most, walking back from its end. */
const TAIL_COMPRESSED_BYTES = 16 * 1024 * 1024
/** A record is only ever asked about prompts written down within the last hour (`DISPATCH_RECORD_TTL_MS`). */
const LOOK_BACK_MS = 2 * 60 * 60_000

/** Find a session's log; `null` when it has none that can be seen here. */
function findLog(dshHome: string, nativeSession: string): { path: string; compressed: boolean } | null {
    const sessions = join(dshHome, 'sessions')
    let projects: string[]
    try {
        projects = readdirSync(sessions)
    } catch {
        return null
    }
    for (const project of projects) {
        const directory = join(sessions, project, nativeSession)
        for (const [name, compressed] of [['session.v4.jsonl.zstd', true], ['session.v4.jsonl', false]] as const) {
            const path = join(directory, name)
            try {
                statSync(path)
                return { path, compressed }
            } catch {
                // Not under this project, or not in this form.
            }
        }
    }
    return null
}

/** The earliest moment anything in a stretch of log says it happened; `null` when nothing in it says. */
function earliestTime(text: string): number | null {
    let earliest: number | null = null
    for (const line of text.split('\n')) {
        const time = /"time":\s*(\d{10,})/.exec(line)
        if (time) earliest = earliest === null ? Number(time[1]) : Math.min(earliest, Number(time[1]))
    }
    return earliest
}

/**
 * The end of the log back to `since`: `lines` are what was read, in order, and `cut` is the moment it is whole from —
 * `undefined` when the whole log was read. A compressed log is one frame per append, so frames are decoded from the
 * last one back until one reaches `since`, and nothing older is decoded. `null` when it cannot be read or decoded, or
 * says no moment at all.
 */
function readLogBackTo(path: string, compressed: boolean, since: number): { lines: string[]; cut: number | undefined } | null {
    if (!compressed) {
        const read = readJsonlLines(path)
        if (!read) return null
        const cut = read.cut ? earliestTime(read.lines.join('\n')) : undefined
        return cut === null ? null : { lines: read.lines, cut }
    }
    const frames = listZstdFrames(path)
    if (!frames || frames.length === 0) return null
    const chunks: string[] = []
    // Until the walk reaches `since`, what is read is whole only from its own first moment.
    let cut: number | undefined
    let decoded = 0
    // Whether the walk got back to `since` — or to the start of the log, which is past any `since`.
    let reached = false
    let handle: number | null = null
    try {
        handle = openSync(path, 'r')
        for (let index = frames.length - 1; index >= 0; index--) {
            const frame = frames[index]!
            if (decoded > 0 && decoded + (frame.end - frame.start) > TAIL_COMPRESSED_BYTES) break
            const raw = Buffer.alloc(frame.end - frame.start)
            readSync(handle, raw, 0, raw.length, frame.start)
            const text = decodeZstdFramesTolerant(raw).toString('utf8')
            chunks.unshift(text)
            decoded += raw.length
            // The first frame of the file: nothing is older than what was read.
            const earliest = index === 0 ? 0 : earliestTime(text)
            // The first frame of the file, or one that reaches back past `since`: nothing in question is older.
            if (earliest !== null && earliest <= since) {
                reached = true
                cut = undefined
                break
            }
            if (earliest !== null) cut = earliest
        }
    } catch {
        if (chunks.length === 0) return null
    } finally {
        if (handle !== null) closeSync(handle)
    }
    // Frames decoded, older ones left out, and not one of them says when: not a log anything here understands.
    if (!reached && cut === undefined) return null
    return { lines: chunks.join('\n').split('\n'), cut }
}

export function readDshAgentRecord(nativeSession: string, env: NodeJS.ProcessEnv = process.env, since = Date.now() - LOOK_BACK_MS): AgentRecord | null {
    if (!isRecordSessionId(nativeSession)) return null
    const log = findLog(resolveDshHome(env), nativeSession)
    return log ? readDshAgentRecordFile(log.path, log.compressed, since) : null
}

/** The operator's prompts on a session log back to `since`; `null` when it cannot be read or decoded. */
export function readDshAgentRecordFile(path: string, compressed: boolean, since = Date.now() - LOOK_BACK_MS): AgentRecord | null {
    const read = readLogBackTo(path, compressed, since)
    if (!read) return null
    const entries: AgentRecordEntry[] = []
    for (const line of read.lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        let event: unknown
        try {
            event = JSON.parse(trimmed)
        } catch {
            continue
        }
        if (event === null || typeof event !== 'object' || Array.isArray(event)) continue
        const row = event as Record<string, unknown>
        if (row.type !== 'user/message') continue
        const data = row.data
        if (data === null || typeof data !== 'object' || Array.isArray(data)) continue
        const source = (data as Record<string, unknown>).source
        if (source === null || typeof source !== 'object' || Array.isArray(source)
            || (source as Record<string, unknown>).kind !== 'user') continue
        const typed = recordText((data as Record<string, unknown>).content)
        if (typed === null) continue
        const at = recordTime(row.time)
        entries.push({ digest: dispatchDigest(typed), ...(at !== undefined ? { at } : {}) })
    }
    return {
        entries,
        complete: true,
        clockSlackMs: DSH_AGENT_RECORD_CLOCK_SLACK_MS,
        ...(read.cut !== undefined ? { coversSince: read.cut } : {})
    }
}

export function dshAgentRecordSource(session: { sessionId: string | null }): AgentRecordSource {
    return {
        read: async (nativeSession, since) => {
            const id = nativeSession ?? session.sessionId
            return id ? readDshAgentRecord(id, process.env, since) : null
        },
    }
}
