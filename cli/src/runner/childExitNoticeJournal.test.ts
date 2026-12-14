import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { ChildExitNoticeJournal } from './childExitNoticeJournal'

it('binds evidence to Core and machine; corrupt evidence never replays or blocks a valid generation', async () => {
    const home = mkdtempSync(join(tmpdir(), 'exit-journal-'))
    const journal = (url = 'core', machine = 'device') => new ChildExitNoticeJournal(home, url, 'secret-token', machine)
    const notice = { sid: 's', processStartMarker: 'old', time: 100, pid: 1, exitKind: 'unexpected_exit' } as const
    const current = { ...notice, processStartMarker: 'new', time: 200 }
    try {
        const source = journal()
        source.record(notice)
        const root = join(home, 'pending-child-exits')
        const dir = join(root, readdirSync(root)[0])
        const path = join(dir, readdirSync(dir)[0])
        expect(readFileSync(path, 'utf8')).not.toContain('secret-token')
        writeFileSync(path, JSON.stringify({ ...notice, sid: 'different' }))
        source.record(current)
        const send = vi.fn(async () => true)
        for (const other of [journal('other'), journal('core', 'other')]) {
            other.restore()
            other.flush(send)
        }
        expect(send).not.toHaveBeenCalled()
        const restarted = journal()
        restarted.restore()
        restarted.flush(send)
        restarted.flush(send)
        expect(send).toHaveBeenCalledTimes(1)
        expect(send).toHaveBeenCalledWith(current)
        await vi.waitFor(() => expect(readdirSync(dir)).toHaveLength(1))
    } finally {
        rmSync(home, { recursive: true, force: true })
    }
})
