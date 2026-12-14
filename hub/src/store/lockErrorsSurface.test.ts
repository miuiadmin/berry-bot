import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _resetConfigurationForTests, createConfiguration } from '../configuration'
import { Store } from './index'

async function until(what: () => boolean, ms = 5_000): Promise<void> {
    const deadline = Date.now() + ms
    while (!what()) {
        if (Date.now() > deadline) throw new Error('not in time')
        await Bun.sleep(10)
    }
}

const codeOf = (error: unknown): string => String((error as { code?: unknown } | null)?.code)

describe('in the store, an error about a lock is given back as it is', () => {
    const made: Array<{ store: Store; other: Database; dir: string }> = []
    const make = (): { store: Store; other: Database; dir: string } => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-store-lock-'))
        const path = join(dir, 'hub.db')
        const store = new Store(path)
        const other = new Database(path, { create: true, readwrite: true, strict: true })
        const made_ = { store, other, dir }
        made.push(made_)
        return made_
    }
    afterEach(() => {
        for (const { store, other, dir } of made.splice(0)) {
            store.close()
            try { other.exec('ROLLBACK') } catch { /* not in one */ }
            other.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })
    let previousHome: string | undefined
    beforeAll(async () => {
        previousHome = process.env.BERRY_HOME
        process.env.BERRY_HOME = mkdtempSync(join(tmpdir(), 'berry-store-lock-home-'))
        _resetConfigurationForTests()
        await createConfiguration()
    })
    afterAll(() => {
        _resetConfigurationForTests()
        if (previousHome === undefined) delete process.env.BERRY_HOME
        else process.env.BERRY_HOME = previousHome
    })

    it('by what otherwise answers a plain result — a machine\'s metadata, a session\'s metadata — and by what otherwise answers a plain no', async () => {
        const { store, other } = make()
        const machine = store.machines.getOrCreateMachine('m-1', { name: 'one' }, {}, 'default')
        const session = store.sessions.getOrCreateSession('s-1', { path: '/tmp/s-1', host: 'localhost' }, null, 'default')
        // The database is the hub's own: each answers as it always did.
        expect(store.machines.updateMachineMetadata('m-1', { name: 'two' }, machine.metadataVersion, 'default').result).toBe('success')
        expect(store.sessions.updateSessionMetadata(session.id, { ...(session.metadata as Record<string, unknown> | null), note: 'x' }, session.metadataVersion, 'default').result).toBe('success')
        expect(store.sessions.setSessionModel(session.id, 'model-one', 'default')).toBe(true)
        // And what is not about a lock is still answered plainly: a version that is not the row's.
        expect(store.machines.updateMachineMetadata('m-1', { name: 'three' }, machine.metadataVersion, 'default').result).toBe('version-mismatch')

        other.exec('BEGIN IMMEDIATE')
        expect(store.writeGate.canWrite()).toBe(false)
        await until(() => store.writeGate.isPaused())
        const meetsTheLock = (write: () => unknown, what: string): void => {
            try {
                write()
            } catch (error) {
                expect(codeOf(error), what).toMatch(/^SQLITE_BUSY/)
                return
            }
            throw new Error(`${what}: answered as if nothing were the matter`)
        }
        meetsTheLock(() => store.machines.updateMachineMetadata('m-1', { name: 'four' }, machine.metadataVersion + 1, 'default'), "a machine's metadata")
        meetsTheLock(() => store.sessions.updateSessionMetadata(session.id, { ...(session.metadata as Record<string, unknown> | null), note: 'y' }, session.metadataVersion + 1, 'default'), "a session's metadata")
        meetsTheLock(() => store.sessions.setSessionModel(session.id, 'model-two', 'default'), "a session's model")
        other.exec('COMMIT')
        await until(() => store.writeGate.current === 'open')
        // Nothing of it was written; all of it goes through once the database answers.
        expect(store.machines.getMachine('m-1')?.metadata).toEqual({ name: 'two' })
        expect(store.sessions.setSessionModel(session.id, 'model-two', 'default')).toBe(true)
        expect(store.sessions.getSession(session.id)?.model).toBe('model-two')
    }, 20_000)

    it('and so, through the gate, a write that met the lock in the gate\'s few blind moments is done again — not lost, and not waited out for five seconds', async () => {
        const { store, other } = make()
        const session = store.sessions.getOrCreateSession('s-2', { path: '/tmp/s-2', host: 'localhost' }, null, 'default')
        // The gate has this moment found the database writable; its answer is good for a few milliseconds more.
        expect(store.writeGate.canWrite()).toBe(true)
        other.exec('BEGIN IMMEDIATE')
        const beganAt = performance.now()
        store.writeGate.run({ name: 'test:set-the-model', size: 0, invoke: () => { store.sessions.setSessionModel(session.id, 'model-again', 'default') } })
        const waitedMs = performance.now() - beganAt
        // The write met the lock: said, the gate knows now and keeps the event — in no more than half a second, not the five of the open state.
        expect(store.writeGate.current).not.toBe('open')
        expect(waitedMs).toBeGreaterThanOrEqual(400)
        expect(waitedMs).toBeLessThan(2_000)
        expect(store.writeGate.stats()).toMatchObject({ redone: 1, dropped: 0, escapes: 0 })
        other.exec('COMMIT')
        await until(() => store.writeGate.current === 'open' && store.writeGate.waiting === 0)
        expect(store.sessions.getSession(session.id)?.model).toBe('model-again')
    }, 20_000)
})
