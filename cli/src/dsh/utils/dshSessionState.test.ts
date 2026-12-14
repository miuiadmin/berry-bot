import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readDshLastUsedModel, readDshModelSelection } from './dshSessionState'

describe('what dsh keeps of what a session last ran on', () => {
    const dirs: string[] = []
    const home = () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-state-'))
        dirs.push(dir)
        return dir
    }
    afterEach(() => {
        while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    it("is read from the session's project cache, under the home dsh is told of (DSH_HOME)", async () => {
        const dir = home()
        const cache = join(dir, 'storages', 'session_projcache', 'sessions')
        mkdirSync(cache, { recursive: true })
        const lastUsed = { provider: 'berry-8a1cdb8b', model: 'deepseek-v4-flash-aipm' }
        writeFileSync(join(cache, 'dsh-1.json'), JSON.stringify({
            version: 7,
            record: { identity: { formatVersion: 4 }, rows: { modelSelection: { ver: 3, seq: 1, val: { lastUsed, pending: null } } } },
        }))
        expect(await readDshLastUsedModel('dsh-1', { DSH_HOME: dir })).toEqual(lastUsed)
    })

    it('keeps the selection dsh opens on first (pending) apart from the one it last ran', async () => {
        const dir = home()
        const cache = join(dir, 'storages', 'session_projcache', 'sessions')
        mkdirSync(cache, { recursive: true })
        writeFileSync(join(cache, 'dsh-2.json'), JSON.stringify({
            record: { rows: { modelSelection: { val: { pending: { provider: 'berry-8a1cdb8b', model: 'a' }, lastUsed: { provider: 'deepseek-official', model: 'b' } } } } },
        }))
        expect(await readDshModelSelection('dsh-2', { DSH_HOME: dir })).toEqual({
            pending: { provider: 'berry-8a1cdb8b', model: 'a' },
            lastUsed: { provider: 'deepseek-official', model: 'b' },
        })
        // The last used is what `readDshLastUsedModel` has always answered.
        expect(await readDshLastUsedModel('dsh-2', { DSH_HOME: dir })).toEqual({ provider: 'deepseek-official', model: 'b' })
        // A session that never had a pick has no pending selection.
        writeFileSync(join(cache, 'dsh-3.json'), JSON.stringify({ record: { rows: { modelSelection: { val: { lastUsed: { provider: 'berry-a8498be4', model: 'c' }, pending: null } } } } }))
        expect(await readDshModelSelection('dsh-3', { DSH_HOME: dir })).toEqual({ pending: null, lastUsed: { provider: 'berry-a8498be4', model: 'c' } })
    })

    it('says nothing of a session it has no record of, of a record that is not as expected, or of a name that is no session id', async () => {
        const dir = home()
        const cache = join(dir, 'storages', 'session_projcache', 'sessions')
        mkdirSync(cache, { recursive: true })
        writeFileSync(join(cache, 'torn.json'), '{ not json')
        writeFileSync(join(cache, 'nameless.json'), JSON.stringify({ record: { rows: { modelSelection: { val: { lastUsed: { provider: '', model: 'x' } } } } } }))
        writeFileSync(join(cache, 'older.json'), JSON.stringify({ record: { rows: {} } }))
        const env = { DSH_HOME: dir }
        expect(await readDshLastUsedModel('never-seen', env)).toBeNull()
        expect(await readDshLastUsedModel('torn', env)).toBeNull()
        expect(await readDshLastUsedModel('nameless', env)).toBeNull()
        expect(await readDshLastUsedModel('older', env)).toBeNull()
        expect(await readDshLastUsedModel('../etc/passwd', env)).toBeNull()
    })
})
