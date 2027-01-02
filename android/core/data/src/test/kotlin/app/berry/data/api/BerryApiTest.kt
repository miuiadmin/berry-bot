package app.berry.data.api

import app.berry.data.HubSession
import app.berry.data.clock.HubClock
import app.berry.data.auth.HubCredentials
import app.berry.data.auth.InMemoryCredentialStore
import app.berry.data.fakeJwt
import app.berry.protocol.wire.ApprovePermissionRequest
import app.berry.protocol.wire.AttachedJobPrimaryState
import app.berry.protocol.wire.ChangeCheckQuery
import app.berry.protocol.wire.ChangeCheckStatus
import app.berry.protocol.wire.GithubPrAwarenessFeature
import app.berry.protocol.wire.PreviewBatchItem
import app.berry.protocol.wire.PreviewBatchQuery
import app.berry.protocol.wire.UpdateFeaturesRequest
import app.berry.protocol.wire.UpdateHubSettingsRequest
import app.berry.protocol.wire.UpgradeModes
import app.berry.protocol.wire.UpgradeRunnerRequest
import app.berry.protocol.wire.SendMessageRequest
import app.berry.protocol.wire.SpawnSessionRequest
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer

/** Request/response shapes of [BerryApi] against MockWebServer. */
class BerryApiTest {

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

    private fun ok(body: String) = MockResponse()
        .setHeader("Content-Type", "application/json")
        .setBody(body)

    private fun lastRequestBody() = Json.parseToJsonElement(server.takeRequest().body.readUtf8()).jsonObject

    @Test fun cursorRetryUpdateSendsOnlyTheFlagAndReturnsTheHubState() {
        server.enqueue(ok("""{"settings":{},"updatedAt":1,"restricted":false}"""))
        val confirmed = runBlocking { session.api.setCursorAutoRetry(true) }
        assertEquals(true, confirmed.autoBridgeTransientModelErrors)
        val put = server.takeRequest()
        assertEquals("PUT", put.method)
        assertEquals("/api/v1/hub/settings", put.path)
        assertEquals("""{"autoBridgeTransientModelErrors":true}""", put.body.readUtf8())
    }

    @Test fun quotaAutoRefreshReadsAndWritesTheHubSetting() {
        val hubSettings = """{"settings":{},"updatedAt":1,"restricted":false}"""
        server.enqueue(ok(hubSettings))
        server.enqueue(ok(hubSettings))

        assertEquals(true, runBlocking { session.api.getHubSettings().agentQuotaAutoRefresh })
        val get = server.takeRequest()
        assertEquals("GET", get.method)
        assertEquals("/api/v1/hub/settings", get.path)

        val patch = UpdateHubSettingsRequest(agentQuotaAutoRefresh = false)
        assertEquals(false, runBlocking { session.api.updateHubSettings(patch).agentQuotaAutoRefresh })
        val put = server.takeRequest()
        assertEquals("PUT", put.method)
        assertEquals("/api/v1/hub/settings", put.path)
        assertEquals("""{"agentQuotaAutoRefresh":false}""", put.body.readUtf8())
    }

    @Test fun githubPrAwarenessReadsV1FeaturesProjectedToLegacyShape() {
        server.enqueue(ok("""{"features":[{"name":"githubPrAwareness","enabled":true}]}"""))
        val features = runBlocking { session.api.patchFeatures(UpdateFeaturesRequest(true)) }
        assertEquals(GithubPrAwarenessFeature(enabled = true, source = "default"), features.githubPrAwareness)
        val req = server.takeRequest()
        assertEquals("GET", req.method)
        assertEquals("/api/v1/features", req.path)
    }

    @Test fun modelCatalogMapsBrokenSentenceAndUsesV1Routes() {
        server.enqueue(ok("""{"disabled":false,"broken":"migration failed: x","unreadable":false,"catalog":null,"machines":[]}"""))
        server.enqueue(ok("""{"disabled":false,"catalog":null,"machines":[]}"""))
        val status = runBlocking { session.api.getModelCatalog() }
        assertEquals("migration-failed", status.broken)
        val get = server.takeRequest()
        assertEquals("GET", get.method)
        assertEquals("/api/v1/model-catalog", get.path)
        runBlocking { session.api.probeModelCatalogMachine("mach_1") }
        val probe = server.takeRequest()
        assertEquals("POST", probe.method)
        assertEquals("/api/v1/model-catalog/machines/mach_1/probe", probe.path)
    }

    @Test
    fun `production clients reject cleartext hub urls`() {
        assertFailsWith<IllegalArgumentException> {
            BerryApi("http://hub.example", OkHttpClient())
        }
        assertFailsWith<IllegalArgumentException> {
            HubSession("http://hub.example", InMemoryCredentialStore())
        }
    }

    // ------------------------------------------------------------ ApiError --

    @Test
    fun `409 session_inactive maps to ApiError with code`() {
        server.enqueue(
            MockResponse().setResponseCode(409)
                .setBody("""{"error":"Session is inactive","code":"session_inactive"}""")
        )

        val error = assertFailsWith<ApiError> { runBlocking { session.api.abortSession("s1") } }
        assertEquals(409, error.status)
        assertEquals("session_inactive", error.code)
        assertEquals("""{"error":"Session is inactive","code":"session_inactive"}""", error.body)
    }

    @Test
    fun `503 rpc_target_missing maps to ApiError with code`() {
        server.enqueue(
            MockResponse().setResponseCode(503)
                .setBody("""{"error":"RPC handler unregistered","code":"rpc_target_missing"}""")
        )

        val error = assertFailsWith<ApiError> { runBlocking { session.api.getSlashCommands("s1") } }
        assertEquals(503, error.status)
        assertEquals("rpc_target_missing", error.code)
    }

    @Test
    fun `code falls back to the error string when absent`() {
        server.enqueue(MockResponse().setResponseCode(404).setBody("""{"error":"Session not found"}"""))

        val error = assertFailsWith<ApiError> { runBlocking { session.api.getSession("gone") } }
        assertEquals(404, error.status)
        assertEquals("Session not found", error.code)
    }

    @Test
    fun `non-json error bodies keep a null code`() {
        server.enqueue(MockResponse().setResponseCode(500).setBody("boom"))

        val error = assertFailsWith<ApiError> { runBlocking { session.api.getMachines() } }
        assertEquals(500, error.status)
        assertNull(error.code)
        assertEquals("boom", error.body)
    }

    @Test
    fun `the attached-job delete conflict is recognized in every shape the hub writes it`() {
        // The route guard's 409: code + job + sentence.
        val coded = ApiError.from(
            409,
            """{"code":"attached_job_running","job":{"key":"import","label":"Import"},"error":"Cannot delete a session while an attached job is running. Complete or clear it first."}""",
        )
        assertTrue(isAttachedJobDeleteConflict(coded))

        // SyncEngine's mapped 409: a bare sentence, no code.
        val bare = ApiError.from(409, """{"error":"Cannot delete a session while an attached job is running."}""")
        assertTrue(isAttachedJobDeleteConflict(bare))

        // A hand-built error whose code never derived from the body: the body's sentence still says it.
        val handBuilt = ApiError(409, body = """{"error":"Cannot delete a session while an attached job is running"}""")
        assertTrue(isAttachedJobDeleteConflict(handBuilt))

        // Code alone (with or without a job label) counts too — wherever it
        // lives: the field, or the body of an error built by hand.
        assertTrue(isAttachedJobDeleteConflict(ApiError(409, code = "attached_job_running")))
        assertTrue(isAttachedJobDeleteConflict(ApiError(409, body = """{"code":"attached_job_running"}""")))

        // The other 409 (still active), the job-clearing 404/409s, other statuses, and
        // anything that never became the hub's to answer: not this conflict.
        assertFalse(isAttachedJobDeleteConflict(ApiError.from(409, """{"code":"session_active","error":"Cannot delete active session. Archive it first."}""")))
        assertFalse(isAttachedJobDeleteConflict(ApiError.from(409, """{"error":"Job run mismatch: expectedRunId does not match the current run (key was reused)."}""")))
        assertFalse(isAttachedJobDeleteConflict(ApiError.from(500, """{"error":"attached job blew up"}""")))
        assertFalse(isAttachedJobDeleteConflict(java.io.IOException("reset")))
        assertFalse(isAttachedJobDeleteConflict(IllegalStateException("attached job")))

        // The job route's own name for the same refusal (`DELETE /sessions/:id/jobs/:key`): a live
        // meter, not a run-generation mismatch — one answer whichever code the hub sends.
        val jobRouteLive = ApiError.from(409, """{"code":"attached_job_live","job":{"key":"import","label":"Import"},"error":"attached job is still running"}""")
        assertTrue(isAttachedJobDeleteConflict(jobRouteLive))
        assertTrue(isLiveAttachedJobRefusal(jobRouteLive))
        assertTrue(isLiveAttachedJobRefusal(ApiError(409, code = "attached_job_running")))
        assertFalse(isLiveAttachedJobRefusal(ApiError.from(409, """{"error":"Job run mismatch: expectedRunId does not match the current run (key was reused)."}""")))
        assertFalse(isLiveAttachedJobRefusal(ApiError.from(500, """{"code":"attached_job_live"}""")))
    }

    @Test
    fun `a 409 names the job that blocked the delete`() {
        val named = attachedJobDeleteConflict(
            ApiError.from(
                409,
                """{"code":"attached_job_running","job":{"key":"import","label":"Nightly import","status":"running","runId":"run-7","heartbeatAt":2000,"startedAt":1000,"updatedAt":2000},"error":"Cannot delete a session while an attached job is running. Complete or clear it first."}""",
            ),
        )
        assertEquals("import", named?.job?.key)
        assertEquals("Nightly import", named?.job?.label)
        assertEquals("run-7", named?.job?.runId)
        assertEquals(2000L, named?.job?.heartbeatAt)

        // A `canClearStale` an older hub still sends is not modelled: no delete route of this
        // hub can say `true` for the row it refuses over, which is live by the read that
        // produced it (2026-12-11 audit, B). The job is read the same either way.
        val oldHub = attachedJobDeleteConflict(ApiError.from(409, """{"code":"attached_job_running","canClearStale":true,"job":{"key":"import","label":"Import","status":"running","heartbeatAt":2000,"startedAt":1000,"updatedAt":2000}}"""))
        assertEquals("import", oldHub?.job?.key)

        // No job, a half-shaped job, the other 409, another status, or a request that never got there: nothing to act on.
        assertNull(attachedJobDeleteConflict(ApiError.from(409, """{"code":"attached_job_running","error":"Cannot delete a session while an attached job is running."}""")))
        assertNull(attachedJobDeleteConflict(ApiError.from(409, """{"code":"attached_job_running","job":{"key":"import","label":"Import"}}""")), "a job without its heartbeat is no job")
        assertNull(attachedJobDeleteConflict(ApiError.from(409, """{"code":"session_active","error":"Cannot delete active session. Archive it first."}""")))
        assertNull(attachedJobDeleteConflict(ApiError.from(500, """{"code":"attached_job_running","job":{"key":"import","label":"Import","status":"running","heartbeatAt":1,"startedAt":1,"updatedAt":1}}""")))
        assertNull(attachedJobDeleteConflict(java.io.IOException("reset")))
    }

    @Test
    fun `the clear-stale 409 is known by its code`() {
        assertTrue(isJobChanged(ApiError.from(409, """{"error":"Job changed; check its current status.","code":"job_changed"}""")))
        assertFalse(isJobChanged(ApiError.from(409, """{"error":"Cannot delete a session while an attached job is running.","code":"attached_job_running"}""")))
        assertFalse(isJobChanged(ApiError(409, body = "not json")))
        assertFalse(isJobChanged(java.io.IOException("reset")))
    }

    @Test
    fun `clear-stale posts the job's exact observation under the jobs route`() = runBlocking {
        server.enqueue(ok("""{"ok":true}"""))
        session.api.clearStaleSessionJob(
            "s1",
            app.berry.protocol.wire.AttachedJob(key = "batch.001", label = "Batch", runId = "run-7", heartbeatAt = 2_000, startedAt = 1_000, updatedAt = 2_000),
        )
        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/sessions/s1/jobs/batch.001/clear-stale", request.path)
        assertEquals("""{"runId":"run-7","startedAt":1000,"heartbeatAt":2000}""", request.body.readUtf8())

        // A job without a run generation sends none (hub: `runId` optional, the observation `.strict()`).
        server.enqueue(ok("""{"ok":true}"""))
        session.api.clearStaleSessionJob("s1", app.berry.protocol.wire.AttachedJob(key = "batch.001", label = "Batch", heartbeatAt = 2_000, startedAt = 1_000, updatedAt = 2_000))
        assertEquals("""{"startedAt":1000,"heartbeatAt":2000}""", server.takeRequest().body.readUtf8())

        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"error":"Job changed; check its current status.","code":"job_changed"}"""))
        val error = assertFailsWith<ApiError> {
            session.api.clearStaleSessionJob("s1", app.berry.protocol.wire.AttachedJob(key = "batch.001", label = "Batch", heartbeatAt = 2_000, startedAt = 1_000, updatedAt = 2_000))
        }
        assertEquals(409, error.status)
        assertEquals("job_changed", error.code)
    }

    @Test
    fun `rename sends the padlock with the name, and an explicit null clears the name`() = runBlocking {
        server.enqueue(ok("""{"ok":true}"""))
        session.api.renameSession("s1", "New name")
        val plain = server.takeRequest()
        assertEquals("PATCH", plain.method)
        assertEquals("/api/sessions/s1", plain.path)
        assertEquals("""{"name":"New name"}""", plain.body.readUtf8(), "no padlock, no lock field")

        server.enqueue(ok("""{"ok":true}"""))
        session.api.renameSession("s1", "Pinned name", titleLocked = true)
        assertEquals("""{"name":"Pinned name","titleLocked":true}""", server.takeRequest().body.readUtf8())

        // Web `onRename(null, false)`: the `null` must reach the hub (the hub clears the name and unlocks).
        server.enqueue(ok("""{"ok":true}"""))
        session.api.renameSession("s1", null, titleLocked = false)
        assertEquals("""{"name":null,"titleLocked":false}""", server.takeRequest().body.readUtf8())
    }

    @Test
    fun `the padlock alone patches titleLocked only`() = runBlocking {
        server.enqueue(ok("""{"ok":true}"""))
        session.api.setSessionTitleLock("s1", true)
        val request = server.takeRequest()
        assertEquals("PATCH", request.method)
        assertEquals("/api/sessions/s1", request.path)
        assertEquals("""{"titleLocked":true}""", request.body.readUtf8())
    }

    @Test
    fun `the summary save carries the padlock when the dialog sent it`() = runBlocking {
        server.enqueue(ok("""{"ok":true}"""))
        session.api.updateSessionSummary("s1", "Generated")
        assertEquals("""{"text":"Generated"}""", server.takeRequest().body.readUtf8())

        server.enqueue(ok("""{"ok":true}"""))
        session.api.updateSessionSummary("s1", "Generated", titleLocked = true)
        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/summary", request.path)
        assertEquals("""{"text":"Generated","titleLocked":true}""", request.body.readUtf8())
    }

    @Test
    fun `list session jobs hits the jobs route and decodes the whole list with the primary`() = runBlocking {
        val import = """{"key":"import","label":"Import","status":"running","heartbeatAt":10,"startedAt":9,"updatedAt":11}"""
        val export = """{"key":"export","label":"Export","status":"succeeded","heartbeatAt":20,"startedAt":19,"updatedAt":21}"""
        server.enqueue(ok("""{"jobs":[$import,$export],"primary":$import}"""))

        val response = session.api.listSessionJobs("s1")

        assertEquals(listOf("import", "export"), response.jobs.map { it.key })
        assertEquals("Import", response.primary?.label)
        assertEquals(false, response.jobs.first { it.key == "export" }.isRunning)
        val request = server.takeRequest()
        assertEquals("GET", request.method)
        assertEquals("/api/sessions/s1/jobs", request.path)
    }

    @Test
    fun `the jobs answer feeds the hub clock, so a phone 20 minutes fast still ages rows on hub time`() = runBlocking {
        val hubNow = 1_700_000_000_000L
        // The phone's wall clock runs 20 minutes AHEAD of the hub's: every age read off it is
        // wrong, and a heartbeat 5 minutes old would look 25 minutes old (2026-12-11 audit, C).
        val wall = hubNow + 20 * 60_000L
        val clock = HubClock(wallMs = { wall }, monotonicMs = { 0L })
        val api = BerryApi(baseUrl = server.url("/"), client = OkHttpClient(), hubClock = clock)
        val job = """{"key":"import","label":"Import","status":"running","heartbeatAt":${hubNow - 5 * 60_000L},"startedAt":${hubNow - 60 * 60_000L},"updatedAt":${hubNow - 5 * 60_000L}}"""
        server.enqueue(ok("""{"jobs":[$job],"primary":$job,"primaryState":"live","serverTime":$hubNow}"""))

        val response = api.listSessionJobs("s1")

        assertEquals(AttachedJobPrimaryState.LIVE, response.primaryVerdict)
        assertEquals(hubNow, response.serverTime)
        assertTrue(clock.hasSample, "the answer's serverTime is a clock sample, as GET /sessions' is")
        assertEquals(hubNow, clock.now(), "the hub's own epoch — not the phone's 20 minutes later")
        assertEquals("/api/sessions/s1/jobs", server.takeRequest().path)
    }

    @Test
    fun `a jobs answer without serverTime leaves the clock on its fallback`() = runBlocking {
        val hubNow = 1_700_000_000_000L
        val wall = hubNow + 20 * 60_000L
        val clock = HubClock(wallMs = { wall }, monotonicMs = { 0L })
        val api = BerryApi(baseUrl = server.url("/"), client = OkHttpClient(), hubClock = clock)
        // An earlier hub names no clock at all: nothing is observed, nothing is invented.
        server.enqueue(ok("""{"jobs":[],"primary":null}"""))

        val response = api.listSessionJobs("s1")

        assertNull(response.serverTime)
        assertEquals(AttachedJobPrimaryState.NONE, response.primaryVerdict)
        assertFalse(clock.hasSample)
        assertEquals(wall, clock.now(), "no sample: the monotonic wall fallback, announced as such")
    }

    @Test
    fun `delete session job sends DELETE and a vanished job answers 404`() = runBlocking {
        server.enqueue(ok("""{"ok":true}"""))
        session.api.deleteSessionJob("s1", "batch.001")
        val request = server.takeRequest()
        assertEquals("DELETE", request.method)
        assertEquals("/api/sessions/s1/jobs/batch.001", request.path)

        server.enqueue(MockResponse().setResponseCode(404).setBody("""{"error":"Job not found"}"""))
        val error = assertFailsWith<ApiError> { session.api.deleteSessionJob("s1", "batch.001") }
        assertEquals(404, error.status)
    }

    // ------------------------------------------------------ request shapes --

    @Test fun `Codex implementation uses a dedicated endpoint and exact plan id`() = runBlocking {
        server.enqueue(ok("""{"ok":true}"""))
        session.api.implementCodexPlan("session/1", "plan:thread:turn:item")
        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/sessions/session%2F1/codex/plan/implement", request.path)
        assertEquals("Bearer $jwt", request.getHeader("Authorization"))
        assertEquals("""{"planId":"plan:thread:turn:item"}""", request.body.readUtf8())
    }

    @Test fun `uncertain plan implementation reports its error without automatic resubmission`() = runBlocking {
        for ((status, code) in listOf(409 to "stale_plan", 409 to "unavailable", 500 to "failed", 503 to "indeterminate")) {
            server.enqueue(MockResponse().setResponseCode(status).setBody("""{"ok":false,"code":"$code","error":"Not confirmed"}"""))
            val error = assertFailsWith<ApiError> { session.api.implementCodexPlan("session", "proposal") }
            assertEquals(status, error.status)
            assertEquals(code, error.code)
        }
        assertEquals(4, server.requestCount)
    }

    @Test
    fun `messages page sends compound cursor and epoch as query params`() {
        server.enqueue(
            ok("""{"messages":[],"page":{"direction":"before","limit":200,"epoch":3,"reset":false,"hasMore":false}}""")
        )

        val response = runBlocking {
            session.api.getMessages("s1", limit = 200, beforeSeq = 120, beforeAt = 1_755_000_000_000, epoch = 3)
        }

        val request = server.takeRequest()
        val url = requireNotNull(request.requestUrl)
        assertEquals("/api/sessions/s1/messages", url.encodedPath)
        assertEquals("1755000000000", url.queryParameter("beforeAt"))
        assertEquals("120", url.queryParameter("beforeSeq"))
        assertEquals("3", url.queryParameter("epoch"))
        assertEquals("200", url.queryParameter("limit"))
        assertNull(url.queryParameter("afterSeq"))
        assertNull(url.queryParameter("untilSeq"))
        assertEquals(3L, response.page.epoch)
        assertEquals(false, response.page.reset)
    }

    @Test
    fun `path params are percent-encoded`() {
        server.enqueue(
            ok("""{"session":{"id":"a/b","namespace":"default","seq":1,"createdAt":1,"updatedAt":1,"active":true,"metadataVersion":0,"agentStateVersion":0,"thinking":false,"thinkingAt":0}}""")
        )

        runBlocking { session.api.getSession("a/b") }
        assertEquals("/api/sessions/a%2Fb", server.takeRequest().path)
    }

    @Test
    fun `send message body carries deliveryMode steer and omits absent fields`() {
        server.enqueue(ok("""{"ok":true}"""))

        runBlocking {
            session.api.sendMessage(
                "s1",
                SendMessageRequest(text = "fix it", localId = "local-1", deliveryMode = "steer"),
            )
        }

        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/messages", request.path)
        assertEquals("POST", request.method)
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals(
            buildJsonObject {
                put("text", "fix it")
                put("localId", "local-1")
                put("deliveryMode", "steer")
            },
            body,
            "null fields (attachments/scheduledAt) must be omitted, not sent as null",
        )
    }

    @Test
    fun `send message body carries scheduledAt as epoch millis`() {
        server.enqueue(ok("""{"ok":true}"""))

        runBlocking {
            session.api.sendMessage(
                "s1",
                SendMessageRequest(
                    text = "later",
                    localId = "local-2",
                    deliveryMode = "queue",
                    scheduledAt = 1_761_400_200_000L,
                ),
            )
        }

        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/messages", request.path)
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals(
            buildJsonObject {
                put("text", "later")
                put("localId", "local-2")
                put("deliveryMode", "queue")
                put("scheduledAt", 1_761_400_200_000L)
            },
            body,
            "a scheduled send rides the wire as an epoch-millis number",
        )
    }

    @Test
    fun `fork conversation omits messageLocalId for the current head`() {
        server.enqueue(ok("""{"sessionId":"s2"}"""))

        val response = runBlocking { session.api.forkConversation("s1", messageLocalId = null) }

        assertEquals("s2", response.sessionId)
        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/fork", request.path)
        assertEquals("POST", request.method)
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertNull(body["messageLocalId"], "null messageLocalId must be omitted (web sends {})")
    }

    @Test
    fun `fork conversation at a boundary carries the messageLocalId`() {
        server.enqueue(ok("""{"sessionId":"s3"}"""))

        runBlocking { session.api.forkConversation("s1", messageLocalId = "lm-1") }

        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/fork", request.path)
        assertEquals("POST", request.method)
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals("lm-1", body.getValue("messageLocalId").jsonPrimitive.content)
    }

    @Test
    fun `rewind conversation posts the boundary messageLocalId`() {
        server.enqueue(ok("""{"success":true}"""))

        val response = runBlocking { session.api.rewindConversation("s1", messageLocalId = "lm-1") }

        assertTrue(response.success)
        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/rewind", request.path)
        assertEquals("POST", request.method)
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals("lm-1", body.getValue("messageLocalId").jsonPrimitive.content)
    }

    @Test
    fun `rewind fork-safe ambiguity surfaces the machine code`() {
        server.enqueue(
            MockResponse().setResponseCode(409)
                .setBody("""{"error":"Native boundary is ambiguous","code":"ambiguous_native_boundary_fork_safe"}""")
        )

        val error = assertFailsWith<ApiError> { runBlocking { session.api.rewindConversation("s1", "lm-1") } }
        assertEquals(409, error.status)
        assertEquals("ambiguous_native_boundary_fork_safe", error.code)
    }

    @Test
    fun `upload posts json base64 (not multipart) and yields the hub path`() {
        server.enqueue(ok("""{"success":true,"path":"/tmp/uploads/shot.jpg"}"""))

        val response = runBlocking {
            session.api.uploadFile("s1", "shot.jpg", "QUJDRA==", "image/jpeg")
        }

        assertTrue(response.success)
        assertEquals("/tmp/uploads/shot.jpg", response.path)
        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/upload", request.path)
        assertEquals("POST", request.method)
        assertTrue(request.getHeader("Content-Type")!!.startsWith("application/json"))
        assertEquals(
            buildJsonObject {
                put("filename", "shot.jpg")
                put("content", "QUJDRA==")
                put("mimeType", "image/jpeg")
            },
            Json.parseToJsonElement(request.body.readUtf8()).jsonObject,
        )
    }

    @Test
    fun `delete upload posts the path`() {
        server.enqueue(ok("""{"success":true}"""))

        val response = runBlocking { session.api.deleteUpload("s1", "/tmp/uploads/shot.jpg") }

        assertTrue(response.success)
        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/upload/delete", request.path)
        assertEquals(
            buildJsonObject { put("path", "/tmp/uploads/shot.jpg") },
            Json.parseToJsonElement(request.body.readUtf8()).jsonObject,
        )
    }

    @Test
    fun `approve body supports nested answers`() {
        server.enqueue(ok("""{"ok":true}"""))

        val answers = buildJsonObject {
            put("q1", buildJsonObject { putJsonArray("answers") { add("yes") } })
        }
        runBlocking {
            session.api.approvePermission(
                "s1",
                "req-9",
                ApprovePermissionRequest(decision = "approved", answers = answers),
            )
        }

        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/permissions/req-9/approve", request.path)
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals("approved", body.getValue("decision").jsonPrimitive.content)
        val nested = body.getValue("answers").jsonObject.getValue("q1").jsonObject
        assertEquals("yes", nested.getValue("answers").jsonArray.single().jsonPrimitive.content)
        assertNull(body["mode"])
        assertNull(body["allowTools"])
    }

    @Test
    fun `deny without a decision sends an empty object`() {
        server.enqueue(ok("""{"ok":true}"""))

        runBlocking { session.api.denyPermission("s1", "req-9") }

        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/permissions/req-9/deny", request.path)
        assertEquals("{}", request.body.readUtf8())
    }

    @Test
    fun `clearing the model sends an explicit json null`() {
        server.enqueue(ok("""{"ok":true}"""))

        runBlocking { session.api.setModel("s1", model = null) }

        assertEquals(JsonNull, lastRequestBody().getValue("model"))
    }

    @Test
    fun `provider model variant sends the object form`() {
        server.enqueue(ok("""{"ok":true}"""))

        runBlocking { session.api.setModel("s1", provider = "anthropic", modelId = "claude-4") }

        val model = lastRequestBody().getValue("model").jsonObject
        assertEquals("anthropic", model.getValue("provider").jsonPrimitive.content)
        assertEquals("claude-4", model.getValue("modelId").jsonPrimitive.content)
    }

    @Test
    fun `spawn posts to the machine and decodes type-discriminated errors`() {
        server.enqueue(ok("""{"type":"error","message":"No such directory"}"""))

        val response = runBlocking {
            session.api.spawnSession("m1", SpawnSessionRequest(directory = "/work", agent = "claude", yolo = false))
        }

        val request = server.takeRequest()
        assertEquals("/api/machines/m1/spawn", request.path)
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals("/work", body.getValue("directory").jsonPrimitive.content)
        assertEquals("claude", body.getValue("agent").jsonPrimitive.content)
        assertEquals("error", response.type)
        assertEquals("No such directory", response.message)
    }

    @Test
    fun `ambiguous spawn uses the original key and only GET follows`() {
        val id = java.util.UUID.randomUUID().toString()
        server.enqueue(ok("{}").setResponseCode(503).setHeader("Retry-After", "0"))
        server.enqueue(ok("""{"type":"success","sessionId":"created"}"""))
        runBlocking {
            kotlin.test.assertFailsWith<ApiError> {
                session.api.spawnSession("m1", SpawnSessionRequest(directory = "/work", requestId = id))
            }
            assertEquals("created", session.api.lookupSpawn("m1", id).sessionId)
        }
        assertEquals(2, server.requestCount)
        val post = server.takeRequest()
        assertEquals(id, Json.parseToJsonElement(post.body.readUtf8()).jsonObject.getValue("requestId").jsonPrimitive.content)
        val get = server.takeRequest()
        assertEquals("GET", get.method)
        assertEquals("/api/machines/m1/spawn/$id", get.path)
    }

    @Test
    fun `restart machine runner posts an empty json body and decodes the message`() {
        server.enqueue(ok("""{"message":"stop signal sent to supervised runner"}"""))

        val response = runBlocking { session.api.restartMachineRunner("m9") }

        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/machines/m9/restart-runner", request.path)
        assertEquals("{}", request.body.readUtf8())
        assertEquals("stop signal sent to supervised runner", response.message)
    }

    @Test
    fun `machine recovery report is a read-only GET that decodes the hub's items`() {
        server.enqueue(
            ok(
                """{"items":[""" +
                    """{"sessionId":"sess-1","status":"uncertain","reason":"restart_outcome_unknown","attempts":2,"nextCheckAt":1737000000000,"updatedAt":1736999000000},""" +
                    """{"sessionId":"sess-2","status":"recovered","reason":"probe ok"}]}""",
            ),
        )

        val response = runBlocking { session.api.getMachineRecovery("m9") }

        val request = server.takeRequest()
        assertEquals("GET", request.method)
        assertEquals("/api/machines/m9/recovery", request.path)
        assertEquals(0, request.bodySize)
        assertEquals(2, response.items.size)
        assertEquals("uncertain", response.items[0].status)
        assertEquals(2, response.items[0].attempts)
        assertEquals("recovered", response.items[1].status)
    }

    @Test
    fun `an older core's 404 on recovery stays an error never an empty report`() {
        server.enqueue(ok("404 Not Found").setResponseCode(404))

        runBlocking {
            val error = kotlin.test.assertFailsWith<ApiError> { session.api.getMachineRecovery("m9") }
            assertEquals(404, error.status)
        }
        val request = server.takeRequest()
        assertEquals("GET", request.method)
        assertEquals("/api/machines/m9/recovery", request.path)
    }

    @Test
    fun `upgrade runner answer keeps the phase the hub sent`() {
        server.enqueue(
            ok(
                """{"status":"upgraded","currentVersion":"0.1.7","targetVersion":"0.1.8",
                    "message":"Runner 0.1.8 owns the service lock; session verification pending",
                    "handoffTriggered":true,"phase":"pending"}""",
            ),
        )

        val response = runBlocking { session.api.upgradeMachineRunner("m9") }

        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/machines/m9/upgrade-runner", request.path)
        assertEquals("pending", response.phase)
        assertEquals("upgraded", response.status)
    }

    @Test
    fun `a forced upgrade-runner request posts its mode and nothing else`() {
        server.enqueue(
            ok("""{"status":"upgraded","currentVersion":"0.1.7","targetVersion":"0.1.8","message":"ok"}"""),
        )

        runBlocking {
            session.api.upgradeMachineRunner(
                "m9",
                UpgradeRunnerRequest(mode = UpgradeModes.FORCED),
            )
        }

        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/machines/m9/upgrade-runner", request.path)
        assertEquals("""{"mode":"forced"}""", request.body.readUtf8())
    }

    // ----------------------------------------------------------- hub upgrade --

    @Test
    fun `hub upgrade check posts check true and decodes the answer`() {
        server.enqueue(
            ok(
                """{"currentVersion":"0.2.10","targetVersion":"0.2.11",
                    "message":"A newer release 0.2.11 is available"}""",
            ),
        )

        val check = runBlocking { session.api.hubUpgradeCheck() }

        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/maintenance/hub-upgrade", request.path)
        assertEquals("""{"check":true}""", request.body.readUtf8())
        assertEquals("0.2.10", check.currentVersion)
        assertEquals("0.2.11", check.targetVersion)
    }

    @Test
    fun `hub upgrade check carries a named version`() {
        server.enqueue(
            ok("""{"currentVersion":"0.2.10","targetVersion":"0.2.11","message":"m"}"""),
        )

        runBlocking { session.api.hubUpgradeCheck(version = "0.2.11") }

        assertEquals("""{"version":"0.2.11","check":true}""", server.takeRequest().body.readUtf8())
    }

    @Test
    fun `starting a hub upgrade posts the mode and decodes the 202 status`() {
        server.enqueue(
            ok(
                """{"phase":"waiting_idle","mode":"idle","currentVersion":"0.2.10",
                    "targetVersion":"0.2.11","startedAt":1737000000000,"updatedAt":1737000000000,
                    "message":"Waiting for a quiet window (2 open turn(s))"}""",
            ).setResponseCode(202),
        )

        val status = runBlocking { session.api.startHubUpgrade(UpgradeModes.IDLE) }

        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/maintenance/hub-upgrade", request.path)
        assertEquals("""{"mode":"idle"}""", request.body.readUtf8())
        assertTrue(status.live)
        assertTrue(status.waitingIdle)
        assertEquals("0.2.11", status.targetVersion)
    }

    @Test
    fun `a refused hub upgrade start surfaces as the hub's coded ApiError`() {
        server.enqueue(
            MockResponse().setResponseCode(409)
                .setHeader("Content-Type", "application/json")
                .setBody("""{"error":"An upgrade is already waiting_idle","code":"already_running"}""")
        )

        val error = assertFailsWith<ApiError> {
            runBlocking { session.api.startHubUpgrade(UpgradeModes.FORCED) }
        }
        assertEquals(409, error.status)
        assertEquals("already_running", error.code)
        assertEquals("""{"mode":"forced"}""", server.takeRequest().body.readUtf8())
    }

    @Test
    fun `hub upgrade status reads the live phase the core published`() {
        server.enqueue(
            ok(
                """{"phase":"switching","mode":"forced","currentVersion":"0.2.10",
                    "targetVersion":"0.2.11","startedAt":1,"updatedAt":2,
                    "message":"The executor is switching the Core"}""",
            ),
        )

        val status = runBlocking { session.api.hubUpgradeStatus() }

        val request = server.takeRequest()
        assertEquals("GET", request.method)
        assertEquals("/api/maintenance/hub-upgrade", request.path)
        assertEquals(0, request.bodySize)
        assertEquals("switching", status.phase)
        assertTrue(status.live)
        assertEquals("forced", status.modeVerdict)
    }

    @Test
    fun `a non-owner's hub upgrade reads stay the hub's 403`() {
        server.enqueue(
            MockResponse().setResponseCode(403)
                .setHeader("Content-Type", "application/json")
                .setBody("""{"error":"Restarting every session is only available to the hub owner","code":"namespace_forbidden"}""")
        )

        val error = assertFailsWith<ApiError> { runBlocking { session.api.hubUpgradeStatus() } }
        assertEquals(403, error.status)
        assertEquals("namespace_forbidden", error.code)
    }

    @Test
    fun `cancel hub upgrade posts empty and decodes the taken-back answer`() {
        server.enqueue(ok("""{"cancelled":true}"""))

        val answer = runBlocking { session.api.cancelHubUpgrade() }

        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/maintenance/hub-upgrade/cancel", request.path)
        assertTrue(answer.cancelled)
    }

    @Test
    fun `cancel hub upgrade with nothing waiting is the hub's 409 not_waiting`() {
        server.enqueue(
            MockResponse().setResponseCode(409)
                .setHeader("Content-Type", "application/json")
                .setBody("""{"error":"No waiting upgrade to cancel","code":"not_waiting"}""")
        )

        val error = assertFailsWith<ApiError> { runBlocking { session.api.cancelHubUpgrade() } }
        assertEquals(409, error.status)
        assertEquals("not_waiting", error.code)
    }

    @Test
    fun `realtime transcription token posts provider and language and decodes the token`() {
        for (provider in listOf("deepgram", "elevenlabs", "openai")) {
            val token = "$provider-live-123"
            server.enqueue(ok("""{"token":"$token"}"""))

            val response = runBlocking { session.api.fetchRealtimeTranscriptionToken(provider, "zh-CN") }

            val request = server.takeRequest()
            assertEquals("POST", request.method)
            assertEquals("/api/voice/transcription/realtime-token", request.path)
            val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
            assertEquals(provider, body.getValue("provider").jsonPrimitive.content)
            assertEquals("zh-CN", body.getValue("language").jsonPrimitive.content)
            assertEquals(token, response.token)
        }
    }

    @Test
    fun `realtime transcription token omits a null language`() {
        server.enqueue(ok("""{"token":"t"}"""))

        runBlocking { session.api.fetchRealtimeTranscriptionToken("elevenlabs") }

        val body = lastRequestBody()
        assertEquals("elevenlabs", body.getValue("provider").jsonPrimitive.content)
        assertNull(body["language"])
    }

    @Test
    fun `machine codex models decode and rpc_target_missing surfaces as coded ApiError`() {
        server.enqueue(
            ok(
                """{"success":true,"models":[{"id":"gpt-5.2-codex","displayName":"GPT-5.2 Codex","isDefault":true,"supportedReasoningEfforts":["low","high"],"serviceTiers":["standard","fast"]}]}"""
            )
        )

        val response = runBlocking { session.api.getMachineCodexModels("m1") }
        assertEquals("/api/machines/m1/codex-models", server.takeRequest().path)
        assertTrue(response.success)
        val model = response.models!!.single()
        assertEquals("gpt-5.2-codex", model.id)
        assertTrue(model.isDefault)
        assertContentEquals(listOf("standard", "fast"), model.serviceTiers)

        // Runner without the machine RPC: 503 + code (the create form hides the picker).
        server.enqueue(
            MockResponse()
                .setResponseCode(503)
                .setHeader("Content-Type", "application/json")
                .setBody("""{"success":false,"error":"no rpc","code":"rpc_target_missing"}""")
        )
        val error = assertFailsWith<ApiError> {
            runBlocking { session.api.getMachineCodexModels("m1") }
        }
        assertEquals(503, error.status)
        assertEquals("rpc_target_missing", error.code)
    }

    @Test
    fun `machine grok models pass cwd and keep auto support nullable`() {
        server.enqueue(
            ok(
                """{"success":true,"availableModels":[{"modelId":"grok-4","name":"Grok 4"}],"currentModelId":"grok-4","autoPermissionModeSupported":false}"""
            )
        )

        val response = runBlocking { session.api.getMachineGrokModelsForCwd("m1", "/home/dev/proj") }
        val request = server.takeRequest()
        assertEquals("GET", request.method)
        assertEquals("/api/machines/m1/grok-models", request.path!!.substringBefore('?'))
        assertEquals("/home/dev/proj", request.requestUrl!!.queryParameter("cwd"))
        assertTrue(response.success)
        assertEquals(false, response.autoPermissionModeSupported)
        assertEquals("grok-4", response.availableModels!!.single().modelId)
        assertEquals("Grok 4", response.availableModels!!.single().name)
        assertEquals("grok-4", response.currentModelId)

        // Field omitted (runner never reported it): null — must never read as false.
        server.enqueue(ok("""{"success":true,"availableModels":[]}"""))
        val omitted = runBlocking { session.api.getMachineGrokModelsForCwd("m1", "/cwd") }
        assertNull(omitted.autoPermissionModeSupported)
    }

    fun `session config catalog endpoints hit their per-flavor paths and decode`() {
        server.enqueue(
            ok("""{"success":true,"options":[{"value":"low","name":"Low"},{"value":"high"}],"currentValue":"high","currentModelId":"m1","targetModelId":"m1"}""")
        )
        val opencode = runBlocking { session.api.getSessionOpencodeReasoningEffortOptions("s1") }
        assertEquals("/api/sessions/s1/opencode-reasoning-effort-options", server.takeRequest().path)
        assertTrue(opencode.success)
        assertEquals("low", opencode.options!!.first().value)
        assertEquals("Low", opencode.options!!.first().name)
        assertEquals("high", opencode.currentValue)

        server.enqueue(ok("""{"success":true,"options":[{"value":"high","name":"Think hard"}],"currentValue":null}"""))
        val grok = runBlocking { session.api.getSessionGrokReasoningEffortOptions("s1") }
        assertEquals("/api/sessions/s1/grok-reasoning-effort-options", server.takeRequest().path)
        assertEquals("Think hard", grok.options!!.single().name)
        assertNull(grok.currentValue)

        server.enqueue(ok("""{"success":true,"availableModels":[{"provider":"pi","modelId":"0.5-pro","reasoning":true}]}"""))
        val pi = runBlocking { session.api.getSessionPiModels("s1") }
        assertEquals("/api/sessions/s1/pi-models", server.takeRequest().path)
        assertEquals("0.5-pro", pi.availableModels!!.single().modelId)
        assertTrue(pi.availableModels!!.single().reasoning == true)

        server.enqueue(
            ok(
                """{"success":true,"availableModels":[{"modelId":"composer-2.5[fast=true]"}],"cliModelSkus":[{"modelId":"composer-2.5-high","name":"High"}],"currentModelId":"composer-2.5[fast=true]","parameterized":true}"""
            )
        )
        val sessionCursor = runBlocking { session.api.getSessionCursorModels("s1") }
        assertEquals("/api/sessions/s1/cursor-models", server.takeRequest().path)
        assertEquals("composer-2.5[fast=true]", sessionCursor.currentModelId)
        assertEquals("composer-2.5[fast=true]", sessionCursor.availableModels!!.single().modelId)
        assertEquals("High", sessionCursor.cliModelSkus!!.single().name)
        assertTrue(sessionCursor.parameterized == true)

        server.enqueue(ok("""{"success":true,"availableModels":[],"cliModelSkus":[]}"""))
        runBlocking { session.api.getMachineCursorModels("m1") }
        assertEquals("/api/machines/m1/cursor-models", server.takeRequest().path)
    }

    @Test
    fun `service tier posts the string value and an explicit json null clears it`() {
        server.enqueue(ok("""{"ok":true}"""))
        runBlocking { session.api.setServiceTier("s1", "fast") }
        var request = server.takeRequest()
        assertEquals("/api/sessions/s1/service-tier", request.path)
        assertEquals(
            "fast",
            Json.parseToJsonElement(request.body.readUtf8()).jsonObject.getValue("serviceTier").jsonPrimitive.content,
        )

        server.enqueue(ok("""{"ok":true}"""))
        runBlocking { session.api.setServiceTier("s1", null) }
        request = server.takeRequest()
        assertEquals(
            JsonNull,
            Json.parseToJsonElement(request.body.readUtf8()).jsonObject.getValue("serviceTier"),
        )
    }

    @Test
    fun `unregister device is a DELETE with a json body`() {
        server.enqueue(ok("""{"ok":true}"""))

        runBlocking { session.api.unregisterDevice("fcm-token") }

        val request = server.takeRequest()
        assertEquals("DELETE", request.method)
        assertEquals("/api/devices/register", request.path)
        assertEquals("fcm-token", Json.parseToJsonElement(request.body.readUtf8()).jsonObject.getValue("token").jsonPrimitive.content)
    }

    @Test
    fun `register device sends the persisted encryption key along with the install id`() {
        server.enqueue(ok("""{"ok":true}"""))
        val key = java.util.Base64.getEncoder().encodeToString(ByteArray(32))
        runBlocking { session.api.registerDevice(token = "FCM:MixedCase", deviceId = "install", pushKey = key) }
        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/devices/register", request.path)
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals("FCM:MixedCase", body.getValue("token").jsonPrimitive.content)
        assertEquals("phone", body.getValue("platform").jsonPrimitive.content)
        assertEquals("install", body.getValue("deviceId").jsonPrimitive.content)
        assertEquals(key, body.getValue("pushKey").jsonPrimitive.content)
    }

    // --------------------------------------------------- health & binaries --

    @Test
    fun `usage summary sends range and timeZone and decodes with auth`() {
        server.enqueue(
            ok(
                """
                {"range":{"from":null,"to":1755600000000},
                 "totals":{"inputTokens":10,"outputTokens":2,"cacheReadTokens":4,"cacheCreationTokens":1,
                           "totalTokens":12,"uncachedTokens":6,"requests":3,"sessions":2},
                 "daily":[],"byAgent":[],"byModel":[],"updatedAt":1755600000000}
                """.trimIndent()
            )
        )

        val summary = runBlocking { session.api.getUsageSummary(range = "all", timeZone = "Asia/Shanghai") }

        val request = server.takeRequest()
        val url = requireNotNull(request.requestUrl)
        assertEquals("/api/usage/summary", url.encodedPath)
        assertEquals("all", url.queryParameter("range"))
        assertEquals("Asia/Shanghai", url.queryParameter("timeZone"))
        assertEquals("Bearer $jwt", request.getHeader("Authorization"))
        assertNull(summary.range.from)
        assertEquals(12L, summary.totals.totalTokens)
    }

    @Test
    fun `usage quotas decode arbitrary agents and force refresh only on request`() {
        val response = """
            {"machines":[{"machineId":"m","machineName":"runner","supported":true,"accounts":[
              {"agent":"future-cli","status":"ok","available":true,"creditsLabel":"USD 10","buckets":[
                {"label":"Monthly","remainingPercent":42.75,"usedPercent":57.25,"resetsAt":1789000000000}
              ]}
            ]}]}
        """.trimIndent()
        for (refresh in listOf(false, true)) {
            server.enqueue(ok(response))
            val quotas = runBlocking { session.api.getUsageQuotas(refresh) }
            val request = server.takeRequest()
            assertEquals("/api/usage/quotas" + if (refresh) "?refresh=1" else "", request.path)
            assertEquals("Bearer $jwt", request.getHeader("Authorization"))
            val account = quotas.machines.single().accounts.single()
            assertEquals("future-cli", account.agent)
            assertEquals("USD 10", account.creditsLabel)
            assertEquals(42.75, account.buckets.single().remainingPercent)
            assertEquals(1789000000000L, account.buckets.single().resetsAt)
        }
    }

    @Test
    fun `sqlite storage usage decodes and a 403 surfaces as coded ApiError`() {
        server.enqueue(
            ok("""{"path":"/x/berry.db","databaseBytes":100,"walBytes":20,"shmBytes":4,"totalBytes":124}""")
        )
        val storage = runBlocking { session.api.getSqliteStorageUsage() }
        assertEquals("/api/storage/sqlite", server.takeRequest().path)
        assertEquals(124L, storage.totalBytes)

        server.enqueue(
            MockResponse().setResponseCode(403)
                .setBody("""{"error":"Storage usage is only available to the hub owner"}""")
        )
        val error = assertFailsWith<ApiError> { runBlocking { session.api.getSqliteStorageUsage() } }
        assertEquals(403, error.status)
    }

    @Test
    fun `timeline uses cached health and only explicit unavailable disables it`() = runBlocking {
        val api = session.api
        val query = app.berry.protocol.window.TailReconciliation.query(false, null)
        assertNull(api.queryTail("s", query))
        assertEquals(0, server.requestCount)
        server.enqueue(ok("""{"status":"ok","protocolVersion":1,"capabilities":{"timelineRead":1}}"""))
        api.health()
        assertEquals("/health", server.takeRequest().path)
        for (status in listOf(403, 404, 409)) {
            server.enqueue(MockResponse().setResponseCode(status).setBody("""{"error":"timeline_unavailable"}"""))
            assertEquals(status, assertFailsWith<ApiError> { api.queryTail("s", query) }.status)
            val request = server.takeRequest()
            assertEquals("POST", request.method)
            assertEquals("/api/sessions/s/timeline/query", request.path)
            assertEquals("Bearer $jwt", request.getHeader("Authorization"))
            assertEquals(true, api.supportsTimelineRead)
        }
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"code":"timeline_unavailable"}"""))
        assertNull(api.queryTail("s", query))
        assertEquals(false, api.supportsTimelineRead)
    }

    @Test
    fun `health is fetched without an authorization header`() {
        server.enqueue(ok("""{"status":"ok","protocolVersion":1,"capabilities":{"titleSuggestion":true,"brandNew":true}}"""))

        val health = runBlocking { session.api.health() }

        val request = server.takeRequest()
        assertEquals("/health", request.path)
        assertNull(request.getHeader("Authorization"))
        assertEquals(1, health.protocolVersion)
        assertEquals(true, health.capabilities?.titleSuggestion)
    }

    @Test
    fun `generated images return raw bytes and mime type`() {
        val bytes = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A)
        server.enqueue(
            MockResponse()
                .setHeader("Content-Type", "image/png")
                .setHeader("ETag", "\"img-1\"")
                .setBody(Buffer().write(bytes))
        )

        val image = runBlocking { session.api.getGeneratedImage("s1", "img-1") }

        assertEquals("/api/sessions/s1/generated-images/img-1", server.takeRequest().path)
        assertContentEquals(bytes, image.bytes)
        assertEquals("image/png", image.mimeType)
    }

    @Test
    fun `rename machine patches the display name and an empty string clears it`() {
        server.enqueue(ok("{}"))

        runBlocking { session.api.renameMachine("m1", "Laptop") }

        val request = server.takeRequest()
        assertEquals("PATCH", request.method)
        assertEquals("/api/machines/m1", request.path)
        assertEquals("""{"displayName":"Laptop"}""", request.body.readUtf8())

        // Empty display name = clear the custom name back to the hostname.
        server.enqueue(ok("{}"))
        runBlocking { session.api.renameMachine("m1", "") }
        assertEquals("""{"displayName":""}""", server.takeRequest().body.readUtf8())
    }

    @Test
    fun `transcription providers decode from the discovery endpoint`() {
        server.enqueue(
            ok(
                """{"providers":[
                    {"id":"openai","label":"OpenAI","modes":["standard","realtime"]},
                    {"id":"browser-local","label":"Browser on-device","modes":["realtime"]}
                ]}"""
            )
        )

        val result = runBlocking { session.api.getTranscriptionProviders() }

        assertEquals("/api/voice/transcription/providers", server.takeRequest().path)
        assertEquals(listOf("openai", "browser-local"), result.providers.map { it.id })
        assertEquals(listOf("standard", "realtime"), result.providers.first().modes)
        assertEquals("OpenAI", result.providers.first().label)
    }

    @Test
    fun `transcription helper posts multipart form data`() {
        server.enqueue(ok("""{"text":"hello world","language":"en"}"""))

        val result = runBlocking {
            session.api.transcribeVoice(
                audio = byteArrayOf(1, 2, 3),
                filename = "clip.m4a",
                mimeType = "audio/mp4",
                provider = "openai",
                language = "en-US",
            )
        }

        val request = server.takeRequest()
        assertEquals("/api/voice/transcription", request.path)
        assertTrue(request.getHeader("Content-Type")!!.startsWith("multipart/form-data"))
        val raw = request.body.readUtf8()
        assertTrue("""name="file"; filename="clip.m4a"""" in raw)
        assertTrue("""name="provider"""" in raw && "openai" in raw)
        assertTrue("""name="mode"""" in raw && "standard" in raw)
        assertTrue("""name="language"""" in raw && "en-US" in raw)
        assertEquals("hello world", result.text)
        assertEquals("en", result.language)
    }

    // --------------------------------------------------- OPT-08 governance --

    @Test
    fun `HubSession configures 20s pingInterval, 16 maxRequestsPerHost, and isolates imageClient dispatcher`() {
        assertEquals(20_000, session.apiClient.pingIntervalMillis)
        assertEquals(16, session.apiClient.dispatcher.maxRequestsPerHost)
        assertTrue(
            session.apiClient.dispatcher !== session.imageClient.dispatcher,
            "imageClient must have its own Dispatcher isolated from apiClient",
        )
        assertEquals(20_000, session.imageClient.pingIntervalMillis)
        // Evicting connections must succeed without closing the session.
        session.evictConnections()
        server.enqueue(ok("""{"sessions":[]}"""))
        val res = runBlocking { session.api.getSessions() }
        assertTrue(res.sessions.isEmpty())
    }

    @Test
    fun `BerryApi assigns graded callTimeouts per endpoint tier`() {
        assertEquals(20_000, session.api.messagesClient.callTimeoutMillis)
        assertEquals(30_000, session.api.writeClient.callTimeoutMillis)
        // Outlasts the hub's worst ordinary path for a model switch: 4 s capability wait + 30 s config RPC.
        assertEquals(40_000, session.api.modelSwitchClient.callTimeoutMillis)
        assertEquals(
            BerryCallTimeouts.MODEL_SWITCH_CALL_TIMEOUT_MS,
            session.api.modelSwitchClient.callTimeoutMillis.toLong(),
        )
        assertTrue(BerryCallTimeouts.MODEL_SWITCH_CALL_TIMEOUT_MS > BerryCallTimeouts.WRITE_CALL_TIMEOUT_MS)
        // The budget is the tier's own: nothing shorter on the client it is built from may end the wait first.
        assertTrue(session.api.modelSwitchClient.readTimeoutMillis >= BerryCallTimeouts.MODEL_SWITCH_CALL_TIMEOUT_MS)
        assertEquals(120_000, session.api.archiveClient.callTimeoutMillis)
        assertTrue(session.api.archiveClient.readTimeoutMillis >= 120_000)
        // Reading every online machine again answers only once the whole fleet has reported.
        assertEquals(
            BerryCallTimeouts.CATALOG_COLLECT_CALL_TIMEOUT_MS,
            session.api.catalogCollectClient.callTimeoutMillis.toLong(),
        )
        assertEquals(180_000, session.api.catalogCollectClient.callTimeoutMillis)
        assertTrue(session.api.catalogCollectClient.readTimeoutMillis >= 180_000)
        assertEquals(5_000, session.api.visibilityClient.callTimeoutMillis)
        assertEquals(0, session.api.exemptClient.callTimeoutMillis)
        // Like the other tiers, the model switch client shares the connection pool and dispatcher.
        assertTrue(session.api.modelSwitchClient.connectionPool === session.apiClient.connectionPool)
        assertTrue(session.api.modelSwitchClient.dispatcher === session.apiClient.dispatcher)
    }

    @Test
    fun `a model switch outlasts a read timeout of the client it is built from that is under its budget`() {
        // A hub that sits on a switch for its whole ordinary path (4 s + 30 s) sends nothing until it answers, so the
        // wait for the first byte is what a read timeout bounds. Were this one inherited (30 s here), the switch would
        // end at 30 s — with a SocketTimeoutException, which is not the "no answer within N s" of a call timeout.
        val shortRead = OkHttpClient.Builder().readTimeout(30, java.util.concurrent.TimeUnit.SECONDS).build()
        val api = BerryApi(baseUrl = server.url("/"), client = shortRead)
        try {
            assertEquals(BerryCallTimeouts.MODEL_SWITCH_CALL_TIMEOUT_MS, api.modelSwitchClient.callTimeoutMillis.toLong())
            assertTrue(
                api.modelSwitchClient.readTimeoutMillis.toLong() >= BerryCallTimeouts.MODEL_SWITCH_CALL_TIMEOUT_MS,
                "read timeout ${api.modelSwitchClient.readTimeoutMillis} ms is under the model switch budget",
            )
        } finally {
            api.modelSwitchClient.dispatcher.executorService.shutdown()
            api.modelSwitchClient.connectionPool.evictAll()
        }
    }

    @Test
    fun `BerryApi throws RequestTimedOutException on slow-trickle message fetch and write`() {
        val fastTimeouts = BerryCallTimeouts(
            messagesMs = 250L,
            writeMs = 250L,
            archiveMs = 2_000L,
            visibilityMs = 200L,
        )
        val fastApi = BerryApi(
            baseUrl = server.url("/"),
            client = session.apiClient,
            imageClient = session.imageClient,
            authClient = session.apiClient,
            callTimeouts = fastTimeouts,
        )

        // Slow trickle body: 1 byte every 200ms over a 200-byte response -> readTimeout never fires,
        // but 250ms callTimeout must fire and throw RequestTimedOutException!
        server.enqueue(
            MockResponse()
                .setHeader("Content-Type", "application/json")
                .setBody("""{"messages":[],"page":{"direction":"latest","limit":20,"epoch":1,"reset":false,"hasMore":false}}""")
                .throttleBody(1, 120, java.util.concurrent.TimeUnit.MILLISECONDS),
        )
        val msgTimeout = assertFailsWith<RequestTimedOutException> {
            runBlocking { fastApi.getMessages("s1", limit = 20) }
        }
        assertEquals(1L, msgTimeout.seconds)

        // Stalled write (headers delayed past writeMs=250ms) -> throws RequestTimedOutException.
        server.enqueue(
            MockResponse()
                .setHeadersDelay(1_000, java.util.concurrent.TimeUnit.MILLISECONDS)
                .setBody("""{"ok":true}"""),
        )
        val writeTimeout = assertFailsWith<RequestTimedOutException> {
            runBlocking { fastApi.abortSession("s1") }
        }
        assertEquals(1L, writeTimeout.seconds)

        // Large file upload is EXEMPT from writeMs (succeeds even when slower than 250ms).
        server.enqueue(
            MockResponse()
                .setHeadersDelay(450, java.util.concurrent.TimeUnit.MILLISECONDS)
                .setHeader("Content-Type", "application/json")
                .setBody("""{"success":true,"path":"/tmp/a.png"}"""),
        )
        val uploaded = runBlocking {
            fastApi.uploadFile("s1", "a.png", "AAAA", "image/png")
        }
        assertTrue(uploaded.success)
        assertEquals("/tmp/a.png", uploaded.path)
    }

    @Test
    fun `a model switch outlasts the write budget, while effort changes keep it`() {
        // Only the write budget is shortened: a model switch keeps the production budget it is given.
        val fastApi = BerryApi(
            baseUrl = server.url("/"),
            client = session.apiClient,
            imageClient = session.imageClient,
            authClient = session.apiClient,
            callTimeouts = BerryCallTimeouts(writeMs = 300L),
        )
        // One MockResponse is consumed by one request, so each gets its own.
        fun answerPastTheWriteBudget() = MockResponse()
            .setHeadersDelay(1_000, java.util.concurrent.TimeUnit.MILLISECONDS)
            .setBody("""{"ok":true}""")

        // MS-hubclients-1: the hub may sit on a model switch for its capability wait (4 s) plus the
        // config RPC's own deadline (30 s) before it answers. An answer that is past the write
        // budget is still an answer — the string id form and the {provider, modelId} form both.
        server.enqueue(answerPastTheWriteBudget())
        val byId = runCatching { runBlocking { fastApi.setModel("s1", "opus") } }
        assertTrue(byId.isSuccess, "string id form gave up: ${byId.exceptionOrNull()}")
        assertEquals("/api/sessions/s1/model", server.takeRequest().path)

        server.enqueue(answerPastTheWriteBudget())
        val byProvider = runCatching { runBlocking { fastApi.setModel("s1", provider = "anthropic", modelId = "claude-4") } }
        assertTrue(byProvider.isSuccess, "{provider, modelId} form gave up: ${byProvider.exceptionOrNull()}")
        assertEquals("/api/sessions/s1/model", server.takeRequest().path)

        // An effort change is not a model pick: the hub sends it to the process without the capability
        // wait, so it keeps the write budget.
        server.enqueue(answerPastTheWriteBudget())
        val effortTimeout = assertFailsWith<RequestTimedOutException> { runBlocking { fastApi.setEffort("s1", "high") } }
        assertEquals(1L, effortTimeout.seconds)
        assertEquals("/api/sessions/s1/effort", server.takeRequest().path)

        server.enqueue(answerPastTheWriteBudget())
        val reasoningTimeout = assertFailsWith<RequestTimedOutException> {
            runBlocking { fastApi.setModelReasoningEffort("s1", "high") }
        }
        assertEquals(1L, reasoningTimeout.seconds)
        assertEquals("/api/sessions/s1/model-reasoning-effort", server.takeRequest().path)
    }

    @Test
    fun `a model switch the hub never answers is given up at its own budget, saying that many seconds`() {
        // The two budgets are set apart so the seconds said tell which one timed the call out.
        val fastApi = BerryApi(
            baseUrl = server.url("/"),
            client = session.apiClient,
            imageClient = session.imageClient,
            authClient = session.apiClient,
            callTimeouts = BerryCallTimeouts(writeMs = 300L, modelSwitchMs = 2_000L),
        )
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))

        // 2 s is the model switch budget rounded up; the write budget would have said 1 s.
        val timeout = assertFailsWith<RequestTimedOutException> { runBlocking { fastApi.setModel("s1", "opus") } }
        assertEquals(2L, timeout.seconds)
        assertEquals("No answer from the hub within 2s", timeout.message)
        assertEquals("/api/sessions/s1/model", server.takeRequest().path)
    }

    @Test
    fun `OPT-19 messages manifest, minConversation, and ids query parameters serialize and parse rowHashes`() {
        // 1. Cold open short page sends minConversation=1 and withRowHashes=1.
        server.enqueue(
            ok(
                """{"messages":[{"id":"m1","seq":1,"createdAt":1000,"content":{"role":"user"},"rowHash":"h1"}],""" +
                    """"page":{"direction":"latest","limit":20,"epoch":3,"reset":false,"hasMore":true}}""",
            ),
        )
        val cold = runBlocking {
            session.api.getMessages("s1", MessagesQuery.Latest(limit = 20, minConversation = 1))
        }
        val coldUrl = server.takeRequest().requestUrl!!
        assertEquals("20", coldUrl.queryParameter("limit"))
        assertEquals("1", coldUrl.queryParameter("minConversation"))
        assertEquals("1", coldUrl.queryParameter("withRowHashes"))
        assertEquals("h1", cold.messages.single().rowHash)

        // 2. Manifest request sends rowHashes=1, knownEpoch, manifestAnyEpoch=1 and parses page.rowHashes.
        server.enqueue(
            ok(
                """{"messages":[],"page":{"direction":"latest","limit":200,"epoch":4,"reset":false,"hasMore":false,""" +
                    """"rowHashes":[{"id":"m1","hash":"h1"},{"id":"m2","hash":"h2"}]}}""",
            ),
        )
        val manifest = runBlocking {
            session.api.getMessages("s1", MessagesQuery.Manifest(limit = 200, knownEpoch = 3, manifestAnyEpoch = true))
        }
        val manifestUrl = server.takeRequest().requestUrl!!
        assertEquals("200", manifestUrl.queryParameter("limit"))
        assertEquals("1", manifestUrl.queryParameter("rowHashes"))
        assertEquals("1", manifestUrl.queryParameter("withRowHashes"))
        assertEquals("3", manifestUrl.queryParameter("knownEpoch"))
        assertEquals("1", manifestUrl.queryParameter("manifestAnyEpoch"))
        assertEquals(2, manifest.page.rowHashes?.size)
        assertEquals("m2", manifest.page.rowHashes?.last()?.id)
        assertEquals("h2", manifest.page.rowHashes?.last()?.hash)

        // 3. ByIds request sends withRowHashes=1, knownEpoch, and comma-separated ids.
        server.enqueue(
            ok(
                """{"messages":[{"id":"m2","seq":2,"createdAt":2000,"content":{"role":"agent"},"rowHash":"h2"}],""" +
                    """"page":{"direction":"latest","limit":200,"epoch":4,"reset":false,"hasMore":false}}""",
            ),
        )
        val byIds = runBlocking {
            session.api.getMessages("s1", MessagesQuery.ByIds(limit = 200, knownEpoch = 4, ids = listOf("m2", "m3")))
        }
        val byIdsUrl = server.takeRequest().requestUrl!!
        assertEquals("200", byIdsUrl.queryParameter("limit"))
        assertEquals("1", byIdsUrl.queryParameter("withRowHashes"))
        assertEquals("4", byIdsUrl.queryParameter("knownEpoch"))
        assertEquals("m2,m3", byIdsUrl.queryParameter("ids"))
        assertEquals("h2", byIds.messages.single().rowHash)
    }

    @Test
    fun `OPT-27 uploadFile reports real-time upload progress through CountingRequestBody`() {
        server.enqueue(ok("""{"success":true,"path":"/tmp/big.bin"}"""))
        val progress = mutableListOf<Pair<Long, Long>>()
        val payload = "A".repeat(16_384)
        val response = runBlocking {
            session.api.uploadFile(
                sessionId = "s1",
                filename = "big.bin",
                contentBase64 = payload,
                mimeType = "application/octet-stream",
                onProgress = { written, total -> progress += written to total },
            )
        }
        assertTrue(response.success)
        assertTrue(progress.isNotEmpty())
        assertEquals(0L, progress.first().first)
        assertEquals(progress.last().second, progress.last().first)
        assertTrue(progress.last().second > payload.length.toLong())
    }

    @Test
    fun `R3-11 getSessions requests view=slim and decodes omitted default fields safely`() {
        // Slim projection omits `active: false`, `thinking: false`, `model`, `activeAt`, `readState`, etc.
        server.enqueue(
            ok(
                """{"sessions":[""" +
                    """{"id":"inactive-slim","updatedAt":1000,"metadataVersion":1,"agentStateVersion":1,"todosUpdatedAt":0,""" +
                    """"metadata":{"path":"/work/demo","lastModelError":{"eventId":"e1","kind":"rate_limit"}}},""" +
                    """{"id":"active-slim","active":true,"updatedAt":2000,"metadataVersion":2,"agentStateVersion":3,"todosUpdatedAt":0,"metadata":null}""" +
                    """]}""",
            ),
        )
        val response = runBlocking { session.api.getSessions(limit = 50, order = "updatedAt") }
        val url = server.takeRequest().requestUrl!!
        assertEquals("/api/sessions", url.encodedPath)
        assertEquals("slim", url.queryParameter("view"))
        // The list asks for the hub's own job verdict (`attachedJobState` /
        // `attachedJobLiveUntil`): "busy?" and "clearable?" answered once, by the hub,
        // instead of re-derived per client from a heartbeat and the phone's clock.
        assertEquals("true", url.queryParameter("jobStates"))
        assertEquals("50", url.queryParameter("limit"))
        assertEquals("updatedAt", url.queryParameter("order"))

        assertEquals(2, response.sessions.size)
        val inactive = response.sessions[0]
        assertEquals("inactive-slim", inactive.id)
        assertEquals(false, inactive.active)
        assertEquals(false, inactive.thinking)
        assertEquals(0L, inactive.activeAt)
        assertEquals(0, inactive.pendingRequestsCount)
        assertTrue(inactive.pendingRequests.isEmpty())
        assertEquals("/work/demo", inactive.metadata?.path)
        assertEquals("", inactive.metadata?.lastModelError?.rawSnippet)
        assertEquals(true, response.sessions[1].active)
    }

    @Test
    fun `R3-13 uploadFileBytes uses direct upload for payloads at or below 2 MiB`() {
        server.enqueue(ok("""{"success":true,"path":"/uploads/small.bin"}"""))
        val payload = ByteArray(1024) { (it % 251).toByte() }
        val response = runBlocking {
            session.api.uploadFileBytes("s1", "small.bin", payload, "application/octet-stream")
        }
        assertTrue(response.success)
        assertEquals("/uploads/small.bin", response.path)
        val req = server.takeRequest()
        assertEquals("/api/sessions/s1/upload", req.requestUrl!!.encodedPath)
        assertEquals("POST", req.method)
    }

    @Test
    fun `R3-13 uploadFileBytes chunks files above 2 MiB with per-chunk retry backoff and finalize`() {
        val retryDelays = mutableListOf<Long>()
        val api = BerryApi(
            baseUrl = server.url("/"),
            client = okhttp3.OkHttpClient(),
            uploadRetryDelayMs = { retryDelays += it },
        )
        val totalSize = BerryApi.CHUNKED_UPLOAD_THRESHOLD_BYTES + 1024 // 2 MiB + 1 KiB -> 2 chunks
        val payload = ByteArray(totalSize) { ((it * 31) and 0xff).toByte() }

        // 1. Init chunked upload
        server.enqueue(ok("""{"success":true,"uploadId":"up-abc","chunkSize":${BerryApi.DEFAULT_UPLOAD_CHUNK_BYTES}}"""))
        // 2. Chunk 0 succeeds on first try
        server.enqueue(ok("""{"success":true,"receivedBytes":${BerryApi.DEFAULT_UPLOAD_CHUNK_BYTES}}"""))
        // 3. Chunk 1 fails transiently with 503, then 500, then succeeds!
        server.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(503).setBody("""{"success":false,"error":"busy"}"""))
        server.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(500).setBody("""{"success":false,"error":"transient"}"""))
        server.enqueue(ok("""{"success":true,"receivedBytes":$totalSize}"""))
        // 4. Finalize returns uploaded path
        server.enqueue(ok("""{"success":true,"path":"/uploads/large.bin"}"""))

        val progress = mutableListOf<Pair<Long, Long>>()
        val response = runBlocking {
            api.uploadFileBytes(
                sessionId = "s1",
                filename = "large.bin",
                bytes = payload,
                mimeType = "application/octet-stream",
                onProgress = { written, total -> progress += written to total },
            )
        }

        assertTrue(response.success)
        assertEquals("/uploads/large.bin", response.path)
        assertEquals(listOf(250L, 500L), retryDelays, "exponential backoff delays on transient chunk failures")
        assertTrue(progress.isNotEmpty())
        assertEquals(totalSize.toLong() to totalSize.toLong(), progress.last())

        val initReq = server.takeRequest()
        assertEquals("/api/sessions/s1/uploads", initReq.requestUrl!!.encodedPath)
        assertTrue(initReq.body.readUtf8().contains(""""size":$totalSize"""))

        val chunk0Req = server.takeRequest()
        assertEquals("/api/sessions/s1/uploads/up-abc/chunk", chunk0Req.requestUrl!!.encodedPath)
        assertEquals("0", chunk0Req.requestUrl!!.queryParameter("index"))
        assertEquals(BerryApi.DEFAULT_UPLOAD_CHUNK_BYTES.toLong(), chunk0Req.bodySize)
        assertTrue(chunk0Req.body.readByteArray().contentEquals(payload.copyOfRange(0, BerryApi.DEFAULT_UPLOAD_CHUNK_BYTES)))

        val chunk1Try1 = server.takeRequest()
        assertEquals("1", chunk1Try1.requestUrl!!.queryParameter("index"))
        val chunk1Try2 = server.takeRequest()
        assertEquals("1", chunk1Try2.requestUrl!!.queryParameter("index"))
        val chunk1Try3 = server.takeRequest()
        assertEquals("1", chunk1Try3.requestUrl!!.queryParameter("index"))
        assertEquals(1024L, chunk1Try3.bodySize)
        assertTrue(chunk1Try3.body.readByteArray().contentEquals(payload.copyOfRange(BerryApi.DEFAULT_UPLOAD_CHUNK_BYTES, totalSize)))

        val finalizeReq = server.takeRequest()
        assertEquals("/api/sessions/s1/uploads/up-abc/finalize", finalizeReq.requestUrl!!.encodedPath)
    }

    @Test
    fun `R3-13 uploadFileBytes falls back to direct upload when an older hub returns 404 on init`() {
        val totalSize = BerryApi.CHUNKED_UPLOAD_THRESHOLD_BYTES + 16
        val payload = ByteArray(totalSize) { 7 }

        server.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(404).setBody("""{"error":"Not Found"}"""))
        server.enqueue(ok("""{"success":true,"path":"/uploads/legacy-fallback.bin"}"""))

        val response = runBlocking {
            session.api.uploadFileBytes("s1", "legacy.bin", payload, "application/octet-stream")
        }
        assertTrue(response.success)
        assertEquals("/uploads/legacy-fallback.bin", response.path)
        assertEquals("/api/sessions/s1/uploads", server.takeRequest().requestUrl!!.encodedPath)
        assertEquals("/api/sessions/s1/upload", server.takeRequest().requestUrl!!.encodedPath)
    }

    @Test
    fun `R3-13 uploadFileBytes aborts chunked upload on non-retryable chunk error`() {
        val totalSize = BerryApi.CHUNKED_UPLOAD_THRESHOLD_BYTES + 16
        val payload = ByteArray(totalSize) { 9 }

        server.enqueue(ok("""{"success":true,"uploadId":"up-fail","chunkSize":${BerryApi.DEFAULT_UPLOAD_CHUNK_BYTES}}"""))
        server.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(400).setBody("""{"success":false,"error":"bad chunk","code":"upload_invalid_chunk"}"""))
        server.enqueue(ok("""{"success":true}"""))

        var caught: ApiError? = null
        try {
            runBlocking {
                session.api.uploadFileBytes("s1", "bad.bin", payload, "application/octet-stream")
            }
        } catch (error: ApiError) {
            caught = error
        }
        assertEquals(400, caught?.status)
        assertEquals("/api/sessions/s1/uploads", server.takeRequest().requestUrl!!.encodedPath)
        assertEquals("/api/sessions/s1/uploads/up-fail/chunk", server.takeRequest().requestUrl!!.encodedPath)
        assertEquals("/api/sessions/s1/uploads/up-fail/abort", server.takeRequest().requestUrl!!.encodedPath)
    }

    @Test
    fun `R3-12 getMessages supports previewMode=1 and getMessage fetches full message or null on 404`() {
        server.enqueue(
            ok(
                """{"messages":[{"id":"m1","seq":1,"createdAt":1000,"content":{"role":"agent","content":{"type":"text","text":"hi"}},"truncatedContent":{"originalBytes":8192,"fields":["tool_result"]}}],""" +
                    """"page":{"limit":50,"direction":"latest","hasMore":false,"epoch":2,"reset":false}}""",
            ),
        )
        val previewPage = runBlocking {
            session.api.getMessages("s1", MessagesQuery.Latest(limit = 50, previewMode = true))
        }
        val listUrl = server.takeRequest().requestUrl!!
        assertEquals("1", listUrl.queryParameter("previewMode"))
        assertEquals(8192L, previewPage.messages.single().truncatedContent?.originalBytes)
        assertEquals(listOf("tool_result"), previewPage.messages.single().truncatedContent?.fields)

        server.enqueue(
            ok(
                """{"message":{"id":"m1","seq":1,"createdAt":1000,"content":{"role":"agent","content":{"type":"text","text":"full-body"}}}}""",
            ),
        )
        val full = runBlocking { session.api.getMessage("s1", "m1") }
        val singleUrl = server.takeRequest().requestUrl!!
        assertEquals("/api/sessions/s1/messages/m1", singleUrl.encodedPath)
        assertEquals("m1", full?.message?.id)
        assertEquals(null, full?.message?.truncatedContent)

        // Older hub / missing message -> 404 returns null cleanly
        server.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(404).setBody("""{"error":"Message not found"}"""))
        val missing = runBlocking { session.api.getMessage("s1", "m-missing") }
        assertEquals(null, missing)
    }

    // ------------------------------------------------- timeline range & batch --

    private fun nextRequest() = checkNotNull(server.takeRequest(2, java.util.concurrent.TimeUnit.SECONDS)) {
        "No HTTP request within 2s (observed ${server.requestCount})"
    }

    private fun enableCapabilities(vararg flags: String) {
        val caps = flags.joinToString(",") { """"$it":1""" }
        server.enqueue(ok("""{"status":"ok","protocolVersion":1,"capabilities":{$caps}}"""))
        runBlocking { session.api.health() }
        assertEquals("/health", nextRequest().path)
    }

    /** A real hub `before` answer: original MessagesResponse under `data`, rows with rowHash, no manifest. */
    private val rangeBeforeResponse = """
        {"contract":1,"sessionId":"s1","projection":"messages.v1","kind":"before",
         "data":{"messages":[{"id":"m1","seq":1,"createdAt":1000,
            "content":{"role":"user","content":{"type":"text","text":"hi"}},"rowHash":"h1"}],
           "page":{"direction":"before","limit":50,"epoch":3,"reset":false,
             "nextBeforeSeq":1,"nextBeforeAt":900,"nextAfterSeq":null,"nextAfterAt":null,
             "snapshotHeadSeq":10,"snapshotHeadAt":5000,"hasMore":false}}}
    """.trimIndent()

    /** A real hub `after` answer carrying the read-through bound (full projection, last page). */
    private val rangeAfterResponse = """
        {"contract":1,"sessionId":"s1","projection":"messages.v1","kind":"after",
         "data":{"messages":[{"id":"m2","seq":6,"createdAt":1500,
            "content":{"role":"agent","content":{"type":"text","text":"ok"}},"rowHash":"h2"}],
           "page":{"direction":"after","limit":200,"epoch":7,"reset":false,"readThroughRevision":4,
             "nextBeforeSeq":null,"nextBeforeAt":null,"nextAfterSeq":6,"nextAfterAt":1500,
             "snapshotHeadSeq":8,"snapshotHeadAt":2000,"hasMore":false}}}
    """.trimIndent()

    private val rangeAroundResponse = """
        {"contract":1,"sessionId":"s1","projection":"messages.v1","kind":"around",
         "data":{"messages":[{"id":"m1","seq":1,"createdAt":1000,
             "content":{"role":"user","content":{"type":"text","text":"hi"}}},
             {"id":"m2","seq":2,"createdAt":1000,
              "content":{"role":"agent","content":{"type":"text","text":"mid"}}}],
           "targetMessageId":"m2",
           "page":{"epoch":3,"nextBeforeSeq":1,"nextBeforeAt":900,
             "snapshotHeadSeq":5,"snapshotHeadAt":2500,"hasMore":false}}}
    """.trimIndent()

    /** The legacy GET page the one-shot fallback lands on. */
    private val legacyGetPage = """
        {"messages":[{"id":"m9","seq":9,"createdAt":9000,
            "content":{"role":"user","content":{"type":"text","text":"legacy"}},"rowHash":"h9"}],
         "page":{"direction":"before","limit":50,"epoch":3,"reset":false,
           "nextBeforeSeq":9,"nextBeforeAt":8900,"nextAfterSeq":null,"nextAfterAt":null,
           "snapshotHeadSeq":10,"snapshotHeadAt":5000,"hasMore":false}}
    """.trimIndent()

    @Test
    fun `health switches the three timeline surfaces independently and only on the number 1`() = runBlocking {
        val api = session.api
        server.enqueue(
            ok("""{"status":"ok","protocolVersion":1,"capabilities":{"timelineRange":"1","previewBatch":true,"changeCheck":2}}"""),
        )
        api.health()
        assertEquals(false, api.supportsTimelineRange)
        assertEquals(false, api.supportsPreviewBatch)
        assertEquals(false, api.supportsChangeCheck)

        server.enqueue(
            ok("""{"status":"ok","protocolVersion":1,"capabilities":{"timelineRange":1,"previewBatch":1,"changeCheck":1,"timelineRead":1}}"""),
        )
        api.health()
        assertEquals(true, api.supportsTimelineRange)
        assertEquals(true, api.supportsPreviewBatch)
        assertEquals(true, api.supportsChangeCheck)
        assertEquals(true, api.supportsTimelineRead)
    }

    @Test
    fun `before reads go through timeline query with the contract body and no legacy GET`() = runBlocking {
        enableCapabilities("timelineRange")
        server.enqueue(ok(rangeBeforeResponse))
        val response = session.api.getMessages(
            "s1",
            MessagesQuery.Before(beforeAt = 1000, beforeSeq = 5, limit = 50),
        )
        val post = nextRequest()
        assertEquals(2, server.requestCount)
        assertEquals("POST", post.method)
        assertEquals("/api/sessions/s1/timeline/query", post.path)
        assertEquals("Bearer $jwt", post.getHeader("Authorization"))
        assertEquals(
            """{"contract":1,"projection":"messages.v1","intent":{"kind":"before","cursor":{"at":1000,"seq":5},"limit":50}}""",
            post.body.readUtf8(),
        )
        assertEquals("m1", response.messages.single().id)
        assertEquals("h1", response.messages.single().rowHash)
        assertEquals("before", response.page.direction)
        assertEquals(3L, response.page.epoch)
    }

    @Test
    fun `after reads carry until and epoch and preview projection maps to messages preview v1`() = runBlocking {
        enableCapabilities("timelineRange")
        server.enqueue(ok(rangeAfterResponse))
        val response = session.api.getMessages(
            "s1",
            MessagesQuery.After(
                afterAt = 1000,
                afterSeq = 5,
                untilAt = 2000,
                untilSeq = 8,
                epoch = 7,
                limit = 200,
            ),
        )
        val post = nextRequest()
        assertEquals(2, server.requestCount)
        assertEquals("/api/sessions/s1/timeline/query", post.path)
        assertEquals(
            """{"contract":1,"projection":"messages.v1","intent":{"kind":"after","cursor":{"at":1000,"seq":5},"limit":200,"until":{"at":2000,"seq":8},"epoch":7}}""",
            post.body.readUtf8(),
        )
        assertEquals("after", response.page.direction)
        assertEquals(4L, response.page.readThroughRevision)
        assertEquals(6L, response.page.nextAfterSeq)

        // Preview projection: previewMode=1 maps to messages.preview.v1, until omitted when null.
        server.enqueue(
            ok(
                rangeAfterResponse
                    .replace(""""projection":"messages.v1"""", """"projection":"messages.preview.v1"""")
                    .replace(""""readThroughRevision":4,""", ""),
            ),
        )
        session.api.getMessages(
            "s1",
            MessagesQuery.After(afterAt = 1000, afterSeq = 5, untilAt = null, untilSeq = null, epoch = 7, limit = 200, previewMode = true),
        )
        val previewPost = nextRequest()
        assertEquals(
            """{"contract":1,"projection":"messages.preview.v1","intent":{"kind":"after","cursor":{"at":1000,"seq":5},"limit":200,"epoch":7}}""",
            previewPost.body.readUtf8(),
        )
    }

    @Test
    fun `an inexpressible limit stays on the legacy GET without posting`() = runBlocking {
        enableCapabilities("timelineRange")
        server.enqueue(ok(legacyGetPage))
        val response = session.api.getMessages(
            "s1",
            MessagesQuery.Before(beforeAt = 1000, beforeSeq = 5, limit = 500),
        )
        val get = nextRequest()
        assertEquals(2, server.requestCount)
        assertEquals("GET", get.method)
        assertEquals("/api/sessions/s1/messages", get.requestUrl!!.encodedPath)
        assertEquals("500", get.requestUrl!!.queryParameter("limit"))
        assertEquals("m9", response.messages.single().id)
    }

    @Test
    fun `untrusted before or after answers recover with exactly one legacy GET and keep the capability`() = runBlocking {
        val invalidBodies = listOf(
            // Wrong session echo.
            rangeBeforeResponse.replace(""""sessionId":"s1"""", """"sessionId":"other""""),
            // Wrong kind label.
            rangeBeforeResponse.replace(""""kind":"before"""", """"kind":"after""""),
            // Page direction must match the intent.
            rangeBeforeResponse.replace(""""direction":"before"""", """"direction":"after""""),
            // The page answers with the requested width.
            rangeBeforeResponse.replace(""""limit":50,""", """"limit":49,"""),
            // A range page never carries the latest-page manifest.
            rangeBeforeResponse.replace(
                """"snapshotHeadSeq":10,"snapshotHeadAt":5000,"hasMore":false}}""",
                """"snapshotHeadSeq":10,"snapshotHeadAt":5000,"hasMore":false,"rowHashes":[{"id":"m1","hash":"h1"}]}}""",
            ),
            // before never carries a read-through bound.
            rangeBeforeResponse.replace(
                """"direction":"before","limit":50,"epoch":3,"reset":false,""",
                """"direction":"before","limit":50,"epoch":3,"reset":false,"readThroughRevision":4,""",
            ),
            // A before/after row always carries its row hash.
            rangeBeforeResponse.replace(",\"rowHash\":\"h1\"", ""),
            // Row ids must be unique.
            rangeBeforeResponse.replace(
                "\"rowHash\":\"h1\"}]",
                "\"rowHash\":\"h1\"},{\"id\":\"m1\",\"seq\":2,\"createdAt\":1100," +
                    "\"content\":{\"role\":\"user\"},\"rowHash\":\"h1\"}]",
            ),
            // reset is an after-only verdict.
            rangeBeforeResponse.replace(""""reset":false,""", """"reset":true,"""),
            // Malformed success shape: the data envelope is not a page.
            """{"contract":1,"sessionId":"s1","projection":"messages.v1","kind":"before","data":{"messages":[]}}""",
        )
        for ((index, body) in invalidBodies.withIndex()) {
            assertTrue(body != rangeBeforeResponse, "Invalid fixture $index did not alter the response")
            val api = session.api
            enableCapabilities("timelineRange")
            val requestsBefore = server.requestCount
            server.enqueue(ok(body))
            server.enqueue(ok(legacyGetPage))
            val response = api.getMessages(
                "s1",
                MessagesQuery.Before(beforeAt = 1000, beforeSeq = 5, limit = 50),
            )
            assertEquals("/api/sessions/s1/timeline/query", nextRequest().path)
            assertEquals("/api/sessions/s1/messages", nextRequest().requestUrl!!.encodedPath)
            assertEquals("m9", response.messages.single().id)
            // Exactly one POST plus exactly one legacy GET this round — no retries.
            assertEquals(requestsBefore + 2, server.requestCount)
            // An untrusted answer never revokes the capability.
            assertEquals(true, api.supportsTimelineRange)
        }
    }

    @Test
    fun `after answers that are really a reset latest page apply as the catch-up reset`() = runBlocking {
        enableCapabilities("timelineRange")
        server.enqueue(
            ok(
                rangeAfterResponse.replace(
                    """"page":{"direction":"after","limit":200,"epoch":7,"reset":false,"readThroughRevision":4,""",
                    """"page":{"direction":"latest","limit":200,"epoch":9,"reset":true,""",
                ).replace(""""nextAfterSeq":6,"nextAfterAt":1500,""", """"nextAfterSeq":null,"nextAfterAt":null,"""),
            ),
        )
        val response = session.api.getMessages(
            "s1",
            MessagesQuery.After(afterAt = 1000, afterSeq = 5, untilAt = 2000, untilSeq = 8, epoch = 7, limit = 200),
        )
        assertEquals(2, server.requestCount)
        assertEquals("latest", response.page.direction)
        assertEquals(true, response.page.reset)
        assertEquals(9L, response.page.epoch)
    }

    @Test
    fun `getMessageContext resolves around reads and applies a bare null without a legacy GET`() = runBlocking {
        enableCapabilities("timelineRange")
        server.enqueue(ok(rangeAroundResponse))
        val context = runBlocking { session.api.getMessageContext("s1", "m2") }
        val post = nextRequest()
        assertEquals(2, server.requestCount)
        assertEquals("POST", post.method)
        assertEquals("/api/sessions/s1/timeline/query", post.path)
        assertEquals(
            """{"contract":1,"projection":"messages.v1","intent":{"kind":"around","messageId":"m2"}}""",
            post.body.readUtf8(),
        )
        assertEquals("m2", context?.targetMessageId)
        assertEquals(2, context?.messages?.size)

        // The hub's own "does not resolve" is the bare null data — never re-read.
        server.enqueue(
            ok("""{"contract":1,"sessionId":"s1","projection":"messages.v1","kind":"around","data":null}"""),
        )
        val unresolved = runBlocking { session.api.getMessageContext("s1", "missing") }
        nextRequest()
        assertEquals(null, unresolved)
        assertEquals(3, server.requestCount)
    }

    @Test
    fun `getMessageContext falls back to one legacy GET on an untrusted or opted-out around answer`() = runBlocking {
        val api = session.api
        enableCapabilities("timelineRange")
        val legacyContext = """
            {"messages":[{"id":"m8","seq":8,"createdAt":8000,
                "content":{"role":"agent","content":{"type":"text","text":"legacy"}}}],
             "targetMessageId":"m8",
             "page":{"epoch":3,"nextBeforeSeq":1,"nextBeforeAt":900,
               "snapshotHeadSeq":9,"snapshotHeadAt":4500,"hasMore":false}}
        """.trimIndent()

        // Untrusted: wrong session echo on a resolved answer.
        server.enqueue(ok(rangeAroundResponse.replace(""""sessionId":"s1"""", """"sessionId":"other"""")))
        server.enqueue(ok(legacyContext))
        val viaFallback = runBlocking { api.getMessageContext("s1", "m2") }
        assertEquals("/api/sessions/s1/timeline/query", nextRequest().path)
        assertEquals("/api/sessions/s1/messages/m2/context", nextRequest().requestUrl!!.encodedPath)
        assertEquals("m8", viaFallback?.targetMessageId)
        assertEquals(true, api.supportsTimelineRange)

        // Opt-out: explicit 409 code revokes the capability and falls back once.
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"code":"timeline_unavailable"}"""))
        server.enqueue(ok(legacyContext))
        val afterOptOut = runBlocking { api.getMessageContext("s1", "m2") }
        assertEquals("/api/sessions/s1/timeline/query", nextRequest().path)
        assertEquals("/api/sessions/s1/messages/m2/context", nextRequest().requestUrl!!.encodedPath)
        assertEquals("m8", afterOptOut?.targetMessageId)
        assertEquals(false, api.supportsTimelineRange)

        // Permission errors never degrade to the legacy read.
        server.enqueue(MockResponse().setResponseCode(403).setBody("""{"error":"Forbidden"}"""))
        assertEquals(403, assertFailsWith<ApiError> { runBlocking { api.getMessageContext("s1", "m2") } }.status)
        assertEquals(6, server.requestCount)
    }

    @Test
    fun `timeline range permission and transport errors propagate without a fallback GET`() = runBlocking {
        val api = session.api
        // 401 is excluded: TokenAuthenticator answers it with a silent re-auth round trip.
        for (status in listOf(403, 404, 409)) {
            enableCapabilities("timelineRange")
            server.enqueue(MockResponse().setResponseCode(status).setBody("""{"error":"timeline_unavailable"}"""))
            assertEquals(
                status,
                assertFailsWith<ApiError> { api.getMessages("s1", MessagesQuery.Before(beforeAt = 1000, beforeSeq = 5, limit = 50)) }.status,
            )
            val request = nextRequest()
            assertEquals("/api/sessions/s1/timeline/query", request.path)
            assertEquals(true, api.supportsTimelineRange)
        }
    }

    @Test
    fun `an explicit 409 timeline_unavailable revokes the range capability and falls back once`() = runBlocking {
        val api = session.api
        enableCapabilities("timelineRange")
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"code":"timeline_unavailable"}"""))
        server.enqueue(ok(legacyGetPage))
        val response = runBlocking {
            api.getMessages("s1", MessagesQuery.Before(beforeAt = 1000, beforeSeq = 5, limit = 50))
        }
        assertEquals("/api/sessions/s1/timeline/query", nextRequest().path)
        assertEquals("/api/sessions/s1/messages", nextRequest().requestUrl!!.encodedPath)
        assertEquals("m9", response.messages.single().id)
        assertEquals(false, api.supportsTimelineRange)

        // After the revocation the next read is the plain GET, no extra POST.
        server.enqueue(ok(legacyGetPage))
        runBlocking { api.getMessages("s1", MessagesQuery.Before(beforeAt = 1000, beforeSeq = 5, limit = 50)) }
        assertEquals("/api/sessions/s1/messages", nextRequest().requestUrl!!.encodedPath)
        assertEquals(4, server.requestCount)
    }

    private val previewBatchResponse = """
        {"contract":1,"items":[
          {"sessionId":"s1","status":"changed","next":"tok_2",
           "data":{"messages":[{"id":"m1","seq":1,"createdAt":1000,
               "content":{"role":"user","content":{"type":"text","text":"hi"}},"rowHash":"h1"}],
             "page":{"direction":"latest","limit":20,"epoch":3,"reset":false,
               "nextBeforeSeq":1,"nextBeforeAt":900,"nextAfterSeq":null,"nextAfterAt":null,
               "snapshotHeadSeq":10,"snapshotHeadAt":5000,"hasMore":false}}},
          {"sessionId":"s2","status":"hit","next":"tok_3"},
          {"sessionId":"s3","status":"unavailable"},
          {"sessionId":"s4","status":"deferred"}]}
    """.trimIndent()

    @Test
    fun `preview batch round-trips the request contract and decodes all four statuses`() = runBlocking {
        val api = session.api
        enableCapabilities("previewBatch")
        server.enqueue(ok(previewBatchResponse))
        val response = api.previewSessions(
            listOf(
                PreviewBatchQuery.Item(sessionId = "s1"),
                PreviewBatchQuery.Item(sessionId = "s2", base = "tok_1"),
                PreviewBatchQuery.Item(sessionId = "s3"),
                PreviewBatchQuery.Item(sessionId = "s4", base = "tok_9"),
            ),
            maxBytes = 8192,
        )
        val post = nextRequest()
        assertEquals(2, server.requestCount)
        assertEquals("POST", post.method)
        assertEquals("/api/sessions/previews", post.path)
        assertEquals("Bearer $jwt", post.getHeader("Authorization"))
        assertEquals(
            """{"contract":1,"items":[{"sessionId":"s1"},{"sessionId":"s2","base":"tok_1"},""" +
                """{"sessionId":"s3"},{"sessionId":"s4","base":"tok_9"}],"maxBytes":8192}""",
            post.body.readUtf8(),
        )
        val items = response?.items ?: error("preview response expected")
        assertEquals(4, items.size)
        val changed = items[0] as PreviewBatchItem.Changed
        assertEquals("tok_2", changed.next)
        assertEquals(20, changed.data.page.limit)
        assertEquals("latest", changed.data.page.direction)
        assertEquals(null, changed.data.page.readThroughRevision)
        assertEquals(null, changed.data.page.rowHashes)
        assertEquals("h1", changed.data.messages.single().rowHash)
        assertEquals("tok_3", (items[1] as PreviewBatchItem.Hit).next)
        assertTrue(items[2] is PreviewBatchItem.Unavailable)
        assertTrue(items[3] is PreviewBatchItem.Deferred)
    }

    @Test
    fun `preview batch is strictly validated and never silently repaired`() = runBlocking {
        val api = session.api
        // Capability off: no request at all.
        assertEquals(null, api.previewSessions(listOf(PreviewBatchQuery.Item("s1"))))
        assertEquals(0, server.requestCount)

        enableCapabilities("previewBatch")
        // Too many items, duplicates, inexpressible keys, bad tokens and out-of-range
        // maxBytes all throw before any byte hits the network.
        val tooMany = (1..9).map { PreviewBatchQuery.Item("s$it") }
        assertFailsWith<IllegalArgumentException> { api.previewSessions(tooMany) }
        assertFailsWith<IllegalArgumentException> {
            api.previewSessions(listOf(PreviewBatchQuery.Item("s1"), PreviewBatchQuery.Item("s1")))
        }
        assertFailsWith<IllegalArgumentException> { api.previewSessions(listOf(PreviewBatchQuery.Item("s/x"))) }
        assertFailsWith<IllegalArgumentException> { api.previewSessions(listOf(PreviewBatchQuery.Item("s1", base = "bad token"))) }
        assertFailsWith<IllegalArgumentException> { api.previewSessions(listOf(PreviewBatchQuery.Item("s1")), maxBytes = 100) }
        assertFailsWith<IllegalArgumentException> { api.previewSessions(listOf(PreviewBatchQuery.Item("s1")), maxBytes = 300000) }
        assertFailsWith<IllegalArgumentException> { api.previewSessions(emptyList()) }
        assertEquals(1, server.requestCount) // only /health
    }

    @Test
    fun `untrusted or opted-out preview answers return null`() = runBlocking {
        val api = session.api
        enableCapabilities("previewBatch")
        val request = listOf(
            PreviewBatchQuery.Item("s1"),
            PreviewBatchQuery.Item("s2", base = "tok_1"),
            PreviewBatchQuery.Item("s3"),
            PreviewBatchQuery.Item("s4", base = "tok_9"),
        )

        val invalidAnswers = listOf(
            // Session echo must match the request exactly.
            previewBatchResponse.replace(
                "{\"sessionId\":\"s1\",\"status\":\"changed\"",
                "{\"sessionId\":\"s9\",\"status\":\"changed\"",
            ),
            // Item count and order must match the request.
            previewBatchResponse.replace(
                """{"sessionId":"s4","status":"deferred"}]}""",
                """{"sessionId":"s4","status":"deferred"},{"sessionId":"s5","status":"unavailable"}]}""",
            ),
            // The fixed preview width is 20 rows.
            previewBatchResponse.replace(""""limit":20,""", """"limit":19,"""),
            // The preview page never carries the manifest.
            previewBatchResponse.replace(""""hasMore":false}}}""", """"hasMore":false,"rowHashes":[{"id":"m1","hash":"h1"}]}}}"""),
            // A changed row always carries its row hash.
            previewBatchResponse.replace(",\"rowHash\":\"h1\"", ""),
        )
        for (body in invalidAnswers) {
            server.enqueue(ok(body))
            assertEquals(null, api.previewSessions(request))
            nextRequest()
        }

        // A hit answers a base the caller actually sent.
        server.enqueue(ok(previewBatchResponse))
        assertEquals(
            null,
            api.previewSessions(listOf(PreviewBatchQuery.Item("s1"), PreviewBatchQuery.Item("s2"))),
        )
        nextRequest()

        // Permission errors propagate.
        server.enqueue(MockResponse().setResponseCode(403).setBody("""{"error":"Forbidden"}"""))
        assertEquals(403, assertFailsWith<ApiError> { api.previewSessions(request) }.status)

        // Explicit opt-out revokes the capability.
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"code":"timeline_unavailable"}"""))
        assertEquals(null, api.previewSessions(request))
        nextRequest()
        assertEquals(false, api.supportsPreviewBatch)
    }

    @Test
    fun `sync check round-trips the request contract and decodes the five statuses`() = runBlocking {
        val api = session.api
        // Capability off: no request, no answer.
        assertEquals(null, api.syncCheck(listOf(ChangeCheckQuery.Item("s1", "view"))))
        assertEquals(0, server.requestCount)

        enableCapabilities("changeCheck")
        server.enqueue(
            ok(
                """{"contract":1,"items":[{"sessionId":"s1","status":"unchanged"},
                    {"sessionId":"s2","status":"changed"},{"sessionId":"s3","status":"reset"},
                    {"sessionId":"s4","status":"unavailable"},{"sessionId":"s5","status":"deferred"}]}""",
            ),
        )
        val response = api.syncCheck(
            listOf(
                ChangeCheckQuery.Item("s1", "view1"),
                ChangeCheckQuery.Item("s2", "view2"),
                ChangeCheckQuery.Item("s3", "view3"),
                ChangeCheckQuery.Item("s4", "view4"),
                ChangeCheckQuery.Item("s5", "view5"),
            ),
        )
        val post = nextRequest()
        assertEquals(2, server.requestCount)
        assertEquals("POST", post.method)
        assertEquals("/api/sync/check", post.path)
        assertEquals("Bearer $jwt", post.getHeader("Authorization"))
        assertEquals(
            """{"contract":1,"items":[{"sessionId":"s1","base":"view1"},{"sessionId":"s2","base":"view2"},""" +
                """{"sessionId":"s3","base":"view3"},{"sessionId":"s4","base":"view4"},""" +
                """{"sessionId":"s5","base":"view5"}]}""",
            post.body.readUtf8(),
        )
        val items = response?.items ?: error("sync check response expected")
        assertEquals(
            listOf(
                ChangeCheckStatus.UNCHANGED,
                ChangeCheckStatus.CHANGED,
                ChangeCheckStatus.RESET,
                ChangeCheckStatus.UNAVAILABLE,
                ChangeCheckStatus.DEFERRED,
            ),
            items.map { it.status },
        )

        // Unknown status strings make the whole answer untrusted.
        server.enqueue(ok("""{"contract":1,"items":[{"sessionId":"s1","status":"flapped"}]}"""))
        assertEquals(null, api.syncCheck(listOf(ChangeCheckQuery.Item("s1", "view1"))))
        nextRequest()

        // Echo order must match.
        server.enqueue(ok("""{"contract":1,"items":[{"sessionId":"s9","status":"unchanged"}]}"""))
        assertEquals(null, api.syncCheck(listOf(ChangeCheckQuery.Item("s1", "view1"))))
        nextRequest()

        // Permission errors propagate, then the opt-out revokes.
        server.enqueue(MockResponse().setResponseCode(403).setBody("""{"error":"Forbidden"}"""))
        assertEquals(403, assertFailsWith<ApiError> { api.syncCheck(listOf(ChangeCheckQuery.Item("s1", "view1"))) }.status)
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"code":"timeline_unavailable"}"""))
        assertEquals(null, api.syncCheck(listOf(ChangeCheckQuery.Item("s1", "view1"))))
        nextRequest()
        assertEquals(false, api.supportsChangeCheck)
    }

    @Test
    fun `sync check input is strictly validated before any network activity`() = runBlocking {
        val api = session.api
        enableCapabilities("changeCheck")
        assertFailsWith<IllegalArgumentException> { api.syncCheck(emptyList()) }
        assertFailsWith<IllegalArgumentException> {
            api.syncCheck((1..9).map { ChangeCheckQuery.Item("s$it", "view") })
        }
        assertFailsWith<IllegalArgumentException> {
            api.syncCheck(listOf(ChangeCheckQuery.Item("s1", "view"), ChangeCheckQuery.Item("s1", "view")))
        }
        assertFailsWith<IllegalArgumentException> { api.syncCheck(listOf(ChangeCheckQuery.Item("s/x", "view"))) }
        assertFailsWith<IllegalArgumentException> { api.syncCheck(listOf(ChangeCheckQuery.Item("s1", "bad token"))) }
        assertEquals(1, server.requestCount) // only /health
    }
}
