import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

const options = z.object({ steered: z.boolean().optional(), clearQueuedThinkingGrace: z.boolean().optional() }).strict()
const receipt = z.object({ id: z.string().min(1), flags: options }).strict()
type Flags = z.infer<typeof options>
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

/** Only records the agent's local consumption decision, never prompt text, auth material or task success. */
export class ConsumptionJournal {
    private readonly directory: string
    private readonly pending = new Map<string, string>()
    constructor(home: string, origin: string, namespace: string, session: string, created: number) {
        this.directory = join(home, 'pending-consumption', digest(JSON.stringify([origin, namespace, session, created])))
    }

    restore(): Map<string, Flags> {
        const items = new Map<string, Flags>()
        let files: string[]
        try { files = readdirSync(this.directory) } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') return items
            throw err
        }
        for (const name of files) {
            if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
            const path = join(this.directory, name)
            const { id, flags } = receipt.parse(JSON.parse(readFileSync(path, 'utf8')))
            if (name !== `${digest(id)}.json`) throw new Error('Consumption receipt identity mismatch')
            items.set(id, flags)
            this.pending.set(id, path)
        }
        return items
    }

    record(id: string, flags: Flags): void {
        mkdirSync(this.directory, { recursive: true, mode: 0o700 })
        const target = join(this.directory, `${digest(id)}.json`)
        const temp = `${target}.${randomUUID()}`
        try {
            writeFileSync(temp, JSON.stringify({ id, flags }), { flag: 'wx', mode: 0o600, flush: true })
            renameSync(temp, target)
            this.pending.set(id, target)
        } finally { rmSync(temp, { force: true }) }
    }

    confirm(id: string): void {
        const path = this.pending.get(id)
        if (!path) return
        rmSync(path, { force: true })
        this.pending.delete(id)
    }
}
