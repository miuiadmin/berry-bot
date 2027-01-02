@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.berry.data.compat

import app.berry.protocol.wire.BerryJson
import app.berry.protocol.wire.Machine
import app.berry.protocol.wire.MachineListDirectoryResponse
import app.berry.protocol.wire.AgentAvailabilityResponse
import app.berry.protocol.wire.MachinesResponse
import app.berry.protocol.wire.MessageContextResponse
import app.berry.protocol.wire.MessagesResponse
import app.berry.protocol.wire.SessionReadStateResponse
import app.berry.protocol.wire.SkillsResponse
import app.berry.protocol.wire.SlashCommandsResponse
import app.berry.protocol.wire.SyncEvent
import app.berry.protocol.wire.ClaudeModelsResponse
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/** JVM tests for [LegacyCompatRouter] over a fake [CompatHost] (no hub, no Rust core). */
class LegacyCompatRouterTest {
    private class FakeHost(
        var v1Handler: (method: String, path: String, query: Map<String, String?>, body: String?) -> String,
    ) : CompatHost {
        data class Call(val method: String, val path: String, val query: Map<String, String?>, val body: String?)

        val calls = ArrayList<Call>()
        val published = ArrayList<Pair<String, SyncEvent>>()
        var views = HashMap<String, String>()
        var namespace: String? = null
        var onlineIds: Set<String>? = null
        val dtos = HashMap<String, JsonObject>()
        var visibility: Boolean? = null

        override suspend fun v1(
            method: String,
            path: String,
            query: Map<String, String?>,
            body: String?,
            tier: CompatTimeout,
        ): String {
            calls.add(Call(method, path, query, body))
            return v1Handler(method, path, query, body)
        }

        override suspend fun viewJson(sessionId: String): String? = views[sessionId]

        override fun publish(sessionId: String, event: SyncEvent) {
            published.add(sessionId to event)
        }

        override fun setVisibility(visible: Boolean) {
            this.visibility = visible
        }

        override fun now(): Long = 20_000L

        override fun namespace(): String? = namespace

        override fun appVersion(): String = "0.2.87"

        override fun cachedOnlineMachineIds(): Set<String>? = onlineIds

        override fun rememberOnlineMachineIds(ids: Set<String>?) {
            onlineIds = ids
        }

        override fun rememberSessionDto(sessionId: String, dto: JsonObject) {
            dtos[sessionId] = dto
        }

        override fun cachedSessionDto(sessionId: String): JsonObject? = dtos[sessionId]
    }

    private val router = LegacyCompatRouter()

    private suspend fun call(
        host: FakeHost,
        method: String,
        path: String,
        query: Map<String, String> = emptyMap(),
        body: String? = null,
    ): CompatResponse {
        val segments = path.trim('/').split('/')
        return router.handle(host, method, segments, query, body)
    }

    private fun dtoJson(id: String = "s1", extra: String = ""): String =
        """{"id":"$id","namespace":"default","epoch":3,"lastSeq":10,"title":"Chat","status":"active",""" +
            """"createdAt":1000,"updatedAt":2000,"lastEventAt":2000,"metadata":{"path":"/w","host":"m1","flavor":"claude"}""" +
            """$extra}"""

    @Test
    fun unmatchedLegacyRouteAnswers501CoreRouteUnmapped() = runBlocking {
        val host = FakeHost { _, _, _, _ -> "{}" }
        val response = call(host, "GET", "/api/nope")
        assertEquals(501, response.status)
        val parsed = Json.parseToJsonElement(response.body).jsonObject
        assertEquals("core_route_unmapped", parsed.text("code"))
        assertTrue(host.calls.isEmpty())
    }

    @Test
    fun featuresProjectFromV1FeatureFlags() = runBlocking {
        val host = FakeHost { _, path, _, _ ->
            assertEquals("/api/v1/features", path)
            """{"features":[{"name":"githubProxy","enabled":true},{"name":"terminal","enabled":true}]}"""
        }
        val response = call(host, "GET", "/api/features")
        assertEquals(200, response.status)
        val parsed = Json.parseToJsonElement(response.body).jsonObject
        assertEquals(true, parsed.obj("githubPrAwareness")?.bool("enabled"))
        assertEquals(false, parsed.obj("inputTranslation")?.bool("available"))
        assertEquals(false, parsed.bool("telemetry"))
    }

    @Test
    fun hubSettingsOverlayReadsHubAndMapsPutOntoV1Whitelist() = runBlocking {
        val host = FakeHost { method, path, _, body ->
            assertEquals("/api/v1/hub/settings", path)
            if (method == "GET") {
                """{"settings":{},"peerSpawnDefaults":{"agent":"codex","permissionMode":"auto","models":{"codex":"gpt-5"}},""" +
                    """"telemetryEnabled":true,"featureFlags":{"disablePeerTools":true}}"""
            } else {
                val patch = Json.parseToJsonElement(body!!).jsonObject
                assertEquals(true, patch.bool("translateInputByDefault"))
                assertEquals(false, patch.bool("telemetryEnabled"))
                assertEquals(true, patch.bool("peerSpawnDefaults") == null)
                """{"settings":{},"updatedAt":1,"restricted":false}"""
            }
        }
        val get = Json.parseToJsonElement(call(host, "GET", "/api/hub-settings").body).jsonObject
        assertEquals(true, get.bool("disablePeerTools"))
        assertEquals(1L, get.long("telemetryLevel"))
        assertEquals("codex", get.obj("peerSpawnDefaults")?.text("agent"))
        val putBody = """{"translateInputByDefault":true,"telemetryLevel":0}"""
        val put = Json.parseToJsonElement(call(host, "PUT", "/api/hub-settings", body = putBody).body).jsonObject
        assertEquals(true, put.bool("translateInputByDefault"))
        assertEquals(0L, put.long("telemetryLevel"))
    }

    @Test
    fun getSessionProjectsDtoAndViewIntoLegacySession() = runBlocking {
        val host = FakeHost { method, path, _, _ ->
            assertEquals("GET", method)
            assertEquals("/api/v1/sessions/s1", path)
            """{"session":${dtoJson()}}"""
        }
        host.views["s1"] = """{"sessionId":"s1","epoch":3,"cursor":10,"lastSeq":10,"title":"Chat","state":"idle",""" +
            """"mode":{},"needsResync":false,"messages":[],"streams":[],"tools":[],"pendingPermissions":[],""" +
            """"questions":[],"plan":null,"goal":null,"goalCommands":[],"workflows":[],"background":[],"subagents":[],""" +
            """"usage":null,"usageRoundSummaries":[],"rateLimit":null,"activeTurn":null,"turns":[],"errors":[],""" +
            """"notices":[],"compactions":[],"prompts":[],"waiting":null,"images":[],"diffs":[],"status":null}"""
        val response = call(host, "GET", "/api/sessions/s1")
        val parsed = Json.parseToJsonElement(response.body).jsonObject
        val session = parsed.obj("session")!!
        assertEquals("s1", session.text("id"))
        assertEquals("/w", session.obj("metadata")?.text("path"))
        assertNotNull(host.dtos["s1"])
        Unit
    }

    @Test
    fun patchSessionMapsNameTitleLockAndTranslateInput() = runBlocking {
        val host = FakeHost { method, path, _, body ->
            assertEquals("PATCH", method)
            assertEquals("/api/v1/sessions/s1", path)
            val patch = Json.parseToJsonElement(body!!).jsonObject
            assertEquals("Renamed", patch.text("title"))
            assertEquals(true, patch.bool("titleLocked"))
            assertEquals(false, patch.obj("metadataPatch")?.bool("translateInput"))
            """{"session":${dtoJson()}}"""
        }
        val response = call(
            host,
            "PATCH",
            "/api/sessions/s1",
            body = """{"name":"  Renamed  ","titleLocked":true,"translateInput":false}""",
        )
        assertEquals(200, response.status)
    }

    @Test
    fun deleteSessionArchivesThenDeletesWhenNotArchived() = runBlocking {
        lateinit var host: FakeHost
        host = FakeHost { method, path, _, _ ->
            assertEquals("/api/v1/sessions/s1", path)
            if (method == "DELETE" && host.calls.count { it.method == "PATCH" } == 0) {
                throw app.berry.data.api.ApiError(409, "session_not_archived", """{"code":"session_not_archived","error":"not archived"}""")
            }
            if (method == "PATCH") {
                assertEquals("archived", Json.parseToJsonElement(host.calls.last().body!!).jsonObject.text("status"))
                return@FakeHost """{"session":${dtoJson()}}"""
            }
            """{}"""
        }
        val response = call(host, "DELETE", "/api/sessions/s1")
        assertEquals(200, response.status)
        val methods = host.calls.map { it.method }
        assertEquals(listOf("DELETE", "PATCH", "DELETE"), methods)
    }

    @Test
    fun readStateClampsToLastSeqAndReturnsContentRevision() = runBlocking {
        val host = FakeHost { method, path, _, body ->
            when {
                method == "GET" && path == "/api/v1/sessions/s1" -> """{"session":${dtoJson()}}"""
                method == "PUT" && path == "/api/v1/sessions/s1/read-state" -> {
                    val req = Json.parseToJsonElement(body!!).jsonObject
                    assertEquals("read", req.text("type"))
                    assertEquals(10L, req.long("readRevision"))
                    """{"lastReadSeq":10,"lastReadAt":1,"unreadCount":0,"manualUnread":false,"version":4}"""
                }
                else -> error("unexpected $method $path")
            }
        }
        val response = call(
            host,
            "PUT",
            "/api/sessions/s1/read-state",
            body = """{"type":"read","readRevision":50,"expectedVersion":4}""",
        )
        val parsed = BerryJson.decodeFromString<SessionReadStateResponse>(response.body)
        assertEquals(10L, parsed.readState.readRevision)
        assertEquals(4L, parsed.readState.version)
        assertEquals(false, parsed.readState.manualUnread)
    }

    @Test
    fun getMessagesBuildsLegacyPageFromTimelineWithToolAndReasoningRows() = runBlocking {
        val host = FakeHost { method, path, _, _ ->
            when {
                method == "GET" && path == "/api/v1/sessions/s1" -> """{"session":${dtoJson()}}"""
                method == "GET" && path == "/api/v1/sessions/s1/timeline" ->
                    """{"kind":"timeline","epoch":3,"rows":[""" +
                        """{"kind":"message","seq":4,"id":"m1","localId":null,"role":"user","content":{"type":"text","text":"hi"},"createdAt":1100,"invokedAt":1200,"deliveryState":"invoked"},""" +
                        """{"kind":"message","seq":5,"id":"m2","localId":null,"role":"assistant","content":{"type":"text","text":"hello"},"createdAt":1300,"invokedAt":null,"deliveryState":"invoked"},""" +
                        """{"kind":"toolCall","seq":6,"callId":"c1","startedAt":1400,"tool":{"callId":"c1","name":"Read","status":"completed","input":{"path":"a"}}},""" +
                        """{"kind":"toolResult","seq":7,"callId":"c1","completedAt":1500,"tool":{"callId":"c1","name":"Read","status":"completed","output":"ok"}},""" +
                        """{"kind":"reasoning","seq":8,"id":"r1","streamId":"r1","startedAt":1600,"settledAt":1650,"text":"hmm"},""" +
                        """{"kind":"notice","seq":9,"id":"notice:3:9","at":1700,"message":"turn waited"}""" +
                        """],"nextBefore":"3:4","hasMoreBefore":true,"head":{"seq":5,"at":1300},"lastSeq":9,""" +
                        """"lastEventAt":1700,"transcriptSeq":9}"""
                else -> error("unexpected $method $path")
            }
        }
        val response = call(host, "GET", "/api/sessions/s1/messages", mapOf("limit" to "20"))
        val decoded = BerryJson.decodeFromString<MessagesResponse>(response.body)
        val ids = decoded.messages.map { it.id }
        assertTrue(ids.containsAll(listOf("m1", "m2", "tool-call:c1", "tool-result:c1", "live-stream:r1", "notice:3:9")))
        val page = decoded.page
        assertEquals("latest", page.direction)
        assertEquals(3L, page.epoch)
        assertEquals(4L, page.nextBeforeSeq)
        assertTrue(page.hasMore)
        assertEquals(9L, page.readThroughRevision)
        assertEquals(9L, page.snapshotHeadSeq)
        // Tool call row carries the legacy output envelope tool_use block.
        val toolRow = decoded.messages.first { it.id == "tool-call:c1" }
        assertTrue(toolRow.content.toString().contains("tool_use"))
    }

    @Test
    fun sendMessageMapsToV1PromptAndPublishesMessagesConsumedWhenDispatched() = runBlocking {
        val host = FakeHost { method, path, _, body ->
            assertEquals("POST", method)
            assertEquals("/api/v1/sessions/s1/prompt", path)
            val req = Json.parseToJsonElement(body!!).jsonObject
            assertEquals("hi there", req.text("prompt"))
            assertEquals("l1", req.text("clientMessageId"))
            val att = req.array("attachments")!!.first() as JsonObject
            assertEquals("file_abc123", att.text("fileId"))
            assertEquals("image/png", att.text("mime"))
            """{"commandId":"cmd_1","state":"dispatched","error":null}"""
        }
        val response = call(
            host,
            "POST",
            "/api/sessions/s1/messages",
            body = """{"text":"hi there","localId":"l1","attachments":[{"id":"local","filename":"a.png","mimeType":"image/png","size":12,"path":"file_abc123"}]}""",
        )
        assertEquals(200, response.status)
        val published = host.published.single()
        assertEquals("s1", published.first)
        val event = published.second as SyncEvent.MessagesConsumed
        assertEquals(listOf("l1"), event.localIds)
        assertEquals(20_000L, event.invokedAt)
    }

    @Test
    fun queuedStateMapsQueueAndMessageStates() = runBlocking {
        val host = FakeHost { method, path, _, _ ->
            when {
                method == "GET" && path == "/api/v1/sessions/s1/queue" -> """{"items":[{"clientMessageId":"q1"}]}"""
                method == "POST" && path == "/api/v1/sessions/s1/messages/states" ->
                    """{"states":[{"localId":"q1","createdAt":1,"invokedAt":null,"deliveryState":"queued"},""" +
                        """{"localId":"d1","createdAt":2,"invokedAt":null,"deliveryState":"dispatching"},""" +
                        """{"localId":"i1","createdAt":3,"invokedAt":99,"deliveryState":"invoked"},""" +
                        """{"localId":"c1","createdAt":4,"invokedAt":null,"deliveryState":"cancelled"}]}"""
                else -> error("unexpected $method $path")
            }
        }
        val response = call(host, "POST", "/api/sessions/s1/messages/queued-state", body = """{"localIds":["q1","d1","i1","c1","x1"]}""")
        val parsed = Json.parseToJsonElement(response.body).jsonObject
        assertEquals("q1", parsed.stringList("queuedLocalIds").single())
        assertEquals(setOf("d1"), parsed.stringList("indeterminateLocalIds").toSet())
        assertEquals(listOf("d1"), parsed.stringList("dispatchingLocalIds"))
        assertEquals(listOf("c1"), parsed.stringList("cancelledBeforeArrivalLocalIds"))
        val invoked = parsed.objects("invokedLocalMessages").single()
        assertEquals("i1", invoked.text("localId"))
        assertEquals(99L, invoked.long("invokedAt"))
    }

    @Test
    fun verifyDeliveryAndDeleteMessageAndContextMapToLegacyShapes() = runBlocking {
        lateinit var host: FakeHost
        host = FakeHost { method, path, _, _ ->
            when {
                path == "/api/v1/sessions/s1/messages/states" ->
                    """{"states":[{"localId":"a","createdAt":1,"invokedAt":null,"deliveryState":"queued"},""" +
                        """{"localId":"b","createdAt":2,"invokedAt":5,"deliveryState":"invoked"}]}"""
                method == "GET" && path == "/api/v1/sessions/s1" -> """{"session":${dtoJson()}}"""
                method == "GET" && path == "/api/v1/sessions/s1/messages/m1/context" ->
                    """{"sessionId":"s1","targetMessageId":"m1","targetSeq":4,"targetIndex":0,"beforeSeq":4,"afterSeq":4,""" +
                        """"messages":[{"id":"m1","sessionId":"s1","seq":4,"localId":null,"role":"user","content":{"type":"text","text":"hi"},"createdAt":1100,"invokedAt":1200,"deliveryState":"invoked"}]}"""
                method == "GET" && path == "/api/v1/sessions/s1/messages" ->
                    """{"messages":[{"id":"m1","sessionId":"s1","seq":4,"localId":null,"role":"user","content":{"type":"text","text":"hi"},"createdAt":1100,"invokedAt":1200,"deliveryState":"invoked"}]}"""
                method == "DELETE" && path == "/api/v1/sessions/s1/messages/m1" ->
                    """{"deletedMessageIds":["m1"],"deletedCount":1,"expandedReason":null}"""
                else -> error("unexpected $method $path")
            }
        }
        val verified = Json.parseToJsonElement(
            call(host, "POST", "/api/sessions/s1/messages/verify-delivery", body = """{"sid":"s1","localIds":["a","b","c"]}""").body,
        ).jsonObject
        val verdicts = verified.objects("verdicts")
        assertEquals("held", verdicts.first { it.text("localId") == "a" }.text("state"))
        assertEquals("invoked", verdicts.first { it.text("localId") == "b" }.text("state"))
        assertEquals("absent", verdicts.first { it.text("localId") == "c" }.text("state"))

        val context = BerryJson.decodeFromString<MessageContextResponse>(
            call(host, "GET", "/api/sessions/s1/messages/m1/context").body,
        )
        assertEquals("m1", context.targetMessageId)
        assertEquals(1, context.messages.size)
        assertEquals(4L, context.page.nextBeforeSeq)

        val dryRun = Json.parseToJsonElement(
            call(host, "POST", "/api/sessions/s1/messages/m1/delete", body = """{"mode":"message","dryRun":true,"expectedEpoch":3}""").body,
        ).jsonObject
        assertEquals(true, dryRun.bool("ok"))
        assertEquals(listOf("m1"), dryRun.stringList("deletedMessageIds"))
        assertEquals(3L, dryRun.long("epoch"))

        val real = Json.parseToJsonElement(
            call(host, "POST", "/api/sessions/s1/messages/m1/delete", body = """{"mode":"message","expectedEpoch":3}""").body,
        ).jsonObject
        assertEquals(1L, real.long("deletedCount"))
        val deleteCall = host.calls.last { it.method == "DELETE" }
        assertEquals("3", deleteCall.query["expectedEpoch"])
    }

    @Test
    fun modelCatalogStatusMapsBrokenAndForwardsCatalogWrites() = runBlocking {
        val host = FakeHost { method, path, query, body ->
            when {
                method == "GET" && path == "/api/v1/model-catalog" ->
                    """{"disabled":false,"broken":"migration failed: x","unreadable":false,"catalog":{"revision":1,"updatedAt":2,"sources":[],"models":[]},"machines":[]}"""
                method == "GET" && path == "/api/v1/model-catalog/calls" -> {
                    assertEquals("m-1", query["machineId"])
                    """{"calls":[],"retainedDays":7}"""
                }
                method == "PATCH" && path == "/api/v1/model-catalog/sources/src_1" -> {
                    val req = Json.parseToJsonElement(body!!).jsonObject
                    assertEquals("New", req.text("name"))
                    """{"disabled":false,"catalog":null,"machines":[]}"""
                }
                method == "POST" && path == "/api/v1/model-catalog/models/shown" -> {
                    val req = Json.parseToJsonElement(body!!).jsonObject
                    assertEquals(false, req.bool("shown"))
                    assertEquals("m_1", req.stringList("ids").single())
                    """{"disabled":false,"catalog":null,"machines":[]}"""
                }
                method == "POST" && path == "/api/v1/model-catalog/machines/mach_1/probe" -> """{"disabled":false,"catalog":null,"machines":[]}"""
                method == "DELETE" && path == "/api/v1/model-catalog/machines/mach_1" -> """{"disabled":false,"catalog":null,"machines":[]}"""
                else -> error("unexpected $method $path")
            }
        }
        val status = Json.parseToJsonElement(call(host, "GET", "/api/model-catalog").body).jsonObject
        assertEquals("migration-failed", status.text("broken"))
        assertEquals("migration failed: x", status.text("brokenReason"))
        val calls = Json.parseToJsonElement(
            call(host, "GET", "/api/model-catalog/calls", mapOf("machineId" to "m-1")).body,
        ).jsonObject
        assertEquals(7L, calls.long("retainedDays"))
        val patched = Json.parseToJsonElement(
            call(host, "PATCH", "/api/model-catalog/sources/src_1", body = """{"name":"New"}""").body,
        ).jsonObject
        assertEquals(false, patched.bool("disabled"))
        assertEquals(200, call(host, "POST", "/api/model-catalog/models/shown", body = """{"ids":["m_1"],"shown":false}""").status)
        assertEquals(200, call(host, "POST", "/api/model-catalog/machines/mach_1/probe").status)
        assertEquals(200, call(host, "DELETE", "/api/model-catalog/machines/mach_1").status)
    }

    @Test
    fun flavorModelsProjectV1CatalogForClaudeAndCodex() = runBlocking {
        val host = FakeHost { _, path, query, _ ->
            assertEquals("/api/v1/models", path)
            assertEquals("claude", query["agent"])
            assertEquals("s1", query["session"])
            """{"models":[{"id":"sonnet","name":"Sonnet","reasoningEffortOptions":["low","high"],"available":true,"isCurrent":true,"sourceName":"gw"}],""" +
                """"updatedAt":123,"currentEffortId":"high"}"""
        }
        val response = call(host, "GET", "/api/sessions/s1/claude-models")
        val decoded = BerryJson.decodeFromString<ClaudeModelsResponse>(response.body)
        assertEquals(true, decoded.success)
        assertEquals(1, decoded.availableModels!!.size)
        assertEquals("sonnet", decoded.availableModels!!.first().value)
        assertEquals(listOf("low", "high"), decoded.availableModels!!.first().effortLevels)
        assertEquals(123L, decoded.catalogRevision)
    }

    @Test
    fun machinesProjectToLegacyMachineShape() = runBlocking {
        val machineJson = """{"id":"m1","namespace":"default","onlineState":"online","platform":"darwin",""" +
            """"createdAt":10,"updatedAt":20,"lastSeenAt":30,"runnerVersion":"0.2.87",""" +
            """"capabilities":{"buildLabel":"abc12345","cliVersion":"0.2.87","pid":42,"agents":["claude","codex"],""" +
            """"hostHealth":{"collectedAt":42,"cpuCount":8,"cpuPercent":18.5,"diskUsedBytes":10,"diskTotalBytes":100}},""" +
            """"health":{"collectedAt":42,"cpuCount":8,"cpuPercent":18.5,"diskUsedBytes":10,"diskTotalBytes":100},""" +
            """"runnerBuild":{"id":"b1","platform":"darwin-arm64","version":"0.2.87","sha256":"abc12345deadbeef"},""" +
            """"slot":"b","generation":2,"role":"active","lease":{"inFlight":2,"leaseExpiresAt":181},""" +
            """"draining":true,"drainingUntil":999}"""
        val host = FakeHost { _, path, _, _ ->
            when (path) {
                "/api/v1/machines" -> """{"machines":[$machineJson]}"""
                "/api/v1/machines/m1" -> """{"machine":$machineJson}"""
                else -> error("unexpected $path")
            }
        }
        val response = call(host, "GET", "/api/machines")
        val decoded = BerryJson.decodeFromString<MachinesResponse>(response.body)
        val machine: Machine = decoded.machines.single()
        assertEquals("m1", machine.id)
        assertEquals(true, machine.active)
        assertEquals("running", machine.runnerState?.status)
        assertEquals("0.2.87", machine.metadata?.happyCliVersion)
        assertEquals("m1", machine.metadata?.host)
        assertEquals(42L, machine.health?.collectedAt)
        assertEquals(18.5, machine.health?.cpuPercent)
        assertEquals("b1", machine.runnerBuild?.id)
        assertEquals("abc12345deadbeef", machine.runnerBuild?.sha256)
        assertEquals(2, machine.lease?.inFlight)
        assertEquals(181L, machine.lease?.leaseExpiresAt)
        assertEquals(true, machine.draining)
        assertEquals(999L, machine.drainingUntil)
        assertEquals("b", machine.metadata?.slot)
        assertEquals(2L, machine.metadata?.generation)
        assertEquals("active", machine.metadata?.role)
        assertEquals("abc12345", machine.metadata?.runnerBuild)
        assertEquals(setOf("m1"), host.onlineIds)
        // availability falls back to advertised agents
        val availability = call(host, "GET", "/api/machines/m1/agent-availability")
        val decodedAvail = BerryJson.decodeFromString<AgentAvailabilityResponse>(availability.body)
        assertEquals(listOf("claude", "codex"), decodedAvail.agents.map { it.agent })
    }

    @Test
    fun tasksRoundTripLegacyItemsObjects() = runBlocking {
        val host = FakeHost { method, path, _, body ->
            when {
                method == "GET" && path == "/api/v1/sessions/s1/tasks" ->
                    """{"tasks":[{"id":"t1","kind":"queue","state":"active","items":["one","two"],"maxRuns":null},{"id":"t2","kind":"loop","state":"paused","items":["x"],"maxRuns":5}]}"""
                method == "POST" && path == "/api/v1/sessions/s1/tasks" -> {
                    val req = Json.parseToJsonElement(body!!).jsonObject
                    assertEquals(listOf("hello", "world"), req.array("items")?.map { (it as JsonPrimitive).content })
                    """{"task":{"id":"t3","kind":"queue","state":"active","items":["hello"]}}"""
                }
                else -> error("unexpected $method $path")
            }
        }
        val list = Json.parseToJsonElement(call(host, "GET", "/api/sessions/s1/tasks").body).jsonObject
        val tasks = list.objects("tasks")
        val t1 = tasks.first { it.text("id") == "t1" }
        assertEquals(2L, t1.long("totalRuns"))
        assertEquals("one", t1.objects("items").first().text("text"))
        val t2 = tasks.first { it.text("id") == "t2" }
        assertEquals(5L, t2.long("totalRuns"))
        val created = Json.parseToJsonElement(
            call(host, "POST", "/api/sessions/s1/tasks", body = """{"kind":"queue","items":[{"text":"hello"},{"text":"world"}]}""").body,
        ).jsonObject
        assertEquals("t3", created.obj("task")?.text("id"))
    }

    @Test
    fun searchSkillsSlashCommandsAndMachineDirectoryMap() = runBlocking {
        val host = FakeHost { method, path, query, _ ->
            when {
                path == "/api/v1/search" -> """{"messages":[{"sessionId":"s1","messageId":"m1","role":"user","seq":4,"createdAt":1100,"snippet":"hi …"}]}"""
                path == "/api/v1/sessions" -> """{"sessions":[${dtoJson()}]}"""
                path == "/api/v1/sessions/s1" && method == "GET" -> """{"session":${dtoJson()}}"""
                path == "/api/v1/sessions/s1/skills" -> """{"skills":[{"name":"deploy","description":"Deploy it"}]}"""
                path == "/api/v1/sessions/s1/slash-commands" -> """{"commands":[{"name":"compact","description":"Compact","source":"user"}]}"""
                path == "/api/v1/machines/m1/directory" -> """{"entries":[{"name":".git","isDir":true},{"name":"src","isDir":true},{"name":"a.txt","isDir":false,"size":3,"modifiedAt":9}]}"""
                query["path"] == "~" || query["path"] == null -> error("unexpected path query ${query["path"]}")
                else -> error("unexpected $method $path")
            }
        }
        val search = Json.parseToJsonElement(
            call(host, "POST", "/api/sessions/content-search", body = """{"query":"hi","limit":10,"sessionIds":["s1"]}""").body,
        ).jsonObject
        val result = search.objects("results").single()
        assertEquals("s1", result.obj("session")?.text("id"))
        assertTrue(result.obj("match")?.bool("truncated") == true)

        val skills = BerryJson.decodeFromString<SkillsResponse>(call(host, "GET", "/api/sessions/s1/skills").body)
        assertEquals("deploy", skills.skills?.single()?.name)
        val commands = BerryJson.decodeFromString<SlashCommandsResponse>(call(host, "GET", "/api/sessions/s1/slash-commands").body)
        assertEquals("compact", commands.commands?.single()?.name)

        val directory = BerryJson.decodeFromString<MachineListDirectoryResponse>(
            call(host, "POST", "/api/machines/m1/list-directory", body = """{"path":"~","includeHidden":false}""").body,
        )
        assertEquals(listOf("src", "a.txt"), directory.entries?.map { it.name })
        assertFalse(directory.entries!!.any { it.name == ".git" })
    }
}
