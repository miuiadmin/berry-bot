import { closeSync, openSync, readSync, statSync } from 'node:fs'

/**
 * Reading the files an agent keeps its own session in, for `AgentRecordSource` (see `deliveryEvidence.ts`). Read-only,
 * synchronous and small on purpose: they run inside the answer to the hub's `verify-delivery`, and a file that cannot be
 * read is simply a record that says nothing.
 */

/** How much of a session file's end is read at once. Prompts in question were written down within the last hour (`DISPATCH_RECORD_TTL_MS`). */
const TAIL_BYTES = 4 * 1024 * 1024
/**
 * The most of one record that is read when a prompt may lie further back than the end: from here to the end, a piece at
 * a time — about a second on a record of this size, read once and then kept (`readBacks`), and only for a prompt an
 * earlier process wrote down, never in the steady reading of the end. A prompt older than what was read is `unknown`,
 * never guessed at.
 *
 * The stretch is read rather than looked up by comparing times. These files are not in time order — Claude Code stamps
 * its bookkeeping lines with moments of their own (measured on this machine: every large transcript has steps backwards,
 * the largest by four hours) — so neither where a moment falls nor "what was read begins at ten o'clock" can be worked
 * out from the lines' own times. Only reading everything from before a prompt can say that it is not there.
 */
export const MAX_RECORD_READ_BYTES = 512 * 1024 * 1024
/** A record longer than the end is read in pieces of this size, one line at a time, so that a long one is never held whole. */
const CHUNK_BYTES = 4 * 1024 * 1024
/** How many records read back are kept, the most recent ones. */
const READ_BACK_CACHE_SIZE = 4

/** An agent's session id used as a path segment: nothing in it but id characters — no separator, no dot-dot. */
export function isRecordSessionId(id: string): boolean {
    return /^[\w.-]{1,400}$/.test(id) && !id.includes('..')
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

/** The lines of a JSONL file's end and whether the file had more before them; `null` when it cannot be read. */
export function readJsonlLines(path: string): { lines: string[]; cut: boolean } | null {
    let size: number
    let handle: number | null = null
    let text: string
    let start = 0
    try {
        size = statSync(path).size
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

export type Keep = (line: Record<string, unknown>) => boolean

export type JsonlRecordRead = {
    /** The objects of the lines read that the reader keeps, oldest first. A line that is not a whole JSON object is dropped. */
    objects: Record<string, unknown>[];
    /** There was more before what was read. */
    cut: boolean;
    /**
     * All of the record was read. Only such a read can show that a prompt is missing from it: a part of one says nothing
     * about what was written before it, these files not being in time order.
     */
    whole: boolean;
};

/**
 * The entries of a JSONL file the agent appends to, oldest first. `null` when the file cannot be read at all. A line
 * that is not a whole JSON object is dropped: the first line cut by the read, or a last one torn by a crash — and a
 * prompt whose line is torn never began.
 *
 * Without `since` — no prompt known to lie further back — the last `TAIL_BYTES` is read, or the whole file when that is
 * shorter. A prompt found there was taken; one missing from it may merely be earlier.
 *
 * With `since` — the moment the earliest prompt in question was written down — a record longer than the end is read from
 * as far back as anything is read of one (`MAX_RECORD_READ_BYTES`), and kept by size for the next question about it.
 *
 * `keep` says which lines the reader has a use for; the others are read past and not held, so that a long stretch costs
 * time and not memory. `maxBytes` is the constant above, and smaller only where a test needs it to be.
 */
export function readJsonlRecord(path: string, options: { since?: number; keep?: Keep; maxBytes?: number } = {}): JsonlRecordRead | null {
    const { since, keep = () => true, maxBytes = MAX_RECORD_READ_BYTES } = options
    let size: number
    try {
        size = statSync(path).size
    } catch {
        return null
    }
    const tailStart = Math.max(0, size - TAIL_BYTES)
    // The end of the file is the whole record: there is nothing to reach back for.
    if (tailStart === 0) return readFrom(path, 0, size, keep)
    if (since === undefined) {
        const tail = readFrom(path, tailStart, size, keep)
        return tail && { objects: tail.objects, cut: true, whole: false }
    }
    const start = Math.max(0, size - maxBytes)
    if (start === 0) return readFrom(path, 0, size, keep)
    return readBack(path, start, size, keep)
}

/** Records read back, by file and size: the same question is asked again on every sweep, and the file has not changed. */
const readBacks = new Map<string, { size: number; objects: Record<string, unknown>[] }>()

function readBack(path: string, start: number, size: number, keep: Keep): JsonlRecordRead | null {
    const kept = readBacks.get(path)
    // A file that grew since holds what was read and more: read again.
    if (kept && kept.size === size) return { objects: kept.objects, cut: true, whole: false }
    const read = readFrom(path, start, size, keep)
    if (!read) return null
    readBacks.delete(path)
    readBacks.set(path, { size, objects: read.objects })
    if (readBacks.size > READ_BACK_CACHE_SIZE) {
        const oldest = readBacks.keys().next().value
        if (oldest !== undefined) readBacks.delete(oldest)
    }
    return { objects: read.objects, cut: true, whole: false }
}

/**
 * The objects of `[start, size)` of a JSONL file that `keep` has a use for: in one read while that is short, and
 * otherwise a piece at a time, so that a long record is never held whole. The line the read begins in is dropped.
 * `null` when the file cannot be read, or shrank underneath.
 */
function readFrom(path: string, start: number, size: number, keep: Keep): JsonlRecordRead | null {
    const objects: Record<string, unknown>[] = []
    if (size - start <= TAIL_BYTES) {
        const bytes = readWhole(path, start, size)
        if (!bytes) return null
        const lines = bytes.toString('utf8').split('\n')
        if (start > 0) lines.shift()
        for (const line of lines) {
            const object = parseLine(line)
            if (object && keep(object)) objects.push(object)
        }
        return { objects, cut: start > 0, whole: start === 0 }
    }
    let handle: number | null = null
    try {
        handle = openSync(path, 'r')
        for (const line of linesFrom(handle, start, size)) {
            const object = parseLine(line)
            if (object && keep(object)) objects.push(object)
        }
    } catch {
        return null
    } finally {
        if (handle !== null) closeSync(handle)
    }
    return { objects, cut: start > 0, whole: start === 0 }
}

/**
 * The whole lines of `[start, size)` read through an open handle, `CHUNK_BYTES` at a time. Lines are cut at their
 * newline bytes only, which never fall inside a multi-byte character, so no piece boundary can split one. The line the
 * read begins in is not yielded: it was cut. A last line with no newline after it is yielded as it is — whole if the
 * agent finished it, and dropped by the caller if it was torn.
 */
function* linesFrom(handle: number, start: number, size: number): Generator<string> {
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES)
    let carry: Buffer = Buffer.alloc(0)
    let offset = start
    let cut = start > 0
    while (offset < size) {
        const read = readSync(handle, chunk, 0, Math.min(CHUNK_BYTES, size - offset), offset)
        if (read <= 0) break
        offset += read
        const data = carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, read)]) : chunk.subarray(0, read)
        let lineStart = 0
        for (let newline = data.indexOf(0x0a); newline !== -1; newline = data.indexOf(0x0a, lineStart)) {
            const line = data.toString('utf8', lineStart, newline)
            lineStart = newline + 1
            if (cut) {
                cut = false
                continue
            }
            yield line
        }
        carry = Buffer.from(data.subarray(lineStart))
    }
    if (!cut && carry.length > 0) yield carry.toString('utf8')
}

/** Reads `[start, end)` of a file, whole; `null` when it cannot be read — or is no longer as long as it was. */
function readWhole(path: string, start: number, end: number): Buffer | null {
    if (end <= start) return Buffer.alloc(0)
    let handle: number | null = null
    try {
        handle = openSync(path, 'r')
        const buffer = Buffer.allocUnsafe(end - start)
        let filled = 0
        while (filled < buffer.length) {
            const read = readSync(handle, buffer, filled, buffer.length - filled, start + filled)
            if (read <= 0) return null
            filled += read
        }
        return buffer
    } catch {
        return null
    } finally {
        if (handle !== null) closeSync(handle)
    }
}

function parseLine(line: string): Record<string, unknown> | null {
    const trimmed = line.trim()
    if (!trimmed) return null
    try {
        const value: unknown = JSON.parse(trimmed)
        return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
    } catch {
        // Not a whole line: nothing to read in it.
        return null
    }
}
