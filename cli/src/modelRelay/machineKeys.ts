import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DSH_DEFAULT_PROTOCOL, DSH_PROTOCOLS, DshProtocolSchema, dshRouteAddress, normalizeGatewayUrl, type DshProtocol } from '@berry/protocol/modelCatalog'
import { readMachineSetup, type CollectModelSetupDeps, type MachineSetup } from '@/agentModelConfig/collect'
import { envWithoutSecrets, resolveDshHome, resolveDshLaunch } from '@/agentModelConfig/dshConfig'
import { managedDshOverlayPath } from '@/agentModelConfig/dshEnv'
import { configuration } from '@/configuration'
import { getClaudeSettingsPath } from '@/claude/utils/claudeSettings'

/**
 * The keys this machine holds, for its runner's own use.
 *
 * They are read where this machine's own tools keep them — Claude Code's in
 * its settings, dsh's in the runner's environment or dsh's credentials file —
 * by the same reading that tells the hub about this machine. They live in this
 * process's memory only: nothing writes them anywhere, nothing logs them, and
 * the only thing said about them to anyone else is whether there is one.
 *
 * A key is matched to a gateway by the agent it is for, the protocol that
 * agent speaks to the gateway, and the gateway's address — compared in the
 * same normalized form the hub merges gateways by (`normalizeGatewayUrl`), so
 * that a gateway the hub knows under one spelling is this machine's under
 * another.
 */

export type HeldAgent = 'claude' | 'dsh'

/** The catalog's way of writing a gateway's address, for whoever matches keys to gateways; it lives in the shared contract now. */
export { normalizeGatewayUrl } from '@berry/protocol/modelCatalog'

/** A key this machine holds for a gateway: for one agent, with the protocol that agent speaks to it. */
export interface HeldKey {
    agent: HeldAgent
    protocol: DshProtocol
    /** The gateway's address in the catalog's normalized form (see `normalizeGatewayUrl`). */
    baseUrl: string
    value: string
}

/** The keys this machine holds, from what was read of it. A gateway keeps the first key read for it. */
export function heldKeysOf(setup: MachineSetup): HeldKey[] {
    const held: HeldKey[] = []
    const take = (key: HeldKey): void => {
        if (!held.some((entry) => entry.agent === key.agent && entry.protocol === key.protocol && entry.baseUrl === key.baseUrl)) held.push(key)
    }
    const claude = setup.claude
    if (claude?.status === 'managed' && claude.baseUrl && claude.key) {
        take({ agent: 'claude', protocol: 'anthropic-messages', baseUrl: normalizeGatewayUrl(claude.baseUrl), value: claude.key })
    }
    const dsh = setup.dsh
    // dsh's fixed route speaks the machine's own route protocol to its gateway — the Anthropic one unless that row says
    // otherwise — and its key is kept under that protocol as well, so a call to it finds the key whichever of the two it
    // is asked with (the gateway's record is never changed by it: the address as written is the one kept).
    if (dsh && (dsh.status === 'managed' || dsh.status === 'routes') && dsh.baseUrl && dsh.key) {
        const ownApi = typeof dsh.ownLlmConfig?.api === 'string' && (DSH_PROTOCOLS as readonly string[]).includes(dsh.ownLlmConfig.api)
            ? dsh.ownLlmConfig.api as DshProtocol
            : null
        take({ agent: 'dsh', protocol: DSH_DEFAULT_PROTOCOL, baseUrl: normalizeGatewayUrl(dsh.baseUrl), value: dsh.key })
        if (ownApi !== null && ownApi !== DSH_DEFAULT_PROTOCOL) {
            take({ agent: 'dsh', protocol: ownApi, baseUrl: normalizeGatewayUrl(dsh.baseUrl), value: dsh.key })
        }
    }
    for (const route of dsh?.routes ?? []) {
        const protocol = DshProtocolSchema.safeParse(route.api)
        if (!protocol.success || !route.baseUrl || !route.key) continue
        take({ agent: 'dsh', protocol: protocol.data, baseUrl: normalizeGatewayUrl(route.baseUrl), value: route.key })
    }
    return held
}

/** The key this machine holds for a gateway, if it holds one. */
export function keyFor(held: readonly HeldKey[], agent: HeldAgent, protocol: DshProtocol, baseUrl: string): HeldKey | undefined {
    // An address as written, and — for a dsh route — as its protocol asks for it (see `dshRouteAddress`): the two are one gateway.
    const addressesOf = (address: string): string[] => {
        const asWritten = normalizeGatewayUrl(address)
        if (agent !== 'dsh') return [asWritten]
        const asAsked = normalizeGatewayUrl(dshRouteAddress(address, protocol))
        return asAsked === asWritten ? [asWritten] : [asWritten, asAsked]
    }
    const wanted = new Set(addressesOf(baseUrl))
    return held.find((entry) => entry.agent === agent && entry.protocol === protocol && addressesOf(entry.baseUrl).some((address) => wanted.has(address)))
}

/**
 * How the files that hold this machine's keys stand right now: size and
 * modification time of each. Reading the machine again is only needed when
 * this changes.
 */
export async function setupFilesStamp(deps: CollectModelSetupDeps = {}): Promise<string> {
    const env = deps.env ?? process.env
    const files: string[] = []
    try {
        files.push(deps.claudeSettingsPath ?? getClaudeSettingsPath(env))
    } catch { /* no Claude settings to look at */ }
    try {
        const dshHome = deps.dshHome ?? resolveDshHome(env)
        const profile = resolveDshLaunch(envWithoutSecrets(env)).profile
        files.push(
            join(dshHome, '.credentials.yaml'),
            join(dshHome, 'cordis.yml'),
            join(dshHome, 'cordis.patch.yml'),
            join(dshHome, 'profiles', profile, 'cordis.patch.yml'),
            managedDshOverlayPath(join(configuration.happyHomeDir, 'agent-model-config')),
        )
    } catch { /* no dsh setup to look at */ }
    const stamps = await Promise.all(files.map(async (file) => {
        try {
            const info = await stat(file)
            return `${info.size}:${Math.floor(info.mtimeMs)}`
        } catch {
            return 'absent'
        }
    }))
    return stamps.join('|')
}

/**
 * The machine's keys, read once and read again when the files that hold them
 * change. The first reading (and every one after a change) asks dsh how its
 * routes are composed, which takes a moment; in between, a gateway's key is
 * answered from memory.
 */
export class MachineKeyStore {
    private cache: { stamp: string; setup: MachineSetup } | null = null
    private reading: Promise<{ stamp: string; setup: MachineSetup }> | null = null

    constructor(
        private readonly deps: CollectModelSetupDeps = {},
        private readonly stampOf: (deps: CollectModelSetupDeps) => Promise<string> = setupFilesStamp
    ) {}

    /** What this machine uses and holds right now. */
    async setup(): Promise<MachineSetup> {
        return (await this.fresh()).setup
    }

    /** The keys this machine holds right now. */
    async held(): Promise<HeldKey[]> {
        return heldKeysOf((await this.fresh()).setup)
    }

    /** How the files that hold the keys stand right now; it changes when one of them does. */
    stamp(): Promise<string> {
        return this.stampOf(this.deps)
    }

    /** Forget what was read: the next question reads the machine again. */
    forget(): void {
        this.cache = null
    }

    private async fresh(): Promise<{ stamp: string; setup: MachineSetup }> {
        const stamp = await this.stampOf(this.deps)
        if (this.cache && this.cache.stamp === stamp) return this.cache
        // One reading at a time, whoever asks meanwhile.
        this.reading ??= (async () => {
            try {
                const setup = await readMachineSetup(this.deps, { listModels: false }).catch(async () => {
                    // One agent's setup could not be read (dsh is installed but does not say how it is set
                    // up): the other agent's key is still this machine's, and is not lost with it.
                    const parts: MachineSetup = {}
                    for (const agent of ['claude', 'dsh'] as const) {
                        try {
                            Object.assign(parts, await readMachineSetup(this.deps, { agents: [agent], listModels: false }))
                        } catch {
                            // That agent's keys are not held, until its setup can be read.
                        }
                    }
                    return parts
                })
                this.cache = { stamp, setup }
                return this.cache
            } finally {
                this.reading = null
            }
        })()
        return this.reading
    }
}
