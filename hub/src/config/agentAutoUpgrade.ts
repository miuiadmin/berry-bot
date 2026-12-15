import {
    getSettingsFile,
    readSettingsOrThrowCached,
    type Settings
} from './settings'

/**
 * Hub-wide switch for unattended Agent (runner) upgrades.
 *
 * On by default: a device that reports an older build than this hub's has no way of knowing it is behind — the
 * release it should take lives on the hub's side of the wire — so waiting for a person on that host is what leaves a
 * fleet half-upgraded, and half-upgraded is where the protocol mismatches come from. Off keeps every upgrade a
 * person's decision (see `agentAutoUpgrade` in `Settings`).
 */
export function isAgentAutoUpgradeEnabled(settings: Settings): boolean {
    return settings.agentAutoUpgrade !== false
}

export async function readAgentAutoUpgradeEnabled(dataDir: string): Promise<boolean> {
    const settings = await readSettingsOrThrowCached(getSettingsFile(dataDir))
    return isAgentAutoUpgradeEnabled(settings)
}
