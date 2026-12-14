import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { MODEL_RELAY_AUDIT_DAYS, ModelCallAuditRowSchema, type ModelCallAuditRow } from '@berry/protocol/modelCatalog'

/** How many rows are kept in memory for the settings page. */
const KEPT_IN_MEMORY = 500
const DAY_MS = 24 * 60 * 60_000
/** When a write fails, it is said again no sooner than this: once and never more hid a disk that stayed full. */
const WARN_EVERY_MS = 10 * 60_000
const DEFAULT_FLUSH_DEBOUNCE_MS = 250

export interface ModelCallAuditOptions {
    flushDebounceMs?: number
}

/**
 * The hub's record of the calls that went through its entry: one line of JSON
 * per call and per refusal, in one file, kept for `MODEL_RELAY_AUDIT_DAYS`
 * days. A row names a session, machines, a gateway, a model and sizes — never
 * a key, a token, or anything that was said. Without a file nothing is kept
 * beyond what fits in memory.
 *
 * Rows reach the file a moment after they are added (several in one append),
 * and never on the hub's own thread of work: a slow disk does not hold up a
 * call. What is in memory is there at once, for the page.
 */
export class ModelCallAudit {
    private rows: ModelCallAuditRow[] = []
    private warnedAt: number | null = null
    /** Rows and rewrites that could not be written, since the hub started: an append of several rows that failed counts each of them. */
    failures = 0
    private pendingLines: string[] = []
    private flushTimer: ReturnType<typeof setTimeout> | null = null
    private writeChain: Promise<void> = Promise.resolve()
    private addedDuringPrune: ModelCallAuditRow[] | null = null
    private readonly flushDebounceMs: number

    constructor(
        private readonly file: string | undefined,
        private readonly now: () => number = Date.now,
        options: ModelCallAuditOptions = {}
    ) {
        this.flushDebounceMs = options.flushDebounceMs ?? DEFAULT_FLUSH_DEBOUNCE_MS
    }

    /** At start: drop what has aged out, and take the newest rows into memory for the page. */
    start(): void {
        this.pruneSync()
    }

    add(row: ModelCallAuditRow): void {
        this.rows.push(row)
        if (this.rows.length > KEPT_IN_MEMORY) this.rows.splice(0, this.rows.length - KEPT_IN_MEMORY)
        if (this.addedDuringPrune) {
            this.addedDuringPrune.push(row)
        }
        if (!this.file) return
        this.pendingLines.push(`${JSON.stringify(row)}\n`)
        this.scheduleFlush()
    }

    /** The newest `limit` rows, newest first; only those of one machine when `machine` is named (the one that asked or the one that answered). */
    recent(limit = 200, machine?: string): ModelCallAuditRow[] {
        const rows = machine ? this.rows.filter((row) => row.caller === machine || row.provider === machine) : this.rows
        return rows.slice(-limit).reverse()
    }

    /** Flush all buffered audit lines to disk and wait for any in-flight write/prune to finish. */
    flush(): Promise<void> {
        this.clearFlushTimer()
        if (!this.file) {
            return this.writeChain
        }
        return this.enqueueWrite(async () => {
            await this.drainPendingToDisk()
        })
    }

    /** Cancel any pending debounce timer and flush remaining buffered writes before shutdown. */
    async close(): Promise<void> {
        await this.flush()
    }

    /** Rewrite the file asynchronously without what has aged out. */
    prune(): Promise<void> {
        this.clearFlushTimer()
        if (!this.file) {
            return this.writeChain
        }
        return this.enqueueWrite(async () => {
            await this.drainPendingToDisk()
            const filePath = this.file!
            const addedDuring: ModelCallAuditRow[] = []
            this.addedDuringPrune = addedDuring
            try {
                let text = ''
                try {
                    text = await readFile(filePath, 'utf8')
                } catch {
                    return // nothing was written yet
                }
                const kept = this.parseKeptRows(text)
                await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
                const temporary = `${filePath}.tmp`
                await writeFile(temporary, kept.map((row) => `${JSON.stringify(row)}\n`).join(''), { mode: 0o600 })
                await rename(temporary, filePath)
                this.rows = [...kept, ...addedDuring].slice(-KEPT_IN_MEMORY)
            } catch (error) {
                this.warn(error)
            } finally {
                if (this.addedDuringPrune === addedDuring) {
                    this.addedDuringPrune = null
                }
            }
        })
    }

    private pruneSync(): void {
        if (!this.file) return
        try {
            let text = ''
            try {
                text = readFileSync(this.file, 'utf8')
            } catch {
                return // nothing was written yet
            }
            const kept = this.parseKeptRows(text)
            mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
            const temporary = `${this.file}.tmp`
            writeFileSync(temporary, kept.map((row) => `${JSON.stringify(row)}\n`).join(''), { mode: 0o600 })
            renameSync(temporary, this.file)
            this.rows = kept.slice(-KEPT_IN_MEMORY)
        } catch (error) {
            this.warn(error)
        }
    }

    private parseKeptRows(text: string): ModelCallAuditRow[] {
        const cutoff = this.now() - MODEL_RELAY_AUDIT_DAYS * DAY_MS
        const kept: ModelCallAuditRow[] = []
        for (const line of text.split('\n')) {
            if (!line) continue
            let row: ModelCallAuditRow | null = null
            try {
                const parsed = ModelCallAuditRowSchema.safeParse(JSON.parse(line))
                if (parsed.success) row = parsed.data
            } catch {
                row = null // a line cut short by a crash: dropped
            }
            if (row && row.at >= cutoff) kept.push(row)
        }
        return kept
    }

    private scheduleFlush(): void {
        if (this.flushTimer) {
            return
        }
        const delay = Math.max(0, this.flushDebounceMs)
        this.flushTimer = setTimeout(() => {
            this.flushTimer = null
            void this.flush()
        }, delay)
        this.flushTimer.unref?.()
    }

    private clearFlushTimer(): void {
        if (!this.flushTimer) {
            return
        }
        clearTimeout(this.flushTimer)
        this.flushTimer = null
    }

    private enqueueWrite(task: () => Promise<void>): Promise<void> {
        const next = this.writeChain.then(task, task)
        this.writeChain = next.catch(() => {})
        return next
    }

    private async drainPendingToDisk(): Promise<void> {
        if (!this.file || this.pendingLines.length === 0) {
            return
        }
        const lines = this.pendingLines.splice(0)
        const chunk = lines.join('')
        if (!chunk) {
            return
        }
        try {
            await appendFile(this.file, chunk, { mode: 0o600 })
        } catch (error) {
            // One append that could not be made lost every row it held: each is counted.
            this.warn(error, lines.length)
        }
    }

    private warn(error: unknown, lost = 1): void {
        this.failures += lost
        const now = this.now()
        if (this.warnedAt !== null && now - this.warnedAt < WARN_EVERY_MS) return
        this.warnedAt = now
        console.warn(`[MODEL RELAY] could not keep the record of calls (${this.failures} time(s) since the hub started): ${error instanceof Error ? error.message : String(error)}`)
    }
}
