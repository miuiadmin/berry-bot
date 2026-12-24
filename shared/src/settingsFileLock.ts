/**
 * Cross-process exclusive lock for settings.json (and similar).
 * Shared by hub and CLI. Uses proper-lockfile (mkdir + mtime lease) so a
 * crash cannot leave an unreclaimable empty sidecar.
 */

import lockfile from 'proper-lockfile'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

const LOCK_RETRY_INTERVAL_MS = 100
const MAX_LOCK_ATTEMPTS = 50
const STALE_MS = 30_000
const UPDATE_MS = 10_000

let maxLockAttemptsForTests: number | undefined
let staleMsForTests: number | undefined

/** @internal test-only */
export function setSettingsLockMaxAttemptsForTests(value: number | undefined): void {
    maxLockAttemptsForTests = value
}

/** @internal test-only */
export function setSettingsLockStaleMsForTests(value: number | undefined): void {
    staleMsForTests = value
}

/** The directory that is the lock on a settings file while some process holds it. */
export function settingsLockPathFor(settingsFile: string): string {
    return `${settingsFile}.berry.lock`
}

/** The lock library never takes a threshold below this (it clamps `stale`), so a smaller one set for tests is not what it goes by. */
export const SETTINGS_LOCK_MIN_STALE_MS = 2_000

/**
 * How long a lock directory may go without being refreshed before it counts
 * as stale (its holder is gone) and may be taken over: the threshold in
 * force, as the lock library applies it — the hub's start needs it to wait
 * out a leftover lock.
 */
export function settingsLockStaleMs(): number {
    return Math.max(staleMsForTests ?? STALE_MS, SETTINGS_LOCK_MIN_STALE_MS)
}

export async function withSettingsFileLock<T>(
    settingsFile: string,
    work: () => Promise<T>
): Promise<T> {
    const retries = maxLockAttemptsForTests ?? MAX_LOCK_ATTEMPTS
    const stale = staleMsForTests ?? STALE_MS
    // Distinct from earlier file-shaped `*.lock` sidecars in this PR so a
    // leftover empty file cannot block mkdir-based acquisition.
    const lockfilePath = settingsLockPathFor(settingsFile)

    // proper-lockfile mkdirs the lockfile path NON-recursively, so a missing
    // parent surfaces as `ENOENT: ... mkdir '<dir>/settings.json.berry.lock'`,
    // which names the lock rather than the real cause. That is reachable in
    // production on first run into a fresh BERRY_HOME, and in any test that
    // points at a temp home it has not created yet.
    // mode 0o700 matches hub/cli settings writers so a group-writable umask
    // cannot leave a newly created parent group-writable before the lock.
    // Newly created parents only; recursive mkdir is a no-op on an existing
    // home and does not chmod — an older 0o755 BERRY_HOME keeps the mode the
    // operator gave it.
    mkdirSync(dirname(lockfilePath), { recursive: true, mode: 0o700 })

    const release = await lockfile.lock(settingsFile, {
        realpath: false,
        lockfilePath,
        stale,
        update: Math.min(UPDATE_MS, Math.floor(stale / 2)),
        retries: {
            retries,
            minTimeout: LOCK_RETRY_INTERVAL_MS,
            maxTimeout: LOCK_RETRY_INTERVAL_MS,
        },
    })

    try {
        return await work()
    } finally {
        await release()
    }
}
