import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KEEPALIVE_LABELS, isKeepAliveOwner, waitForLaunchdOwnerExit } from './launchdStandby'

describe('launchd KeepAlive after a detached Agent handoff', () => {
    let dir: string
    let lock: string
    const pid = process.pid + 7
    const never = new Promise<void>(() => {})
    beforeEach(() => {
        vi.useFakeTimers()
        dir = mkdtempSync(join(tmpdir(), 'berry-standby-'))
        lock = join(dir, 'runner.lock')
        writeFileSync(lock, String(pid))
    })
    afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true }) })
    it('recognises both the current and the pre-rename runner label', () => {
        expect(KEEPALIVE_LABELS).toContain('com.berry.bot.runner')
        expect(KEEPALIVE_LABELS).toContain('com.hapi.runner')
    })
    it('only waits for the exact launchd child with KeepAlive, not a nested/inherited pid', () => {
        const live = `gui/501/com.hapi.runner = {\n\tstate = running\n\tpid = 555\n\tproperties = keepalive | runatload\n}`
        expect(isKeepAliveOwner(live, 555)).toBe(true)
        expect(isKeepAliveOwner(live, 556)).toBe(false)
        expect(isKeepAliveOwner(live.replace('keepalive', 'other'), 555)).toBe(false)
        expect(isKeepAliveOwner(live.replace('running', 'spawn scheduled'), 555)).toBe(false)
        expect(isKeepAliveOwner(live.replace('pid =', '\tpid ='), 555)).toBe(false)
    })
    it('does not relaunch every 10s or take a replacement lock', async () => {
        const ended = vi.fn()
        const wait = waitForLaunchdOwnerExit(pid, lock, () => true, never).then(ended)
        await vi.advanceTimersByTimeAsync(60000)
        expect(ended).not.toHaveBeenCalled()
        writeFileSync(lock, '1234')
        await vi.advanceTimersByTimeAsync(5000)
        await wait
        expect(readFileSync(lock, 'utf8')).toBe('1234')
        expect(vi.getTimerCount()).toBe(0)
    })
    it('returns to launchd when the prior owner dies or stop is requested', async () => {
        await waitForLaunchdOwnerExit(pid, lock, () => false, never)
        await waitForLaunchdOwnerExit(pid, lock, () => true, Promise.resolve())
        expect(vi.getTimerCount()).toBe(0)
        expect(readFileSync(lock, 'utf8')).toBe(String(pid))
    })
    it('does not wait on itself or on an unreadable lock', async () => {
        await waitForLaunchdOwnerExit(process.pid, lock, () => true, never)
        rmSync(lock)
        await waitForLaunchdOwnerExit(pid, lock, () => true, never)
        expect(vi.getTimerCount()).toBe(0)
    })
})
