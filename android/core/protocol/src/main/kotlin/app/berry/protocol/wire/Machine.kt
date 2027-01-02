package app.berry.protocol.wire

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * Machine (runner host) row (`MachineSchema`, `shared/src/schemas.ts`).
 * Runner internals that v1 does not branch on stay raw [JsonElement].
 */
@Serializable
data class Machine(
    val id: String,
    val namespace: String,
    val seq: Long,
    val createdAt: Long,
    val updatedAt: Long,
    val active: Boolean,
    val activeAt: Long,
    val metadata: MachineMetadata? = null,
    val metadataVersion: Long,
    val runnerState: RunnerState? = null,
    val runnerStateVersion: Long,
    val health: MachineHealth? = null,
    /** The build the connected runner is on (`MachineDto.runnerBuild`); null when unknown/offline. */
    val runnerBuild: MachineBuild? = null,
    /** In-flight turn-job leases on this machine (`MachineDto.lease`); null when none/unknown. */
    val lease: MachineLease? = null,
    /** A `drain` upgrade currently holds the machine's new prompts until [drainingUntil]. */
    val draining: Boolean = false,
    val drainingUntil: Long? = null,
)

/** `MachineMetadataSchema`. */
@Serializable
data class MachineMetadata(
    val host: String,
    val platform: String,
    val happyCliVersion: String,
    val displayName: String? = null,
    val homeDir: String? = null,
    val happyHomeDir: String? = null,
    val happyLibDir: String? = null,
    val workspaceRoots: List<String>? = null,
    /** Machine-scoped RPC capability ids this runner registers. */
    val capabilities: List<String>? = null,
    /**
     * The build this runner runs (commit short hash / build label), kept apart
     * from the display version (`MachineMetadataSchema.runnerBuild`).
     */
    val runnerBuild: String? = null,
    /** A/B runtime slot announced in `runner.hello` (`a` | `b`; P12). */
    val slot: String? = null,
    /** Monotonic generation of that slot (`P12`). */
    val generation: Long? = null,
    /** `active` | `candidate` | `draining` (`P12`). */
    val role: String? = null,
    @Serializable(with = LenientEpochMs::class)
    val startedCliMtimeMs: Long? = null,
    @Serializable(with = LenientEpochMs::class)
    val installedCliMtimeMs: Long? = null,
    val supervisedRestart: Boolean? = null,
)

/**
 * `RunnerStateSchema` — cheaply-typed scalars only; `capabilities` (agent
 * config descriptors) and `lastSpawnError` stay raw until a feature needs them.
 */
@Serializable
data class RunnerState(
    /** `'running' | 'shutting-down'` or any future string (zod union with string). */
    val status: String,
    val pid: Int? = null,
    val httpPort: Int? = null,
    val startedAt: Long? = null,
    /**
     * `RunnerStateSchema.upgrade`: the runner's own live record of the OTA
     * upgrade manager it is running — phase, target version, and the manager
     * process. Absent on an older runner (and on an older Core): null, never
     * a fabricated phase.
     */
    val upgrade: RunnerUpgradeState? = null,
    val capabilities: JsonElement? = null,
    val shutdownRequestedAt: Long? = null,
    val shutdownSource: String? = null,
    val lastSpawnError: JsonElement? = null,
)

/**
 * `MachineHealthSchema`. The `disk*` trio arrived with the hub's `df` read of
 * the runner user's home filesystem: every field is optional, and a runner (or
 * a stored record) from before them simply carries none — decoding is not
 * affected either way.
 */
@Serializable
data class MachineHealth(
    val collectedAt: Long,
    val cpuCount: Int? = null,
    val load1m: Double? = null,
    val cpuPercent: Double? = null,
    val memoryPercent: Double? = null,
    val uptimeSeconds: Double? = null,
    /** Size of the filesystem holding the runner user's home (where workspaces and uploads land). */
    val diskTotalBytes: Double? = null,
    val diskUsedBytes: Double? = null,
    /** Space available to unprivileged users (`df` "Avail"). */
    val diskAvailableBytes: Double? = null,
)

/**
 * `MachineDto.runnerBuild` — the build record the hub resolved for the
 * connected runner (`GET /api/v1/machines`, camelCase).
 */
@Serializable
data class MachineBuild(
    val id: String,
    val platform: String,
    val version: String,
    val sha256: String,
)

/**
 * `MachineDto.lease` — the in-flight turn-job leases held on a machine
 * (`turn_jobs` ledger). Absent when the machine holds none; never fabricated.
 */
@Serializable
data class MachineLease(
    val inFlight: Int,
    val leaseExpiresAt: Long? = null,
)

/**
 * `SlotStatus` twin of Web's `MachineCardViewModel.slot`: the A/B slot,
 * generation and role the machine's metadata carries (P12). Every piece is
 * optional — an older runner or legacy single-binary host reports none.
 */
data class MachineSlotStatus(
    val slot: String? = null,
    val generation: Long? = null,
    val role: String? = null,
) {
    val hasValue: Boolean get() = slot != null || generation != null || role != null

    companion object {
        fun of(machine: Machine): MachineSlotStatus {
            val metadata = machine.metadata ?: return MachineSlotStatus()
            return MachineSlotStatus(
                slot = metadata.slot?.takeIf { it.isNotBlank() },
                generation = metadata.generation,
                role = metadata.role?.takeIf { it.isNotBlank() },
            )
        }
    }
}

/**
 * `MACHINE_DISPLAY_NAME_MAX_LENGTH` (`shared/src/apiTypes.ts`) — enforced by
 * the hub schema; clients pre-truncate the rename field to it.
 */
const val MACHINE_DISPLAY_NAME_MAX_LENGTH: Int = 64

/**
 * Flat patch variant of the `machine-updated` SSE payload
 * (`MachinePatchSchema` — strict in zod).
 */
@Serializable
data class MachinePatch(
    val active: Boolean? = null,
    val activeAt: Long? = null,
    val updatedAt: Long? = null,
)

object MachinePatches {
    private val KNOWN_KEYS = setOf("active", "activeAt", "updatedAt")

    /**
     * Strict + non-empty parse mirroring the web's `getMachinePatch`
     * (`MachinePatchSchema.safeParse` + key-count check): any unknown key or
     * mistyped value → `null` (caller falls back to refetching machines), and
     * an empty `{}` is also `null`. Strictness is what separates a patch from
     * a full [Machine] payload.
     */
    fun parse(element: JsonElement?): MachinePatch? {
        val obj = element as? JsonObject ?: return null
        if (obj.isEmpty() || obj.keys.any { it !in KNOWN_KEYS }) return null
        val active = obj["active"]?.let { it.boolOrNull ?: return null }
        val activeAt = obj["activeAt"]?.let { it.longOrNull ?: return null }
        val updatedAt = obj["updatedAt"]?.let { it.longOrNull ?: return null }
        return MachinePatch(active = active, activeAt = activeAt, updatedAt = updatedAt)
    }
}
