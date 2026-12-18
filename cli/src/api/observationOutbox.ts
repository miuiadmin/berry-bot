import { waitBlocks, waitFor, type Wait } from '@berry/protocol/wait'
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { chmod, link, lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ObservationEventSchema, type ObservationEvent } from '@berry/protocol/observation'
import { withSettingsFileLock } from '@berry/protocol/settingsFileLock'

/** How often queued observations are flushed. */
const OBSERVATION_FLUSH_MS = 1000
/** How long a cancel request may take before it is abandoned. */
const OBSERVATION_CANCEL_TIMEOUT_MS = 8000

type Reply = { ok: boolean; enabled: boolean }
type Options = {
    home: string
    server: string
    token: string
    scope: 'agent' | 'session'
    id: string
    send: (events: ObservationEvent[]) => Promise<Reply>
}

const LIMIT = 256
const DAY = 86_400_000
const MAX_BYTES = 4096
const hash = (text: string) => createHash('sha256').update(text).digest()
const filename = (id: string) => hash(id).toString('hex') + '.evt'

function valid(input: unknown): ObservationEvent | undefined {
    const result = ObservationEventSchema.safeParse(input)
    if (!result.success) return
    const age = Date.now() - result.data.at
    if (age < 0 || age >= DAY || Buffer.byteLength(JSON.stringify(result.data)) > MAX_BYTES) return
    return result.data
}

// Network waits never hold the filesystem lock or delay persistence. The owner
// fence keeps a superseded connection's late ACK/revocation off the new queue.
export class ObservationOutbox {
    private readonly dir: string
    private readonly key: Buffer
    private readonly send: Options['send']
    private readonly saved = new Map<string, ObservationEvent>()
    private readonly pending = new Map<string, ObservationEvent>()
    private disk = Promise.resolve()
    private owner = ''
    private enabled = false
    /** When the next flush may run (a `Wait`), and the probe's own deadline. */
    private retryWait: Wait | null = null
    private probeWait: Wait | null = null
    private delay = 1000
    private timer?: ReturnType<typeof setInterval>
    private cancel?: () => void
    private sending?: Promise<void>

    constructor({ home, server, token, scope, id, send }: Options) {
        const identity = JSON.stringify([server, token, scope, id])
        this.dir = join(home, 'observations-' + hash(identity).toString('hex'))
        this.key = hash('observation-v1:' + identity)
        this.send = send
    }

    start(): void {
        if (this.timer) return
        const owner = randomUUID()
        this.owner = owner
        this.probeWait = null
        this.retryWait = null
        this.delay = 1000
        this.timer = setInterval(() => { void this.flush() }, OBSERVATION_FLUSH_MS)
        this.timer.unref()
        this.enqueue(async () => {
            await mkdir(this.dir, { recursive: true, mode: 0o700 })
            if (!(await lstat(this.dir)).isDirectory()) throw new Error('Invalid observation directory')
            await chmod(this.dir, 0o700)
            const temp = join(this.dir, '.owner.tmp')
            await unlink(temp).catch(() => {})
            await writeFile(temp, owner, { mode: 0o600, flag: 'wx' })
            await rename(temp, join(this.dir, '.owner'))
            this.pending.clear()
            this.saved.clear()
            for (const name of await readdir(this.dir)) {
                if (/^[a-f0-9]{64}\.evt\.tmp$/.test(name)) await unlink(join(this.dir, name))
                if (!/^[a-f0-9]{64}\.evt$/.test(name)) continue
                const path = join(this.dir, name)
                const stat = await lstat(path)
                let event: ObservationEvent | undefined
                if (stat.isFile() && stat.size <= MAX_BYTES + 28 && this.saved.size < LIMIT) {
                    await chmod(path, 0o600)
                    event = this.decode(await readFile(path))
                }
                if (event && filename(event.id) === name) this.saved.set(event.id, event)
                else await unlink(path)
            }
        }, true)
        void this.flush()
    }

    record(event: ObservationEvent): void {
        if (!this.enabled || this.pending.size + this.saved.size >= LIMIT) return
        try {
            const clean = valid(event)
            if (!clean || this.saved.has(clean.id) || this.pending.has(clean.id)) return
            this.pending.set(clean.id, clean)
            if (this.pending.size === 1) this.enqueue(() => this.persist())
        } catch { /* Malformed diagnostics must not affect the caller. */ }
    }

    stop(): void {
        clearInterval(this.timer)
        this.timer = undefined
        this.enabled = false
        this.cancel?.()
        this.sending = undefined
    }

    async flush(): Promise<void> {
        if (this.timer && !this.sending) {
            const owner = this.owner
            this.sending = this.drain(owner).catch(() => {}).finally(() => {
                if (owner === this.owner) this.sending = undefined
            })
        }
        await this.sending
        await this.disk
    }

    private enqueue(work?: () => Promise<void>, claim = false): void {
        const owner = this.owner
        this.disk = this.disk.then(() => withSettingsFileLock(this.dir, async () => {
            if (!claim && await readFile(join(this.dir, '.owner'), 'utf8') !== owner) {
                if (owner === this.owner) this.stop()
                return
            }
            await work?.()
        })).catch(() => {
            // Fail closed on storage/permission errors. A new start reloads disk.
            if (owner === this.owner) this.stop()
        })
    }

    private async persist(): Promise<void> {
        for (const [id, event] of this.pending) {
            const path = join(this.dir, filename(id))
            const nonce = randomBytes(12)
            const cipher = createCipheriv('aes-256-gcm', this.key, nonce)
            const data = Buffer.concat([nonce, cipher.update(JSON.stringify(event)), cipher.final(), cipher.getAuthTag()])
            await writeFile(path + '.tmp', data, { flag: 'wx', mode: 0o600 })
            // Publish a complete file without replacing an existing event ID.
            await link(path + '.tmp', path)
            await unlink(path + '.tmp')
            this.saved.set(id, event)
            this.pending.delete(id)
        }
    }

    private decode(data: Buffer): ObservationEvent | undefined {
        try {
            const cipher = createDecipheriv('aes-256-gcm', this.key, data.subarray(0, 12))
            cipher.setAuthTag(data.subarray(-16))
            const body = Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()])
            return valid(JSON.parse(body.toString()))
        } catch { return undefined }
    }

    private async remove(events: ObservationEvent[]): Promise<void> {
        for (const { id } of events) {
            await unlink(join(this.dir, filename(id)))
            this.saved.delete(id)
        }
    }

    private async request(events: ObservationEvent[]): Promise<Reply | undefined> {
        const owner = this.owner
        let timeout: ReturnType<typeof setTimeout> | undefined
        try {
            const deadline = new Promise<undefined>(resolve => {
                this.cancel = () => resolve(undefined)
                timeout = setTimeout(this.cancel, OBSERVATION_CANCEL_TIMEOUT_MS)
                timeout.unref()
            })
            return await Promise.race([deadline, this.send(structuredClone(events))])
        } catch { return undefined } finally {
            clearTimeout(timeout)
            if (owner === this.owner) this.cancel = undefined
        }
    }

    private async drain(owner: string): Promise<void> {
        const active = () => this.timer && this.owner === owner
        // Probe immediately, in parallel with opening and validating the spool.
        let initial = this.probeWait === null ? this.request([]) : undefined
        while (active()) {
            await this.disk
            if (!active()) return
            const now = Date.now()
            const expired = [...this.saved.values()].filter(e => now - e.at >= DAY)
            if (expired.length) {
                this.enqueue(() => this.remove(expired))
                continue
            }
            const probe = !waitBlocks(this.probeWait, now)
            if (!probe && (!this.enabled || waitBlocks(this.retryWait, now) || !this.saved.size)) return
            const batch = probe ? [] : [...this.saved.values()].slice(0, 32)
            if (!probe) {
                this.enqueue() // Check ownership again before replay.
                await this.disk
                if (!active()) return
            }
            const reply = await (initial ?? this.request(batch))
            initial = undefined
            if (!active()) return
            if (reply?.ok !== true || typeof reply.enabled !== 'boolean') {
                this.retryWait = waitFor('observation:flush', this.delay, Date.now(), 'retry')
                this.delay = Math.min(30_000, this.delay * 2)
                if (probe) this.probeWait = this.retryWait
                return
            }
            this.enabled = reply.enabled
            if (probe) this.probeWait = waitFor('observation:probe', 30_000, Date.now(), 'retry')
            if (!reply.enabled) {
                this.pending.clear()
                this.enqueue(() => this.remove([...this.saved.values()]))
                return
            }
            if (!probe) {
                this.delay = 1000
                this.retryWait = null
                this.enqueue(() => this.remove(batch))
            }
        }
    }
}
