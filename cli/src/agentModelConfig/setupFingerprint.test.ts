import { afterEach, describe, expect, it } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { computeSetupFingerprint, resetSetupFingerprintForTests, setupFiles, startSetupFingerprintWatcher } from './setupFingerprint'

describe('setup fingerprint', () => {
    const dirs: string[] = []
    afterEach(() => {
        resetSetupFingerprintForTests()
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    it('moves when a file appears, changes, or changes back; stays for a touch or a rewrite that leaves the contents as they were', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-setup-fingerprint-'))
        dirs.push(dir)
        const a = join(dir, 'a.yml')
        const b = join(dir, 'b.yml')
        const empty = await computeSetupFingerprint([a, b])
        expect(empty).toMatch(/^[0-9a-f]{64}$/)
        // Two different machines with the same files absent do not differ; a file that exists makes them differ.
        writeFileSync(a, '- id: x\n')
        const withA = await computeSetupFingerprint([a, b])
        expect(withA).not.toBe(empty)
        // Only the modification time moved (a touch, a backup tool, dsh rewriting a file as it was): the setup is as it was.
        utimesSync(a, 1_700_000_000, 1_700_000_000)
        const touched = await computeSetupFingerprint([a, b])
        expect(touched).toBe(withA)
        // Written again with the same contents: as it was.
        writeFileSync(a, '- id: x\n')
        expect(await computeSetupFingerprint([a, b])).toBe(withA)
        // The contents changed with neither size nor time moving (the same length, the time put back): the setup changed.
        writeFileSync(a, '- id: y\n')
        utimesSync(a, 1_700_000_000, 1_700_000_000)
        const changed = await computeSetupFingerprint([a, b])
        expect(changed).not.toBe(withA)
        // Back to what it was: the fingerprint is too.
        writeFileSync(a, '- id: x\n')
        expect(await computeSetupFingerprint([a, b])).toBe(withA)
        // A file that appears makes it move; the same file gone makes it move back.
        writeFileSync(b, 'refs: {}\n')
        const withB = await computeSetupFingerprint([a, b])
        expect(withB).not.toBe(withA)
        rmSync(b)
        expect(await computeSetupFingerprint([a, b])).toBe(withA)
        // Permission changes alone do not count: only the contents are read.
        chmodSync(a, 0o600)
        expect(await computeSetupFingerprint([a, b])).toBe(withA)
    })

    it('a file that cannot be read counts as absent, as one that is not there', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-setup-unreadable-'))
        dirs.push(dir)
        const file = join(dir, 'cordis.patch.yml')
        const absent = await computeSetupFingerprint([file])
        // Something sits at the path that is no file (a directory): its contents cannot be read.
        mkdirSync(file)
        expect(await computeSetupFingerprint([file])).toBe(absent)
        rmSync(file, { recursive: true })
        writeFileSync(file, 'providers: {}\n')
        expect(await computeSetupFingerprint([file])).not.toBe(absent)
    })

    it('a dsh profile patch file that dsh rewrites as it was (it saves the selected model on every pick) does not move the fingerprint; one whose default model really changed does', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-setup-dsh-patch-'))
        dirs.push(dir)
        const file = join(dir, 'cordis.patch.yml')
        const patch = readFileSync(join(import.meta.dirname, '__fixtures__', 'dsh-cordis-patch.profile.yml'), 'utf8')
        writeFileSync(file, patch, { mode: 0o600 })
        const before = await computeSetupFingerprint([file])

        // What dsh does when a session of berry-bot's picks a model: writes the profile's patch file whole again — the
        // contents as they were. It must not read as the machine's setup having changed.
        for (const seconds of [60, 120, 180]) {
            writeFileSync(file, patch, { mode: 0o600 })
            // Rewritten at another time, as the picks are moments apart.
            utimesSync(file, 1_700_000_000 + seconds, 1_700_000_000 + seconds)
            expect(await computeSetupFingerprint([file])).toBe(before)
        }

        // The default model of the profile really changed (the owner picked another one in dsh itself): that is a change.
        writeFileSync(file, patch.replace('deepseek-v4-flash\"]', 'deepseek-v4-pro\"]'), { mode: 0o600 })
        expect(await computeSetupFingerprint([file])).not.toBe(before)
    })

    it('the background watcher keeps the fingerprint through a rewrite as it was, and moves it when the contents change', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-setup-watcher-rewrite-'))
        dirs.push(dir)
        const file = join(dir, 'cordis.patch.yml')
        writeFileSync(file, '- id: agent\n  config:\n    defaultModel: \'["deepseek-official","deepseek-v4-flash"]\'\n')
        const { currentSetupFingerprint } = await import('./setupFingerprint')
        const settle = async (expected: (value: string | undefined) => boolean): Promise<string | undefined> => {
            for (let i = 0; i < 200 && !expected(currentSetupFingerprint()); i++) {
                await new Promise((resolve) => setTimeout(resolve, 10))
            }
            return currentSetupFingerprint()
        }
        const stop = startSetupFingerprintWatcher([file], 20)
        try {
            const first = await settle((value) => value !== undefined)
            expect(first).toMatch(/^[0-9a-f]{64}$/)
            // Rewritten as it was: a few ticks on, still the same value.
            writeFileSync(file, '- id: agent\n  config:\n    defaultModel: \'["deepseek-official","deepseek-v4-flash"]\'\n')
            await new Promise((resolve) => setTimeout(resolve, 120))
            expect(currentSetupFingerprint()).toBe(first)
            // Changed: the heartbeat soon carries another value.
            writeFileSync(file, '- id: agent\n  config:\n    defaultModel: \'["deepseek-official","deepseek-v4-pro"]\'\n')
            const moved = await settle((value) => value !== undefined && value !== first)
            expect(moved).not.toBe(first)
            expect(moved).toBe(await computeSetupFingerprint([file]))
        } finally {
            stop()
        }
    })

    it('a file too large to be a configuration file is not read whole: it counts by its size and time, as before', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-setup-too-large-'))
        dirs.push(dir)
        const file = join(dir, 'huge.yml')
        writeFileSync(file, Buffer.alloc(16 * 1024 * 1024 + 1))
        const big = await computeSetupFingerprint([file])
        expect(big).toMatch(/^[0-9a-f]{64}$/)
        utimesSync(file, 1_700_000_000, 1_700_000_000)
        expect(await computeSetupFingerprint([file])).not.toBe(big)
    })

    it('names the files of a machine\'s setup when they are given; nothing real inside a test', () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-setup-files-'))
        dirs.push(dir)
        const files = setupFiles({ claudeSettingsPath: join(dir, 'settings.json'), dshHome: join(dir, 'dsh'), env: { HOME: dir } })
        expect(files).toEqual([
            join(dir, 'settings.json'),
            join(dir, 'dsh', 'profiles', 'acp', 'cordis.patch.yml'),
            join(dir, 'dsh', 'cordis.patch.yml'),
            join(dir, 'dsh', '.credentials.yaml'),
            join(dir, 'dsh', 'profiles', 'acp', 'cordis.yml'),
        ])
        expect(setupFiles({ env: { HOME: dir } })).toEqual([])
    })

    it('keeps the last value computed in the background for the heartbeat, and stops when told', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-setup-watcher-'))
        dirs.push(dir)
        const file = join(dir, 'cordis.patch.yml')
        const stop = startSetupFingerprintWatcher([file], 20)
        try {
            let value: string | undefined
            for (let i = 0; i < 100 && !value; i += 1) {
                await new Promise((resolve) => setTimeout(resolve, 10))
                const { currentSetupFingerprint } = await import('./setupFingerprint')
                value = currentSetupFingerprint()
            }
            expect(value).toMatch(/^[0-9a-f]{64}$/)
            expect(value).toBe(await computeSetupFingerprint([file]))
        } finally {
            stop()
        }
    })
})
