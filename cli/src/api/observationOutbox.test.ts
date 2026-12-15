import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ObservationEvent } from '@berry/protocol/observation'
import { ObservationOutbox } from './observationOutbox'

type Options = ConstructorParameters<typeof ObservationOutbox>[0]
const yes = { ok: true, enabled: true }
const no = { ok: true, enabled: false }
const unknown = { ok: false, enabled: false }
const event = (): ObservationEvent => ({ id: randomUUID(), at: Date.now(), kind: 'connected' })
let home: string
const boxes: ObservationOutbox[] = []

function open(send: Options['send'], overrides: Partial<Options> = {}) {
    const box = new ObservationOutbox({
        home, server: 'private-server', token: 'private-token', scope: 'agent', id: 'private-id', send, ...overrides,
    })
    boxes.push(box)
    box.start()
    return box
}

async function files() {
    const [dir] = await readdir(home)
    const path = join(home, dir)
    return (await readdir(path)).filter(name => name.endsWith('.evt')).map(name => join(path, name))
}

beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'observation-test-'))
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
})

afterEach(async () => {
    for (const box of boxes) box.stop()
    await Promise.all(boxes.splice(0).map(box => box.flush()))
    vi.useRealTimers()
    await rm(home, { recursive: true, force: true })
})

describe('ObservationOutbox', () => {
    it('starts closed, probes while disabled, purges on revocation and can enable again', async () => {
        const send = vi.fn<Options['send']>().mockResolvedValue(no)
        const box = open(send)
        box.record(event())
        await box.flush()
        box.record(event())
        expect(send.mock.calls).toEqual([[[]]])
        send.mockResolvedValue(yes)
        vi.advanceTimersByTime(30_000)
        await box.flush()
        expect(send.mock.calls).toEqual([[[]], [[]]])
        box.record(event())
        send.mockResolvedValue(no)
        await box.flush()
        expect(send.mock.calls[2][0]).toHaveLength(1)
        expect(await files()).toEqual([])
        box.record(event())
        await box.flush()
        expect(send).toHaveBeenCalledTimes(3)
    })

    it('validates, snapshots and deduplicates; stop leaves private, encrypted per-ID files', async () => {
        const box = open(async () => yes)
        await box.flush()
        const item = event()
        box.record({ ...event(), token: 'secret' } as ObservationEvent)
        box.record({ ...event(), at: Date.now() - 86_400_000 })
        box.record({ ...event(), at: Date.now() + 1 })
        box.record({ ...event(), id: '../invalid' })
        box.record(item)
        box.record({ ...item, kind: 'disconnected' })
        box.stop()
        await box.flush()
        expect(vi.getTimerCount()).toBe(0)
        const paths = await files()
        expect(paths).toHaveLength(1)
        expect(paths[0]).not.toMatch(/private-|secret/)
        expect((await readFile(paths[0])).toString()).not.toMatch(/connected|secret|private-/)
        if (process.platform !== 'win32') {
            expect((await stat(paths[0])).mode & 0o777).toBe(0o600)
            expect((await stat(join(paths[0], '..'))).mode & 0o777).toBe(0o700)
        }
        const send = vi.fn<Options['send']>().mockResolvedValue(yes)
        await open(send).flush()
        expect(send.mock.calls).toEqual([[[]], [[item]]])
        expect(await files()).toEqual([])
    })

    it('backs off on unknown ACK and retries identical payload after a hung send', async () => {
        const send = vi.fn<Options['send']>().mockResolvedValueOnce(yes).mockResolvedValueOnce(unknown)
        const box = open(send)
        await box.flush()
        const item = event()
        box.record(item)
        await box.flush()
        await box.flush()
        expect(send).toHaveBeenCalledTimes(2)
        expect(await files()).toHaveLength(1)
        let entered!: () => void
        const started = new Promise<void>(resolve => { entered = resolve })
        send.mockImplementationOnce(() => { entered(); return new Promise(() => {}) }).mockResolvedValue(yes)
        vi.advanceTimersByTime(1000)
        await started
        vi.advanceTimersByTime(8000)
        await box.flush()
        expect(await files()).toHaveLength(1)
        vi.advanceTimersByTime(2000)
        await box.flush()
        expect(send.mock.calls).toEqual([[[]], [[item]], [[item]], [[item]]])
        expect(await files()).toEqual([])
    })

    it('isolates every identity dimension and fences stale revocation', async () => {
        let finish!: (reply: typeof no) => void
        let entered!: () => void
        const started = new Promise<void>(resolve => { entered = resolve })
        const old = open(async events => events.length ? new Promise(resolve => { finish = resolve; entered() }) : yes)
        await old.flush()
        const first = event()
        old.record(first)
        const sending = old.flush()
        await started
        for (const change of [{ token: 'other' }, { server: 'other' }, { scope: 'session' as const }, { id: 'other' }]) {
            const isolated = vi.fn<Options['send']>().mockResolvedValue(yes)
            await open(isolated, change).flush()
            expect(isolated.mock.calls).toEqual([[[]]])
        }
        const current = open(async events => events.length ? unknown : yes)
        await current.flush()
        const second = event()
        current.record(second)
        await current.flush()
        finish(no)
        await sending
        current.stop()
        const send = vi.fn<Options['send']>().mockResolvedValue(yes)
        await open(send).flush()
        expect(send.mock.calls[1][0]).toEqual(expect.arrayContaining([first, second]))
    })

    it('persists while transport hangs and ignores a stopped generation on restart', async () => {
        let finish!: (reply: typeof no) => void
        let entered!: () => void
        const started = new Promise<void>(resolve => { entered = resolve })
        const send = vi.fn<Options['send']>().mockResolvedValueOnce(yes)
            .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; entered() }))
            .mockResolvedValue(yes)
        const box = open(send)
        expect(send).toHaveBeenCalledWith([])
        await box.flush()
        const first = event()
        const second = event()
        box.record(first)
        const sending = box.flush()
        await started
        box.record(second)
        box.stop()
        await sending
        expect(await files()).toHaveLength(2)
        box.start()
        finish(no)
        await box.flush()
        expect(send.mock.calls[3][0]).toEqual(expect.arrayContaining([first, second]))
        expect(await files()).toEqual([])
    })

    it('caps bursts and drains batches of at most 32', async () => {
        const send = vi.fn<Options['send']>().mockResolvedValue(yes)
        const box = open(send)
        await box.flush()
        for (let i = 0; i < 500; i++) box.record(event())
        await Promise.all([box.flush(), box.flush()])
        const sizes = send.mock.calls.map(([batch]) => batch.length)
        expect(sizes).toEqual([0, ...Array(8).fill(32)])
        expect(await files()).toEqual([])
    })

    it('drops corrupt and expired files and never follows event symlinks', async () => {
        const box = open(async () => yes)
        await box.flush()
        for (let i = 0; i < 3; i++) box.record(event())
        box.stop()
        await box.flush()
        const [bad, linked] = await files()
        await writeFile(bad, 'bad')
        if (process.platform !== 'win32') {
            await rm(linked)
            await symlink(bad, linked)
        }
        vi.setSystemTime(Date.now() + 86_400_000)
        const send = vi.fn<Options['send']>().mockResolvedValue(yes)
        await open(send).flush()
        expect(send.mock.calls).toEqual([[[]]])
        expect(await files()).toEqual([])
    })
})
