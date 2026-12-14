import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { logger } from '@/ui/logger'
import type { ChildExitNotice } from './childExitNotice'

const evidence = z.object({
    sid: z.string().min(1),
    pid: z.number().int().positive(),
    processStartMarker: z.string().refine(marker => Boolean(marker.trim())),
    exitKind: z.literal('unexpected_exit'),
    time: z.number().int().positive()
}).strict()
type Evidence = z.infer<typeof evidence>
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

/** One immutable file per observation. An old ACK can only remove that exact observation. */
export class ChildExitNoticeJournal {
    private readonly scope: string
    private readonly directory: string
    private readonly pending = new Map<string, Evidence>()
    private readonly unsaved = new Set<string>()
    private readonly sending = new Set<string>()

    constructor(home: string, origin: string, token: string, machineId: string) {
        this.scope = hash(JSON.stringify([origin, token, machineId]))
        this.directory = join(home, 'pending-child-exits', this.scope)
    }

    private path(item: Evidence): string {
        return join(this.directory, `${hash(JSON.stringify([this.scope, item]))}.json`)
    }

    restore(): void {
        let files: string[]
        try { files = readdirSync(this.directory) } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logger.warn('[runner] Failed to read pending exits', error)
            return
        }
        for (const file of files) {
            if (!/^[a-f0-9]{64}\.json$/.test(file)) continue
            const path = join(this.directory, file)
            try {
                const item = evidence.parse(JSON.parse(readFileSync(path, 'utf8')))
                if (this.path(item) !== path) throw new Error('Exit evidence identity mismatch')
                this.pending.set(path, item)
            } catch {
                logger.warn('[runner] Ignoring invalid exit evidence', file)
            }
        }
    }

    record(notice: ChildExitNotice): void {
        const parsed = evidence.safeParse(notice)
        if (!parsed.success) return
        const path = this.path(parsed.data)
        this.pending.set(path, parsed.data)
        this.save(path, parsed.data)
    }

    private save(path: string, item: Evidence): void {
        const temp = `${path}.${randomUUID()}`
        try {
            mkdirSync(this.directory, { recursive: true, mode: 0o700 })
            writeFileSync(temp, JSON.stringify(item), { flag: 'wx', mode: 0o600, flush: true })
            renameSync(temp, path)
            this.unsaved.delete(path)
        } catch (error) {
            this.unsaved.add(path)
            logger.warn('[runner] Exit evidence only in memory; retrying', error)
            try { rmSync(temp, { force: true }) } catch { /* ignored by restore */ }
        }
    }

    // Rotate a bounded batch on heartbeat so stale or old-Core notices cannot starve newer exits.
    flush(send?: (item: Evidence) => Promise<boolean>): void {
        for (const path of this.unsaved) this.save(path, this.pending.get(path)!)
        if (!send) return
        for (const [path, item] of [...this.pending]) {
            if (this.sending.size >= 8) break
            if (this.sending.has(path)) continue
            this.pending.delete(path)
            this.pending.set(path, item)
            this.sending.add(path)
            void send(item).then(ok => {
                if (ok !== true) return
                rmSync(path, { force: true })
                this.pending.delete(path)
                this.unsaved.delete(path)
            }).catch(error => logger.debug('[runner] Exit evidence still pending', error))
                .finally(() => this.sending.delete(path))
        }
    }
}
