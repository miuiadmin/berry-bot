package app.berry.data.api

import app.berry.data.HubSession
import app.berry.data.auth.HubCredentials
import app.berry.data.auth.InMemoryCredentialStore
import app.berry.data.fakeJwt
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer

class BerryApiDbPruneTest {

    private lateinit var server: MockWebServer
    private lateinit var session: HubSession
    private val jwt = fakeJwt(expSeconds = 4_000_000_000)

    @BeforeTest
    fun setUp() {
        server = MockWebServer()
        server.start()
        val hubUrl = server.url("/").toString().removeSuffix("/")
        val store = InMemoryCredentialStore()
        store.set(HubCredentials(hubUrl = hubUrl, accessToken = "token", jwt = jwt))
        session = HubSession(server.url("/"), store)
    }

    @AfterTest
    fun tearDown() {
        session.close()
        server.shutdown()
    }

    private fun ok(body: String, code: Int = 200) = MockResponse()
        .setResponseCode(code)
        .setHeader("Content-Type", "application/json")
        .setBody(body)

    @Test
    fun `queries db-prune status, dry-run, start, cancel and retention patch endpoints`() = runBlocking {
        val statusJson = """
            {
              "enabled": true, "running": false, "runId": null, "intervalMs": 3600000,
              "policy": {"activeKeepMessages": 2000, "archivedKeepMessages": 500, "eventsRetentionHours": 72, "incrementalVacuumPages": 200, "batchSize": 25, "yieldMs": 250, "protectPinned": true},
              "dbSizeBytes": 1024, "freelistPages": 2, "autoVacuum": 2, "lastRunAt": null, "lastError": null, "lastStats": null
            }
        """.trimIndent()
        server.enqueue(ok(statusJson))
        server.enqueue(ok("""{"dryRun":true,"policy":{"activeKeepMessages":2000,"archivedKeepMessages":500,"eventsRetentionHours":72,"incrementalVacuumPages":200,"batchSize":25,"yieldMs":250,"protectPinned":true},"dbSizeBytes":1024,"freelistPages":2,"totalPrunableMessages":5,"sessions":[]}"""))
        server.enqueue(ok("""{"started":true,"runId":"r1","status":$statusJson}""", code = 202))
        server.enqueue(ok("""{"cancelled":true}"""))
        server.enqueue(ok("{}"))

        val api = session.api
        assertTrue(api.dbPruneStatus().enabled)
        assertEquals(5, api.dbPruneDryRun().totalPrunableMessages)
        assertEquals("r1", api.dbPruneStart().runId)
        assertTrue(api.dbPruneCancel().cancelled)
        api.setSessionHistoryRetention("ses-1", "pinned")

        val r1 = server.takeRequest()
        assertEquals("GET", r1.method)
        assertEquals("/api/maintenance/db-prune", r1.path)

        val r2 = server.takeRequest()
        assertEquals("POST", r2.method)
        assertEquals("/api/maintenance/db-prune", r2.path)
        assertTrue(r2.body.readUtf8().contains(""""dryRun":true"""))

        val r3 = server.takeRequest()
        assertEquals("POST", r3.method)
        assertTrue(r3.body.readUtf8().contains(""""dryRun":false"""))

        val r4 = server.takeRequest()
        assertEquals("POST", r4.method)
        assertEquals("/api/maintenance/db-prune/cancel", r4.path)

        val r5 = server.takeRequest()
        assertEquals("PATCH", r5.method)
        assertEquals("/api/sessions/ses-1/retention", r5.path)
        assertTrue(r5.body.readUtf8().contains(""""historyRetention":"pinned""""))
    }
}
