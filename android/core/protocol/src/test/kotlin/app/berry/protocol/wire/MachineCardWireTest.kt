package app.berry.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** W0-11 / P12 machine-card fields: health, build, slot/role and lease, absent as null. */
class MachineCardWireTest {
    @Test
    fun machineDecodesHealthBuildSlotRoleAndLease() {
        val json = """
            {
              "id": "m1",
              "namespace": "default",
              "seq": 0,
              "createdAt": 10,
              "updatedAt": 20,
              "active": true,
              "activeAt": 30,
              "metadata": {
                "host": "box",
                "platform": "darwin",
                "happyCliVersion": "0.2.87",
                "runnerBuild": "abc12345",
                "slot": "b",
                "generation": 2,
                "role": "active"
              },
              "metadataVersion": 20,
              "runnerState": {"status": "running", "pid": 42, "startedAt": 20},
              "runnerStateVersion": 20,
              "health": {"collectedAt": 42, "cpuCount": 8, "cpuPercent": 18.5, "diskUsedBytes": 10, "diskTotalBytes": 100},
              "runnerBuild": {"id": "b1", "platform": "darwin-arm64", "version": "0.2.87", "sha256": "abc12345deadbeef"},
              "lease": {"inFlight": 2, "leaseExpiresAt": 181},
              "draining": true,
              "drainingUntil": 999
            }
        """.trimIndent()
        val machine = BerryJson.decodeFromString(Machine.serializer(), json)
        assertEquals(42L, machine.health?.collectedAt)
        assertEquals(18.5, machine.health?.cpuPercent)
        assertEquals(100.0, machine.health?.diskTotalBytes)
        assertEquals("b1", machine.runnerBuild?.id)
        assertEquals("abc12345deadbeef", machine.runnerBuild?.sha256)
        assertEquals(2, machine.lease?.inFlight)
        assertEquals(181L, machine.lease?.leaseExpiresAt)
        assertTrue(machine.draining)
        assertEquals(999L, machine.drainingUntil)
        assertEquals("abc12345", machine.metadata?.runnerBuild)

        val slot = MachineSlotStatus.of(machine)
        assertEquals("b", slot.slot)
        assertEquals(2L, slot.generation)
        assertEquals("active", slot.role)
        assertTrue(slot.hasValue)
    }

    @Test
    fun absentBuildLeaseAndSlotStayNullNeverZero() {
        val json = """
            {
              "id": "m2", "namespace": "default", "seq": 0, "createdAt": 1, "updatedAt": 1,
              "active": true, "activeAt": 1,
              "metadata": {"host": "old", "platform": "linux", "happyCliVersion": "0.2.80"},
              "metadataVersion": 1, "runnerStateVersion": 1
            }
        """.trimIndent()
        val machine = BerryJson.decodeFromString(Machine.serializer(), json)
        assertNull(machine.health)
        assertNull(machine.runnerBuild)
        assertNull(machine.lease)
        assertNull(machine.metadata?.runnerBuild)
        assertEquals(false, machine.draining)
        assertNull(machine.drainingUntil)
        assertEquals(false, MachineSlotStatus.of(machine).hasValue)
    }

    @Test
    fun legacyDirectoryRefusalCarriesPermissionDeniedCode() {
        val json = """
            {"success":false,"error":"/Users/me/.ssh is in a protected credential/sensitive location","code":"permission_denied"}
        """.trimIndent()
        val response = BerryJson.decodeFromString(MachineListDirectoryResponse.serializer(), json)
        assertEquals(false, response.success)
        assertEquals("permission_denied", response.code)
        assertNotNull(response.error)
    }
}
