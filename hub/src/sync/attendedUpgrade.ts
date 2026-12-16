import { APP_VERSION } from '@berry/protocol/buildInfo'
import type { AttendedUpgradeNotice } from '@berry/protocol/apiTypes'
import { attendedUpgradeCommand, canUpgradeRunnerOverWire } from '@berry/protocol/runnerCapabilities'
import { isNewerVersion } from './agentReleaseVersion'

/**
 * The devices this hub cannot upgrade over the wire, and the one command that fixes each.
 *
 * The fact is already in the hub's hands — `metadata.capabilities` says whether the Agent answers `upgrade-runner` — and
 * every reader used to treat it as a filter: the auto-upgrade loop skipped the device silently, `upgradeMachineRunner`
 * answered a 409 the UI never asks for, and the devices page hid the button. So an operator could not tell a
 * behind-and-stuck host from a current one, and the fix existed only as prose in an error message.
 *
 * This is a projection, not a record: it is recomputed from the live machine view on every read, so it can never claim a
 * device was upgraded when it merely answered, and it disappears the moment the device reports a build that can take an
 * OTA. It issues no RPC — being named here is not an attempt.
 */
export type AttendedUpgradeMachine = {
    id: string
    active?: boolean | null
    metadata?: {
        happyCliVersion?: string | null
        host?: string | null
        displayName?: string | null
        capabilities?: readonly string[] | null
    } | null
}

export function attendedUpgradeNotice(
    machine: AttendedUpgradeMachine,
    target: string = APP_VERSION,
): AttendedUpgradeNotice | null {
    // A device that can take the upgrade belongs to the loop, not here.
    if (canUpgradeRunnerOverWire(machine.metadata?.capabilities)) return null
    const from = machine.metadata?.happyCliVersion ?? null
    // A device that is current, or ahead of this hub, is not a device to visit: naming it would ask an operator to push
    // a host backwards, or to reinstall what it already runs. An unreadable version is kept — that is a fact to look at,
    // not a reason to stay silent.
    if (typeof from === 'string' && /^v?\d+\.\d+\.\d+$/.test(from.trim()) && !isNewerVersion(target, from)) return null
    return {
        machineId: machine.id,
        fromVersion: from,
        targetVersion: target,
        reason: 'no-upgrade-runner',
        command: attendedUpgradeCommand(target),
    }
}

export function attendedUpgradeNotices(
    machines: readonly AttendedUpgradeMachine[],
    target: string = APP_VERSION,
): AttendedUpgradeNotice[] {
    return machines
        .map((machine) => attendedUpgradeNotice(machine, target))
        .filter((notice): notice is AttendedUpgradeNotice => notice !== null)
}

/**
 * Say it once per device and release, not once per pass.
 *
 * The loop runs every five minutes; a device that cannot be upgraded remotely would otherwise fill the log with the same
 * line forever. `named` is cleared for a device the moment it stops needing the sentence (it caught up, took an OTA, or
 * left), so a device that falls behind again is named again.
 */
export class AttendedUpgradeReporter {
    private readonly named = new Set<string>()

    /** Returns the line to log, or null when this device and release have already been named. */
    take(notice: AttendedUpgradeNotice): string | null {
        const key = `${notice.machineId}@${notice.targetVersion}`
        if (this.named.has(key)) return null
        this.named.add(key)
        return `[AUTO-UPGRADE] ${notice.machineId} reports ${notice.fromVersion ?? 'an unknown build'}; `
            + `no upgrade-runner — needs one attended upgrade: ${notice.command}`
    }

    /** A device that no longer needs the sentence: forget it, so a later regression is named again. */
    forget(machineId: string): void {
        for (const key of [...this.named]) {
            if (key.startsWith(`${machineId}@`)) this.named.delete(key)
        }
    }
}
