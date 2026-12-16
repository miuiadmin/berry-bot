package app.berry.protocol.wire

/**
 * Runner-capability skew detection — the Android twin of
 * `shared/src/runnerCapabilities.ts`.
 *
 * The hub hard-depends on a fixed set of machine-scoped RPC capabilities
 * ([REQUIRED_MACHINE_CAPABILITIES]); a runner that does not advertise them
 * (older CLI generation) must surface as an operator-visible banner instead
 * of a silent fail-closed product bug. The manual-restart escape hatch only
 * helps once a newer CLI binary is already on disk ([cliBinaryUpdatedOnDisk])
 * and the runner is supervised (its supervisor relaunches it after the stop).
 */
object RunnerSkew {

    /** `RPC_METHODS.AgentAvailability` (`shared/src/rpcMethods.ts`). */
    const val CAPABILITY_AGENT_AVAILABILITY = "agent-availability"

    /** The Core negotiates this per creation; it can also recognize verified legacy builds. */
    const val CAPABILITY_RESERVED_SPAWN = "reserved-spawn-v1"

    /** `RPC_METHODS.CursorChatStoreStatus`. */
    const val CAPABILITY_CURSOR_CHAT_STORE_STATUS = "cursor-chat-store-status"

    /**
     * `MACHINE_CAPABILITIES.DshHistoricalFork` (`shared/src/runnerCapabilities.ts`):
     * the runner can verify and cut a DSH native history fork. Optional —
     * older runners simply keep the client-side entry hidden.
     */
    const val CAPABILITY_DSH_HISTORICAL_FORK = "dsh-historical-fork-v1"

    /** `MACHINE_CAPABILITIES.UpgradeRunner` (`shared/src/runnerCapabilities.ts`). */
    const val CAPABILITY_UPGRADE_RUNNER = "upgrade-runner"

    /** `MACHINE_CAPABILITIES.DeliveryVerify`: the agent can answer whether it holds a prompt (`delivery-verify-v1`). */
    const val CAPABILITY_DELIVERY_VERIFY = "delivery-verify-v1"

    /**
     * Capabilities required on every connected runner. Kept as a `val` list
     * (not a set) so missing-capability reporting stays deterministic.
     */
    val REQUIRED_MACHINE_CAPABILITIES: List<String> =
        listOf(CAPABILITY_AGENT_AVAILABILITY, CAPABILITY_CURSOR_CHAT_STORE_STATUS)

    /**
     * The required capabilities absent from [advertised]. Null/empty
     * advertised lists (older runners never sent any) count as fully skewed.
     */
    fun missingRequiredCapabilities(advertised: List<String>?): List<String> {
        val set = advertised?.toSet() ?: emptySet()
        return REQUIRED_MACHINE_CAPABILITIES.filter { it !in set }
    }

    /** True when [advertised] lacks any required capability. */
    fun isMachineCapabilitySkewed(advertised: List<String>?): Boolean =
        missingRequiredCapabilities(advertised).isNotEmpty()

    /**
     * Whether this Agent can take its own upgrade over the wire
     * (`canUpgradeRunnerOverWire` in `shared/src/runnerCapabilities.ts`). A build older than the one that introduced
     * the RPC cannot: the only way forward is one command on that host, which [attendedUpgradeCommand] spells out.
     */
    fun canUpgradeRunnerOverWire(advertised: List<String>?): Boolean =
        advertised?.contains(CAPABILITY_UPGRADE_RUNNER) == true

    /**
     * The command that upgrades a runner no OTA can reach (`attendedUpgradeCommand`). A copyable command never carries a
     * placeholder version: an operator who pastes the wrong one gets a refusal instead of an upgrade.
     */
    fun attendedUpgradeCommand(version: String?): String {
        val stable = version?.trim()?.removePrefix("v").orEmpty()
        val bare = "berry-bot runner upgrade"
        return if (Regex("^\\d+\\.\\d+\\.\\d+$").matches(stable)) "$bare --version $stable" else bare
    }

    /** True when [runnerVersion] is older than [hubVersion]; an unreadable pair is never a verdict. */
    fun isDeviceBehind(runnerVersion: String?, hubVersion: String?): Boolean {
        val runner = parseStable(runnerVersion) ?: return false
        val hub = parseStable(hubVersion) ?: return false
        for (index in 0 until 3) {
            if (runner[index] != hub[index]) return hub[index] > runner[index]
        }
        return false
    }

    private fun parseStable(version: String?): List<Int>? {
        val match = Regex("^v?(\\d+)\\.(\\d+)\\.(\\d+)$").find(version?.trim() ?: return null) ?: return null
        return match.groupValues.drop(1).mapNotNull { it.toIntOrNull() }.takeIf { it.size == 3 }
    }

    /**
     * True when the running process started from a different CLI binary than
     * what is installed now (mtime drift). Both stamps must be present —
     * the reference's `Number.isFinite` guards are vacuous for `Long`.
     */
    fun cliBinaryUpdatedOnDisk(metadata: MachineMetadata?): Boolean {
        val started = metadata?.startedCliMtimeMs ?: return false
        val installed = metadata?.installedCliMtimeMs ?: return false
        return started != installed
    }
}
