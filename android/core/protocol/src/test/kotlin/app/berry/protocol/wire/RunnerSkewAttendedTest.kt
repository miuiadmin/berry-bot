package app.berry.protocol.wire

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The Android twin of `shared/src/runnerCapabilities.ts`: a device without `upgrade-runner` cannot be upgraded over the
 * wire, so it must be told which build to take and given the one command that does it — the same rule, the same words,
 * as Web.
 */
class RunnerSkewAttendedTest {

    @Test
    fun `capability decides whether an OTA can reach the device`() {
        assertTrue(RunnerSkew.canUpgradeRunnerOverWire(listOf("workspace-file-access", RunnerSkew.CAPABILITY_UPGRADE_RUNNER)))
        assertFalse(RunnerSkew.canUpgradeRunnerOverWire(listOf("workspace-file-access")))
        assertFalse(RunnerSkew.canUpgradeRunnerOverWire(emptyList()))
        assertFalse(RunnerSkew.canUpgradeRunnerOverWire(null))
    }

    @Test
    fun `the command names a stable release, and never a placeholder`() {
        assertEquals("berry-bot runner upgrade --version 0.2.8", RunnerSkew.attendedUpgradeCommand("0.2.8"))
        assertEquals("berry-bot runner upgrade --version 0.2.8", RunnerSkew.attendedUpgradeCommand("v0.2.8"))
        // A command carrying a version nobody can install is worse than one that does not name a version at all.
        assertEquals("berry-bot runner upgrade", RunnerSkew.attendedUpgradeCommand("latest"))
        assertEquals("berry-bot runner upgrade", RunnerSkew.attendedUpgradeCommand(null))
    }

    @Test
    fun `behind is a numeric comparison, and an unreadable pair is never a verdict`() {
        assertTrue(RunnerSkew.isDeviceBehind("0.2.9", "0.2.10"))
        assertFalse(RunnerSkew.isDeviceBehind("0.2.10", "0.2.9"))
        assertFalse(RunnerSkew.isDeviceBehind("0.2.8", "0.2.8"))
        assertFalse(RunnerSkew.isDeviceBehind(null, "0.2.8"))
        assertFalse(RunnerSkew.isDeviceBehind("0.2.8", "nonsense"))
    }
}
