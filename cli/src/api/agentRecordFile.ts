import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'

/**
 * Reading the files an agent keeps its own session in, for `AgentRecordSource` (see `deliveryEvidence.ts`). Read-only
 * and small on purpose: they run inside the answer to the hub's `verify-delivery`, in the session's own process, and a
 * file that cannot be read is simply a record that says nothing.
 *
 * The end of a record — what is read in the steady case — is read synchronously: a few milliseconds at most. A whole
 * long record, read only for a prompt missing from the end, is read a piece at a time with the event loop let go between
 * the pieces (`readJsonlRecordAsync`): synchronously it was one block of about a second on the largest sessions
 * measured, in a process that is also carrying a conversation.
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
/** The pieces a long record is read in when the event loop is let go between them: about three milliseconds' parsing each. */
const PIECE_BYTES = 1024 * 1024
/** Up to this long a record is read in one go, synchronously, even where it could be read in pieces. */
const ONE_GO_BYTES = 4 * 1024 * 1024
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

/**
 * `readJsonlRecord`, where the record may be long. The same answer; the difference is in how a long stretch is read:
 * a piece at a time on the thread pool, with the event loop let go between the pieces, so that the session's process
 * goes on carrying its conversation while its record is read. What is short — the end of any record, and any record
 * no longer than that — is read exactly as `readJsonlRecord` reads it.
 */
export async function readJsonlRecordAsync(path: string, options: { since?: number; keep?: Keep; maxBytes?: number } = {}): Promise<JsonlRecordRead | null> {
    const { since, keep = () => true, maxBytes = MAX_RECORD_READ_BYTES } = options
    let size: number
    try {
        size = statSync(path).size
    } catch {
        return null
    }
    if (size <= ONE_GO_BYTES) {
        // The whole record, short: the end of it is all of it.
        return readFrom(path, 0, size, keep)
    }
    const tailStart = size - TAIL_BYTES
    if (since === undefined) {
        // The end alone: what is read in the steady case.
        return readFrom(path, tailStart, size, keep)
    }
    const start = Math.max(0, size - maxBytes)
    if (start === 0) return readPieces(path, 0, size, keep)
    return readBackAsync(path, start, size, keep)
}

/** Records read back, by file and size: the same question is asked again on every sweep, and the file has not changed. */
const readBacks = new Map<string, { size: number; objects: Record<string, unknown>[] }>()

async function readBackAsync(path: string, start: number, size: number, keep: Keep): Promise<JsonlRecordRead | null> {
    const kept = readBacks.get(path)
    // A file that grew since holds what was read and more: read again.
    if (kept && kept.size === size) return { objects: kept.objects, cut: true, whole: false }
    const read = await readPieces(path, start, size, keep)
    if (!read) return null
    readBacks.delete(path)
    readBacks.set(path, { size, objects: read.objects })
    if (readBacks.size > READ_BACK_CACHE_SIZE) {
        const oldest = readBacks.keys().next().value
        if (oldest !== undefined) readBacks.delete(oldest)
    }
    return read
}

/**
 * The objects of `[start, size)` of a long JSONL file that `keep` has a use for, `PIECE_BYTES` at a time, each piece read
 * on the thread pool: between two pieces the event loop is free. The line the read begins in is dropped. `null` when the
 * file cannot be read, or is no longer as long as it was when the read began — then what was read is not what was asked for.
 */
async function readPieces(path: string, start: number, size: number, keep: Keep): Promise<JsonlRecordRead | null> {
    const objects: Record<string, unknown>[] = []
    let handle: FileHandle | null = null
    try {
        handle = await open(path, 'r')
        const pieces = new LinePieces(start > 0)
        const piece = Buffer.allocUnsafe(PIECE_BYTES)
        let offset = start
        while (offset < size) {
            const { bytesRead } = await handle.read(piece, 0, Math.min(PIECE_BYTES, size - offset), offset)
            if (bytesRead <= 0) return null
            offset += bytesRead
            for (const line of pieces.feed(piece.subarray(0, bytesRead))) {
                const object = parseLine(line)
                if (object && keep(object)) objects.push(object)
            }
        }
        const rest = pieces.rest()
        if (rest !== null) {
            const object = parseLine(rest)
            if (object && keep(object)) objects.push(object)
        }
    } catch {
        return null
    } finally {
        try {
            await handle?.close()
        } catch {
            // Nothing turns on a handle that would not close.
        }
    }
    return { objects, cut: start > 0, whole: start === 0 }
}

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
    let allRead = false
    try {
        handle = openSync(path, 'r')
        const lines = linesFrom(handle, start, size)
        let step = lines.next()
        while (!step.done) {
            const object = parseLine(step.value)
            if (object && keep(object)) objects.push(object)
            step = lines.next()
        }
        allRead = step.value
    } catch {
        return null
    } finally {
        if (handle !== null) closeSync(handle)
    }
    // A read that stopped short is not what was asked for: it says nothing, the same as a file that cannot be read.
    return allRead ? { objects, cut: start > 0, whole: start === 0 } : null
}

/**
 * A stream of bytes cut into lines at their newline bytes, across the pieces it arrives in. Lines are cut at their
 * newline bytes only, which never fall inside a multi-byte character, so no piece boundary can split one. The line the
 * read begins in is left out: it was cut (`skipFirst`). A last line with no newline after it is `rest()`: whole if the
 * agent finished it, and dropped by the caller if it was torn.
 */
class LinePieces {
    private carry: Buffer = Buffer.alloc(0)
    private cut: boolean
    constructor(skipFirst: boolean) {
        this.cut = skipFirst
    }
    /** The whole lines that end within `data`, oldest first. */
    feed(data: Buffer): string[] {
        const all = this.carry.length > 0 ? Buffer.concat([this.carry, data]) : data
        const lines: string[] = []
        let lineStart = 0
        for (let newline = all.indexOf(0x0a); newline !== -1; newline = all.indexOf(0x0a, lineStart)) {
            const line = all.toString('utf8', lineStart, newline)
            lineStart = newline + 1
            if (this.cut) {
                this.cut = false
                continue
            }
            lines.push(line)
        }
        this.carry = Buffer.from(all.subarray(lineStart))
        return lines
    }
    rest(): string | null {
        return !this.cut && this.carry.length > 0 ? this.carry.toString('utf8') : null
    }
}

/**
 * The whole lines of `[start, size)` read through an open handle, `CHUNK_BYTES` at a time, one line at a time. Ends
 * with whether all of the stretch was read: a file no longer as long as it was when the read began was cut short.
 */
function* linesFrom(handle: number, start: number, size: number): Generator<string, boolean> {
    const pieces = new LinePieces(start > 0)
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES)
    let offset = start
    while (offset < size) {
        const read = readSync(handle, chunk, 0, Math.min(CHUNK_BYTES, size - offset), offset)
        if (read <= 0) return false
        offset += read
        yield* pieces.feed(chunk.subarray(0, read))
    }
    const rest = pieces.rest()
    if (rest !== null) yield rest
    return true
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
