import { RPC_METHODS } from './rpcMethods'

/**
 * Capabilities the current runner generation advertises to the hub.
 *
 * `piExistingSessionResume` gates the Pi native-history resume path in
 * hub/src/sync/syncEngine.ts: the runner must be able to hand back an
 * existing native Pi process. The runner declares it at registration
 * (HTTP POST /machines) and again on every socket connect, because the hub
 * merges registration-time runner state only for brand-new machines and the
 * socket heartbeat owns the persisted runner_state afterwards — without the
 * socket-side advertisement, a runner upgraded in place would never get its
 * new capabilities observed by the hub.
 */
import { getBuiltinAgentConfigDescriptors } from './agentConfigDescriptors'

export const RUNNER_CAPABILITIES = {
    codexSharedRuntime: true as const,
    piExistingSessionResume: true as const,
    agentConfigs: getBuiltinAgentConfigDescriptors()
}

export type RunnerCapabilities = typeof RUNNER_CAPABILITIES

/**
 * Machine-scoped capabilities runners advertise on connect.
 * Hub features that hard-depend on a machine RPC must list that capability
 * in {@link REQUIRED_MACHINE_CAPABILITIES} so skew surfaces as a banner
 * instead of a silent fail-closed product bug.
 */
export const MACHINE_CAPABILITIES = {
    ForkArchivedCodex: 'fork-archived-codex',
    DshHistoricalFork: RPC_METHODS.DshHistoricalFork,
    AgentAvailability: RPC_METHODS.AgentAvailability,
    /** Accept the Core-reserved session identity for a new process, without reopening a native context. */
    ReservedSpawn: 'reserved-spawn-v1',
    AgentQuotas: RPC_METHODS.AgentQuotas,
    CursorChatStoreStatus: RPC_METHODS.CursorChatStoreStatus,
    StopRunner: RPC_METHODS.StopRunner,
    UpgradeRunner: RPC_METHODS.UpgradeRunner,
    UsageQuery: RPC_METHODS.UsageQuery,
    /** Read-only file/Git/search RPCs available on the long-lived runner. */
    WorkspaceFileAccess: 'workspace-file-access',
    /** Normalized local-session import transcripts via ListLocalSessions. */
    LocalSessionImport: 'local-session-import',
    /** Apply hub-centralized non-secret agent model configuration on this runner. */
    AgentModelConfig: RPC_METHODS.ApplyAgentModelConfig,
    /** Read this machine's gateways and models, probe gateways from it, and start sessions from a launch plan (a runner of the previous build sends keys in its answers). */
    ModelCatalog: RPC_METHODS.CollectModelSetup,
    /** The agent process answers `verify-delivery`: it can say whether it holds, took, or never saw a prompt localId. */
    DeliveryVerify: 'delivery-verify-v1',
    /** The runner holds its machine's keys itself: it answers the keyless read, probes with its own keys, starts sessions from a keyless launch plan, and answers other machines' sessions through its relay socket. */
    ModelRelay: 'model-relay',
    /**
     * The runner tells each of its machine's own dsh routes whole (the read of shape 3), and starts a dsh
     * session with the catalog's routes written back beside them — so every model of the catalog is
     * offered on a machine whose own routes another tool wrote. A runner of an earlier build cannot
     * (a patch replaces that row whole), and the hub offers such a machine only what lies on its own routes.
     */
    ModelCatalogBesideOwnRoutes: 'model-catalog-beside-own-routes',
    /**
     * The processes this runner starts are of a code identity the operating
     * system already knows: a new one needs no permission that someone has to
     * give by hand. macOS asks once per code identity for the user's folders
     * (Documents, the Desktop, Downloads): a runner signed with a certificate
     * keeps one identity across builds, while one that carries the linker's
     * ad-hoc signature is a new identity with every build — its first process
     * in such a folder waits for someone to click Allow, with every other
     * process's access to that folder waiting behind it. The hub ends and
     * opens again a session's process on a machine that says it; on another,
     * only once a process of the installed build has come up in the same
     * folder of the user's. Said by the runner of what it found of itself, so
     * it is not among the ones every generation carries.
     */
    StableProcessIdentity: 'stable-process-identity',
} as const

export type MachineCapability =
    (typeof MACHINE_CAPABILITIES)[keyof typeof MACHINE_CAPABILITIES]

/** Capabilities this CLI generation registers on the machine socket. */
export const CURRENT_MACHINE_CAPABILITIES: readonly MachineCapability[] = [
    MACHINE_CAPABILITIES.ForkArchivedCodex,
    MACHINE_CAPABILITIES.AgentAvailability,
    MACHINE_CAPABILITIES.ReservedSpawn,
    MACHINE_CAPABILITIES.AgentQuotas,
    MACHINE_CAPABILITIES.CursorChatStoreStatus,
    MACHINE_CAPABILITIES.StopRunner,
    MACHINE_CAPABILITIES.UpgradeRunner,
    MACHINE_CAPABILITIES.UsageQuery,
    MACHINE_CAPABILITIES.WorkspaceFileAccess,
    MACHINE_CAPABILITIES.LocalSessionImport,
    MACHINE_CAPABILITIES.AgentModelConfig,
    MACHINE_CAPABILITIES.ModelCatalog,
    MACHINE_CAPABILITIES.DeliveryVerify,
    MACHINE_CAPABILITIES.ModelRelay,
    MACHINE_CAPABILITIES.ModelCatalogBesideOwnRoutes,
]

/**
 * Capabilities the hub requires on every connected runner for features it
 * hard-depends on. Missing entries → operator-visible skew banner (+ optional
 * stop-runner ensure when a newer binary is already on disk).
 */
export const REQUIRED_MACHINE_CAPABILITIES: readonly MachineCapability[] = [
    MACHINE_CAPABILITIES.AgentAvailability,
    MACHINE_CAPABILITIES.CursorChatStoreStatus,
]

export function missingRequiredCapabilities(
    advertised: readonly string[] | null | undefined,
): MachineCapability[] {
    const set = new Set(advertised ?? [])
    return REQUIRED_MACHINE_CAPABILITIES.filter((cap) => !set.has(cap))
}

/**
 * Whether this runner can take its own upgrade over the wire.
 *
 * A build older than the one that introduced `upgrade-runner` cannot: it answers no such RPC, so the only way forward is
 * a person on that host running one command. Split out of every call site that used to test the string itself
 * (`hub/src/sync/agentAutoUpgrade.ts`, the Web devices page, the skew banner, Android's `RunnerSkew.kt`) so all of them
 * agree, and so "cannot upgrade remotely" can be *reported* instead of silently skipped (`attendedUpgradeCommand`).
 */
export function canUpgradeRunnerOverWire(advertised: readonly string[] | null | undefined): boolean {
    return Array.isArray(advertised) && advertised.includes(MACHINE_CAPABILITIES.UpgradeRunner)
}

/** The command that upgrades a runner no OTA can reach; `--version` is added when a stable version is known. */
export const ATTENDED_UPGRADE_COMMAND = 'berry-bot runner upgrade'

export function attendedUpgradeCommand(version: string | null | undefined): string {
    const stable = typeof version === 'string' ? version.trim().replace(/^v/, '') : ''
    // A copyable command never carries a placeholder version: an operator who pastes `--version latest` gets a wrong
    // answer, and one who pastes a garbage tag gets a refusal instead of an upgrade.
    return /^\d+\.\d+\.\d+$/.test(stable) ? `${ATTENDED_UPGRADE_COMMAND} --version ${stable}` : ATTENDED_UPGRADE_COMMAND
}

export function isMachineCapabilitySkewed(
    advertised: readonly string[] | null | undefined,
): boolean {
    return missingRequiredCapabilities(advertised).length > 0
}

/** True when the running process started from a different CLI binary/mtime than what's installed now. */
export function cliBinaryUpdatedOnDisk(metadata: {
    startedCliMtimeMs?: number | null
    installedCliMtimeMs?: number | null
} | null | undefined): boolean {
    const started = metadata?.startedCliMtimeMs
    const installed = metadata?.installedCliMtimeMs
    return typeof started === 'number'
        && typeof installed === 'number'
        && Number.isFinite(started)
        && Number.isFinite(installed)
        && started !== installed
}
