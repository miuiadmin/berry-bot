package app.berry.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class DbPruneWireTest {

    @Test
    fun `decodes DbPruneStatus, dry-run report, start and cancel wire payloads`() {
        val statusJson = """
            {
              "enabled": true,
              "running": false,
              "runId": null,
              "intervalMs": 3600000,
              "policy": {
                "activeKeepMessages": 2000,
                "archivedKeepMessages": 500,
                "eventsRetentionHours": 72,
                "incrementalVacuumPages": 200,
                "batchSize": 25,
                "yieldMs": 250,
                "protectPinned": true
              },
              "dbSizeBytes": 201400320,
              "freelistPages": 2362,
              "autoVacuum": 2,
              "lastRunAt": 1797500000000,
              "lastError": null,
              "lastStats": {
                "prunedSessions": 2,
                "prunedMessages": 140,
                "prunedSearchEntries": 140,
                "prunedOrphanLookupRows": 0,
                "prunedOrphanShortRows": 0,
                "prunedOrphanFtsRows": 0,
                "prunedEvents": 12,
                "batchesExecuted": 6,
                "yieldsExecuted": 5,
                "incrementalVacuumRan": true,
                "aborted": false,
                "durationMs": 480
              }
            }
        """.trimIndent()
        val status = BerryJson.decodeFromString(DbPruneStatus.serializer(), statusJson)
        assertTrue(status.enabled)
        assertEquals(2000, status.policy.activeKeepMessages)
        assertEquals(2, status.autoVacuum)
        assertEquals(140, status.lastStats?.prunedMessages)

        val dryRunJson = """
            {
              "dryRun": true,
              "policy": {
                "activeKeepMessages": 2000,
                "archivedKeepMessages": 500,
                "eventsRetentionHours": 72,
                "incrementalVacuumPages": 200,
                "batchSize": 25,
                "yieldMs": 250,
                "protectPinned": true
              },
              "dbSizeBytes": 201400320,
              "freelistPages": 2362,
              "totalPrunableMessages": 55,
              "sessions": [
                {
                  "sessionId": "s1",
                  "title": "Test",
                  "flavor": "dsh",
                  "active": true,
                  "archived": false,
                  "pinnedHistory": false,
                  "totalMessages": 2055,
                  "prunableMessages": 2055,
                  "pruneCount": 55,
                  "cutBeforeSeq": 56
                }
              ]
            }
        """.trimIndent()
        val dryRun = BerryJson.decodeFromString(DbPruneDryRunResponse.serializer(), dryRunJson)
        assertEquals(55, dryRun.totalPrunableMessages)
        assertEquals(56L, dryRun.sessions.single().cutBeforeSeq)

        val start = BerryJson.decodeFromString(
            DbPruneStartResponse.serializer(),
            """{"started":true,"runId":"run-1","status":$statusJson}""",
        )
        assertEquals("run-1", start.runId)

        val cancel = BerryJson.decodeFromString(DbPruneCancelResponse.serializer(), """{"cancelled":true}""")
        assertTrue(cancel.cancelled)
    }

    @Test
    fun `decodes Session prunedBeforeSeq and SessionMetadata historyRetention`() {
        val sessionJson = """
            {
              "id": "s1",
              "namespace": "default",
              "seq": 200,
              "prunedBeforeSeq": 4313,
              "createdAt": 1700000000000,
              "updatedAt": 1700000001000,
              "active": true,
              "metadataVersion": 3,
              "agentStateVersion": 1,
              "thinking": false,
              "thinkingAt": 0,
              "metadata": {
                "path": "/tmp/work",
                "host": "mac",
                "historyRetention": "pinned"
              }
            }
        """.trimIndent()
        val session = BerryJson.decodeFromString(Session.serializer(), sessionJson)
        assertEquals(4313L, session.prunedBeforeSeq)
        assertEquals("pinned", session.metadata?.historyRetention)
    }
}
