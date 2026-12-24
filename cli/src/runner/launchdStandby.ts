import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

/** The environment is inherited by detached children. Only trust launchd's live
 * top-level pid, not an environment flag, child pid or plist on disk. */
export const KEEPALIVE_LABELS = ['com.berry.bot.runner', 'com.hapi.runner'] as const

export function isKeepAliveOwner(printout: string, pid: number): boolean {
    return /^\tstate = running$/m.test(printout)
        && /^\tpid = (\d+)$/m.exec(printout)?.[1] === String(pid)
        && /^\tproperties = .*\bkeepalive\b/m.test(printout)
}

export function isLaunchdKeepAliveProcess(): boolean {
    if (process.platform !== 'darwin' || process.ppid !== 1 || !process.getuid) return false
    const label = process.env.XPC_SERVICE_NAME
    // The new label plus the pre-rename one: a machine mid-migration (old plist, old platform, or a runner started
    // before the rename) is still recognised as launchd's KeepAlive owner instead of spawning a duplicate.
    const labels = new Set<string>(KEEPALIVE_LABELS)
    if (label && /^[\w.-]{1,200}$/.test(label) && /berry|hapi/i.test(label)) labels.add(label)
    for (const name of labels) {
        const info = spawnSync('/bin/launchctl', ['print', `gui/${process.getuid()}/${name}`], {
            timeout: 1500, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
        })
        if (info.status === 0 && isKeepAliveOwner(info.stdout, process.pid)) return true
    }
    return false
}

/** A detached replacement already holds the service lock. Returning immediately
 * would make KeepAlive launch another copy every 10 s. This process owns nothing:
 * no registration, heartbeat, session management or lock takeover. Once the exact
 * owner exits or changes, return to launchd to re-evaluate the installed binary. */
export async function waitForLaunchdOwnerExit(
    ownerPid: number, lock: string, alive: (pid: number) => boolean, stop: Promise<unknown>, intervalMs = 5000,
): Promise<void> {
    if (!Number.isSafeInteger(ownerPid) || ownerPid <= 1 || ownerPid === process.pid || !lock) return
    await new Promise<void>(resolve => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const finish = () => { clearTimeout(timer); resolve() }
        const check = () => {
            try {
                if (!alive(ownerPid) || readFileSync(lock, 'utf8').trim() !== String(ownerPid)) return finish()
            } catch { return finish() }
            timer = setTimeout(check, intervalMs)
        }
        void stop.then(finish, finish)
        check()
    })
}
