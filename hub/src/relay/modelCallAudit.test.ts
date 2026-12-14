import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MODEL_RELAY_AUDIT_DAYS, ModelCallAuditRowSchema, type ModelCallAuditRow } from '@berry/protocol/modelCatalog'
import { ModelCallAudit } from './modelCallAudit'

const DAY = 24 * 60 * 60_000
const dirs: string[] = []

const row = (at: number, extra: Partial<ModelCallAuditRow> = {}): ModelCallAuditRow => ({
    at, sessionId: 's1', caller: 'm-home', provider: 'm-work', gateway: 'src_aaaaaaaa', model: 'glm-5.4', end: 'ok', reason: null, bytesIn: 10, bytesOut: 20, ms: 5, ...extra,
})
const refused = (at: number, reason: string): ModelCallAuditRow => row(at, { sessionId: null, caller: null, provider: null, model: null, end: 'refused', reason, bytesIn: 0, bytesOut: 0, ms: 0 })

describe('the hub\'s record of the calls that went through its entry', () => {
    afterEach(() => {
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    const file = (): string => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-model-call-audit-'))
        dirs.push(dir)
        return join(dir, 'model-call-audit.jsonl')
    }
    const lines = (path: string): ModelCallAuditRow[] => readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as ModelCallAuditRow)
    const newestFirst = (rows: ModelCallAuditRow[]) => [...rows].reverse()

    it('keeps rows in memory only when there is no file: the newest first, at most five hundred, of one machine when asked', () => {
        let now = 1000
        const audit = new ModelCallAudit(undefined, () => now)
        audit.start()
        expect(audit.recent()).toEqual([])
        const rows = [row(now), (now += 1, row(now, { caller: 'm-work', provider: 'm-home' })), (now += 1, refused(now, 'no session token'))]
        for (const entry of rows) audit.add(entry)
        expect(audit.recent()).toEqual(newestFirst(rows))
        expect(audit.recent(2).map((entry) => entry.at)).toEqual([1002, 1001])
        // Of one machine: those it asked for and those it answered; a refused call with no session names neither.
        expect(audit.recent(200, 'm-home').map((entry) => entry.at)).toEqual([1001, 1000])
        expect(audit.recent(200, 'm-work').map((entry) => entry.at)).toEqual([1001, 1000])
        expect(audit.recent(200, 'm-other')).toEqual([])
        // At most five hundred rows are kept in memory; the oldest go.
        for (let index = 0; index < 600; index += 1) audit.add(row((now += 1), { sessionId: `s${index}` }))
        const recent = audit.recent(1000)
        expect(recent).toHaveLength(500)
        expect(recent[0]?.sessionId).toBe('s599')
        expect(recent.at(-1)?.sessionId).toBe('s100')
        expect(() => audit.prune()).not.toThrow()
    })

    it('writes one line per row, owner-only, and reads the newest first', async () => {
        let now = 1000
        const path = file()
        const audit = new ModelCallAudit(path, () => now)
        // At start there is nothing to read, and nothing is written.
        audit.start()
        expect(existsSync(path)).toBe(false)
        const rows = [row(now), (now += 1, row(now, { caller: 'm-work', provider: 'm-home' })), (now += 1, refused(now, 'no session token'))]
        for (const entry of rows) audit.add(entry)
        await audit.flush()
        expect(statSync(path).mode & 0o777).toBe(0o600)
        expect(lines(path)).toEqual(rows)
        expect(audit.recent()).toEqual(newestFirst(rows))
        expect(audit.recent(200, 'm-work').map((entry) => entry.at)).toEqual([1001, 1000])
        // Every line is a row of the contract, and nothing but a row: its fields are the ten the schema names.
        for (const entry of lines(path)) {
            expect(ModelCallAuditRowSchema.safeParse(entry).success).toBe(true)
            expect(Object.keys(entry).sort()).toEqual(['at', 'bytesIn', 'bytesOut', 'caller', 'end', 'gateway', 'model', 'ms', 'provider', 'reason', 'sessionId'].sort())
        }
        await audit.close()
    })

    it('at start, drops what has aged out of the file, rewrites it without them, and takes the newest rows into memory', () => {
        const path = file()
        const now = 8 * DAY
        const agedOut = row(now - 7 * DAY - 1, { sessionId: 'aged-out' })
        const onTheLine = row(now - 7 * DAY, { sessionId: 'seven-days' })
        const kept = row(now - 6 * DAY, { sessionId: 'kept' })
        writeFileSync(path, [agedOut, onTheLine, kept].map((entry) => JSON.stringify(entry)).join('\n') + '\n{"cut short by a crash\n' + JSON.stringify({ not: 'a row' }) + '\n', { mode: 0o644 })
        expect(MODEL_RELAY_AUDIT_DAYS).toBe(7)
        const audit = new ModelCallAudit(path, () => now)
        audit.start()
        // Seven days to the millisecond is still inside; a line cut short by a crash, and one that is not a row, are dropped. The newest come first.
        expect(audit.recent()).toEqual([kept, onTheLine])
        expect(lines(path)).toEqual([onTheLine, kept])
        expect(statSync(path).mode & 0o777).toBe(0o600)
        expect(existsSync(`${path}.tmp`)).toBe(false)
    })

    it('prune rewrites the file without what aged out, and the rows in memory follow', async () => {
        let now = 1000
        const path = file()
        const audit = new ModelCallAudit(path, () => now)
        audit.start()
        const early = row(now)
        audit.add(early)
        now += 7 * DAY + 1
        const late = row(now, { sessionId: 'later' })
        audit.add(late)
        await audit.flush()
        expect(lines(path)).toEqual([early, late])
        await audit.prune()
        expect(lines(path)).toEqual([late])
        expect(statSync(path).mode & 0o777).toBe(0o600)
        expect(audit.recent()).toEqual([late])
        // A line that cannot be read costs only itself.
        writeFileSync(path, `${JSON.stringify(late)}\nnot json\n`)
        await audit.prune()
        expect(lines(path)).toEqual([late])
        // Nothing to read at all: nothing is written.
        rmSync(path)
        await audit.prune()
        expect(existsSync(path)).toBe(false)
        await audit.close()
    })

    it('says it when it cannot write — again after ten minutes while it still cannot, not once and never more — counts the failures (each row of a failed append), and keeps the rows in memory all the same', async () => {
        const warnings: string[] = []
        const spy = spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(' ')) })
        try {
            let now = 1
            const dir = mkdtempSync(join(tmpdir(), 'berry-model-call-audit-'))
            dirs.push(dir)
            const path = join(dir, 'no-such-dir', 'model-call-audit.jsonl')
            const audit = new ModelCallAudit(path, () => now)
            audit.add(row(1))
            audit.add(row(2))
            // The two rows go to the file in one append, which cannot be made.
            await audit.flush()
            await audit.prune()
            expect(warnings).toHaveLength(1)
            expect(warnings[0]).toContain('could not keep the record of calls')
            // (The rewrite found nothing to read and said nothing of that: only the two rows failed — one append, two rows.)
            expect(audit.failures).toBe(2)
            // Said once in ten minutes, whatever happens meanwhile; counted every time.
            now = 1 + 10 * 60_000 - 1
            audit.add(row(now))
            await audit.flush()
            expect(warnings).toHaveLength(1)
            expect(audit.failures).toBe(3)
            now += 2
            audit.add(row(now))
            await audit.flush()
            expect(warnings).toHaveLength(2)
            expect(audit.recent().map((entry) => entry.at)).toEqual([now, 600_000, 2, 1])
            await audit.close()
        } finally {
            spy.mockRestore()
        }
    })

    it('debounces async disk appends and flushes reliably on close (OPT-24d)', async () => {
        const path = file()
        const audit = new ModelCallAudit(path, () => 5000, { flushDebounceMs: 30 })
        audit.start()
        audit.add(row(5000, { sessionId: 'batch-1' }))
        audit.add(row(5001, { sessionId: 'batch-2' }))
        // Immediately after add(), in-memory recent() sees rows without blocking on sync disk write.
        expect(audit.recent().map((entry) => entry.sessionId)).toEqual(['batch-2', 'batch-1'])
        expect(existsSync(path)).toBe(false)

        // Wait for the debounce window to flush automatically.
        await new Promise((resolve) => setTimeout(resolve, 80))
        expect(lines(path).map((entry) => entry.sessionId)).toEqual(['batch-1', 'batch-2'])

        // Adding another row and calling close() immediately flushes without waiting for debounce.
        audit.add(row(5002, { sessionId: 'batch-3' }))
        await audit.close()
        expect(lines(path).map((entry) => entry.sessionId)).toEqual(['batch-1', 'batch-2', 'batch-3'])
    })
})
