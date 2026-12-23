import { closeSync, openSync, readSync, statSync } from 'node:fs'

/**
 * Reading the files an agent keeps its own session in, for `AgentRecordSource` (see `deliveryEvidence.ts`). Read-only,
 * synchronous and small on purpose: they run inside the answer to the hub's `verify-delivery`, and a file that cannot be
 * read is simply a record that says nothing.
 */

/** How much of a session file's end is read. Prompts in question were written down within the last hour (`DISPATCH_RECORD_TTL_MS`). */
const TAIL_BYTES = 4 * 1024 * 1024

/** An agent's session id used as a path segment: nothing in it but id characters — no separator, no dot-dot. */
export function isRecordSessionId(id: string): boolean {
    return /^[\w.-]{1,400}$/.test(id) && !id.includes('..')
}

/**
 * The objects of a JSONL file, oldest first, from its last `TAIL_BYTES`. `null` when the file cannot be read at all.
 * A line that is not a whole JSON object is dropped: the first line cut by the read, or a last one torn by a crash —
 * and a prompt whose line is torn never began.
 */
/** The lines of a JSONL file's end and whether the file had more before them; `null` when it cannot be read. */
export function readJsonlLines(path: string): { lines: string[]; cut: boolean } | null {
    let handle: number | null = null
    let text: string
    let start = 0
    try {
        const { size } = statSync(path)
        handle = openSync(path, 'r')
        start = Math.max(0, size - TAIL_BYTES)
        const buffer = Buffer.alloc(size - start)
        if (buffer.length > 0) readSync(handle, buffer, 0, buffer.length, start)
        text = buffer.toString('utf8')
    } catch {
        return null
    } finally {
        if (handle !== null) closeSync(handle)
    }
    const lines = text.split('\n')
    // The read began in the middle of a line unless it began at the start of the file.
    const cut = start > 0
    if (cut) lines.shift()
    return { lines, cut }
}

export function readJsonlTail(path: string): { objects: Record<string, unknown>[]; cut: boolean } | null {
    const read = readJsonlLines(path)
    if (!read) return null
    const objects: Record<string, unknown>[] = []
    for (const line of read.lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
            const value: unknown = JSON.parse(trimmed)
            if (value !== null && typeof value === 'object' && !Array.isArray(value)) objects.push(value as Record<string, unknown>)
        } catch {
            // Not a whole line: nothing to read in it.
        }
    }
    return { objects, cut: read.cut }
}

/**
 * When only the end of a record was read (`cut`), the instant from which it is whole: the first moment anything in
 * it says it happened. Everything after that is in what was read — these files are appended to in order. `undefined`
 * when all of the record was read; `null` when the part read says no moment at all, which is a record nothing here
 * understands, and not one to conclude anything from.
 */
export function coveredSince(
    lines: readonly Record<string, unknown>[],
    cut: boolean,
    timeOf: (line: Record<string, unknown>) => number | undefined
): number | null | undefined {
    if (!cut) return undefined
    for (const line of lines) {
        const time = timeOf(line)
        if (time !== undefined) return time
    }
    return null
}

/** When the agent says an entry was written, in ms since epoch; `undefined` when it does not say in a form known here. */
export function recordTime(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
    if (typeof value === 'string') {
        const parsed = Date.parse(value)
        if (Number.isFinite(parsed)) return parsed
    }
    return undefined
}

/** The text of an agent's content blocks — whatever in them is text, joined as it was sent. */
export function recordText(content: unknown): string | null {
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
