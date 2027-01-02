package app.berry.data.core

import app.berry.data.store.SessionListRefreshState
import app.berry.uniffi.BerryCoreNotification
import app.berry.uniffi.CoreSessionSource
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * JVM tests for [CoreSessionStore] over a fake [CoreSessionSource] (no Rust
 * core required): refresh/projection, core-notification driven updates,
 * detail loading through the light snapshot, and the v1 PATCH/DELETE mapping.
 */
class CoreSessionStoreTest {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    @After
    fun tearDown() {
        scope.cancel()
    }

    private fun obj(text: String): JsonObject = Json.parseToJsonElement(text).jsonObject

    private class FakeCoreSource : CoreSessionSource {
        override val notifications = MutableSharedFlow<BerryCoreNotification>(extraBufferCapacity = 32)

        /** Waits until the store's notification collector is attached (a zero-replay flow drops early emits). */
        suspend fun awaitCollector() {
            notifications.subscriptionCount.first { it > 0 }
        }

        val dtos = LinkedHashMap<String, JsonObject>()
        val views = LinkedHashMap<String, JsonObject>()
        val patches = ArrayList<Triple<String, String, JsonObject>>()
        val deletes = ArrayList<String>()
        var snapshotCalls = 0
        var titleSuggestion = "Suggested title"

        override suspend fun listSessionsFilteredJson(queryJson: String): String {
            assertEquals("""{"limit":500,"archived":"all"}""", queryJson)
            val sessions = dtos.values.joinToString(",") { it.toString() }
            return """{"notModified":false,"etag":"etag-1","data":{"sessions":[$sessions]}}"""
        }

        override suspend fun getSessionJson(id: String): String =
            dtos[id]?.toString() ?: throw IllegalStateException("no session $id")

        override suspend fun patchSessionJson(id: String, patchJson: String): String {
            val patch = Json.parseToJsonElement(patchJson).jsonObject
            patches.add(Triple(id, patchJson, patch))
            val current = dtos[id] ?: throw IllegalStateException("no session $id")
            val merged = LinkedHashMap<String, JsonElement>(current)
            patch["title"]?.let { title ->
                val text = title.jsonPrimitive.content.trim()
                merged["title"] = if (text.isEmpty()) kotlinx.serialization.json.JsonNull else JsonPrimitive(text)
                merged["titleLocked"] = JsonPrimitive(text.isNotEmpty())
            }
            patch["titleLocked"]?.let { merged["titleLocked"] = it }
            patch["status"]?.let { merged["status"] = it }
            patch["pinned"]?.let { merged["pinned"] = it }
            patch["metadataPatch"]?.let { metadataPatch ->
                val metadata = LinkedHashMap<String, JsonElement>(
                    (merged["metadata"] as? JsonObject) ?: JsonObject(emptyMap())
                )
                (metadataPatch as? JsonObject)?.forEach { (k, v) -> metadata[k] = v }
                merged["metadata"] = JsonObject(metadata)
            }
            merged["updatedAt"] = JsonPrimitive((merged["updatedAt"]?.jsonPrimitive?.content?.toLongOrNull() ?: 0L) + 1)
            val next = JsonObject(merged)
            dtos[id] = next
            return next.toString()
        }

        override suspend fun deleteSession(id: String) {
            val status = dtos[id]?.get("status")?.jsonPrimitive?.content
            if (status != "archived") {
                throw IllegalStateException(
                    "http 409 session_not_archived: only archived sessions can be deleted"
                )
            }
            deletes.add(id)
            dtos.remove(id)
        }

        override suspend fun suggestSessionTitle(id: String): String = titleSuggestion

        override suspend fun listMachinesJson(): String =
            """{"machines":[{"id":"m1","namespace":"work","onlineState":"online"},{"id":"m2","namespace":"work","onlineState":"offline"}]}"""

        override suspend fun snapshotJson(): String = "{}"

        override suspend fun sessionViewJson(sessionId: String): String? = views[sessionId]?.toString()

        override suspend fun syncFromSnapshotLightJson(sessionId: String): String {
            snapshotCalls += 1
            val dto = dtos[sessionId] ?: throw IllegalStateException("no session $sessionId")
            return buildJsonObject {
                put("session", dto)
                put("cursor", buildJsonObject { put("epoch", 1); put("seq", 10) })
                put("recentEvents", Json.parseToJsonElement("[]"))
                put("changes", Json.parseToJsonElement("[]"))
                put("applied", 0)
            }.toString()
        }
    }

    private fun baseDto(id: String, title: String? = "Session $id"): JsonObject = buildJsonObject {
        put("id", id)
        put("namespace", "work")
        put("machineId", "m1")
        put("agent", "codex")
        put("model", "gpt-x")
        put("cwd", "/repo")
        put("status", "active")
        if (title != null) put("title", title)
        put("titleLocked", false)
        put("pinned", false)
        put("epoch", 1)
        put("lastSeq", 10)
        put("createdAt", 500)
        put("updatedAt", 1400)
        put("lastEventAt", 1500)
        put("lastUserMessageAt", 1300)
        put("metadata", buildJsonObject { put("host", "box"); put("flavor", "codex") })
        put("metadataVersion", 1400)
    }

    private fun viewJson(sessionId: String, extra: String = ""): JsonObject = obj(
        """{"sessionId":"$sessionId","epoch":1,"lastSeq":10,"title":"Session $sessionId","state":"running","needsResync":false,"messages":[],"streams":[],"tools":[],"pendingPermissions":[],"questions":[],"background":[],"activeTurn":{"turnId":"turn1","startedAt":1200,"status":"running"},$extra"prompts":[]}"""
    )

    private fun fixture(vararg ids: String): FakeCoreSource {
        val fake = FakeCoreSource()
        for (id in ids) fake.dtos[id] = baseDto(id)
        return fake
    }

    @Test
    fun refreshProjectsSessionsWithViewsAndSortsByRecency() = runBlocking {
        val fake = fixture("s1", "s2")
        fake.views["s1"] = viewJson("s1")
        fake.dtos["s2"] = obj(
            """{"id":"s2","namespace":"work","machineId":"m1","agent":"claude","cwd":"/repo","status":"active","pinned":false,"epoch":1,"lastSeq":3,"createdAt":100,"updatedAt":200,"lastUserMessageAt":200,"metadata":{"host":"box","flavor":"claude"}}"""
        )
        val store = CoreSessionStore(fake, scope)
        store.refresh()

        assertEquals(SessionListRefreshState.READY, store.listRefreshState.value)
        val sessions = store.sessions.value
        assertEquals(listOf("s1", "s2"), sessions.map { it.id })
        val s1 = sessions[0]
        assertTrue(s1.active)
        assertTrue(s1.thinking)
        assertEquals(1200, s1.activeAt)
        assertEquals(1500, s1.updatedAt)
        assertEquals("/repo", s1.metadata?.path)
        assertEquals("codex", s1.metadata?.flavor)
        val s2 = sessions[1]
        assertFalse(s2.thinking)
        assertTrue(s2.active, "active session on an online machine is attached")
        assertEquals("s2", s2.id)
    }

    @Test
    fun coreStateChangeNotificationReprojectsTheSessionFromItsView() = runBlocking {
        val fake = fixture("s1")
        val store = CoreSessionStore(fake, scope)
        fake.awaitCollector()
        store.refresh()
        assertEquals(0, store.sessions.value[0].pendingRequestsCount)

        // The core applied a live permission.requested: its view now shows it.
        fake.views["s1"] = viewJson(
            "s1",
            """"pendingPermissions":[{"requestId":"p1","sessionId":"s1","title":"Bash","input":{"command":"ls"}}],""",
        )
        fake.notifications.emit(
            BerryCoreNotification(
                "state_changes",
                """[{"type":"permission_requested","sessionId":"s1","requestId":"p1"}]""",
            )
        )
        val updated = withTimeout(20_000) {
            store.sessions.first { it.first().pendingRequestsCount == 1 }
        }.first()
        assertEquals("p1", updated.pendingRequests[0].id)
        assertEquals("permission", updated.pendingRequests[0].kind)
        assertEquals("Bash", updated.pendingRequests[0].tool)

        // The resolved change flips it back when the view no longer lists it.
        fake.views["s1"] = viewJson("s1")
        fake.notifications.emit(
            BerryCoreNotification(
                "state_changes",
                """[{"type":"permission_resolved","sessionId":"s1","requestId":"p1","outcome":"approved"}]""",
            )
        )
        val resolved = withTimeout(20_000) {
            store.sessions.first { it.first().pendingRequestsCount == 0 }
        }.first()
        assertEquals("s1", resolved.id)
    }

    @Test
    fun loadSessionDetailSyncsLightSnapshotAndProjectsTheFullSession() = runBlocking {
        val fake = fixture("s1")
        fake.views["s1"] = viewJson(
            "s1",
            """"plan":{"planId":"pl1","kind":"todo_list","status":"in_progress","entries":[{"id":"t1","content":"one","status":"completed","priority":"high"}]},""",
        )
        val store = CoreSessionStore(fake, scope)
        store.refresh()
        assertNull(store.currentDetail("s1"))

        val session = store.loadSessionDetail("s1")
        assertEquals(1, fake.snapshotCalls)
        assertEquals("s1", session.id)
        assertEquals("Session s1", session.metadata?.name)
        assertTrue(session.active)
        assertTrue(session.thinking)
        assertEquals(1, session.todos?.size)
        assertEquals("one", session.todos?.get(0)?.content)
        assertEquals(session, store.currentDetail("s1"))

        store.releaseDetail("s1")
        assertNull(store.currentDetail("s1"))
        store.updateDetailLocal("s1") { it } // not cached — no-op
        assertNull(store.currentDetail("s1"))
    }

    @Test
    fun patchActionsUseTheV1MappingAndUpdateTheProjectedRows() = runBlocking {
        val fake = fixture("s1")
        val store = CoreSessionStore(fake, scope)
        store.refresh()

        store.setPinMode("s1", "global")
        store.renameSession("s1", "Renamed")
        store.setSessionTitleLock("s1", true)
        store.updateSessionSummary("s1", "a summary", true)
        store.renameSession("s1", null, false)
        store.archiveSession("s1")

        assertEquals(6, fake.patches.size)
        val pinPatch = fake.patches[0].third
        assertEquals(false, pinPatch["pinned"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, (pinPatch["metadataPatch"] as JsonObject)["globalPinned"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("Renamed", fake.patches[1].third["title"]?.jsonPrimitive?.content)
        assertEquals(true, fake.patches[2].third["titleLocked"]?.jsonPrimitive?.booleanOrNull)
        val summaryPatch = fake.patches[3].third
        assertEquals("a summary", summaryPatch["title"]?.jsonPrimitive?.content)
        assertEquals(true, summaryPatch["titleLocked"]?.jsonPrimitive?.booleanOrNull)
        val clearPatch = fake.patches[4].third
        assertEquals("", clearPatch["title"]?.jsonPrimitive?.content)
        assertEquals(false, clearPatch["titleLocked"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("archived", fake.patches[5].third["status"]?.jsonPrimitive?.content)

        val row = store.sessions.value.first { it.id == "s1" }
        assertEquals("archived", row.metadata?.lifecycleState)
        assertFalse(row.active)
    }

    @Test
    fun deleteArchivesFirstWhenTheHubRefusesAnUnarchivedSession() = runBlocking {
        val fake = fixture("s1", "s2")
        val store = CoreSessionStore(fake, scope)
        store.refresh()

        store.deleteSession("s1", clearAttachedJobs = false)
        assertEquals(listOf("s1"), fake.deletes)
        // archive PATCH then DELETE
        assertEquals("archived", fake.patches.last().third["status"]?.jsonPrimitive?.content)
        assertEquals(listOf("s2"), store.sessions.value.map { it.id })

        // Already archived: one DELETE call, no extra PATCH.
        fake.dtos["s2"] = baseDto("s2").let { JsonObject(it + ("status" to JsonPrimitive("archived"))) }
        val patchesBefore = fake.patches.size
        store.deleteSession("s2", clearAttachedJobs = false)
        assertEquals(patchesBefore, fake.patches.size)
        assertTrue(store.sessions.value.isEmpty())
    }

    @Test
    fun suggestionsAndUnsupportedActionsBehave() = runBlocking {
        val fake = fixture("s1")
        val store = CoreSessionStore(fake, scope)
        assertEquals("Suggested title", store.suggestSessionTitle("s1"))
        assertTrue(store.titleSuggestionAvailable())
        fake.dtos["s1"] = baseDto("s1").let { JsonObject(it + ("status" to JsonPrimitive("archived"))) }
        store.refresh()
        val reopened = store.reopenSession("s1")
        assertTrue(reopened.resumed)
        assertEquals("active", fake.patches.last().third["status"]?.jsonPrimitive?.content)
        assertTrue(store.sessions.value.first { it.id == "s1" }.active)
    }

    @Test
    fun externalRefsPatchMetadataAndUpdateProjectedRows() = runBlocking {
        val fake = fixture("s1")
        val store = CoreSessionStore(fake, scope)
        store.refresh()
        store.loadSessionDetail("s1")
        val ref = app.berry.protocol.wire.GithubPrExternalRef(
            repo = "berry/berry",
            number = 42,
            url = "https://github.com/berry/berry/pull/42",
        )
        store.upsertExternalRef("s1", ref)
        val upsertPatch = fake.patches.last().third["metadataPatch"] as JsonObject
        val refs = upsertPatch["externalRefs"] as kotlinx.serialization.json.JsonArray
        assertEquals(1, refs.size)
        assertEquals("berry/berry", (refs[0] as JsonObject)["repo"]?.jsonPrimitive?.content)
        assertEquals("berry/berry", store.currentDetail("s1")?.metadata?.externalRefs?.single()?.repo)

        store.removePrimaryExternalRef("s1")
        val removedPatch = fake.patches.last().third["metadataPatch"] as JsonObject
        val after = removedPatch["externalRefs"] as kotlinx.serialization.json.JsonArray
        assertEquals("secondary", (after[0] as JsonObject)["role"]?.jsonPrimitive?.content)
        assertEquals("secondary", store.currentDetail("s1")?.metadata?.externalRefs?.single()?.role)
    }

    @Test
    fun connectedAndSessionsChangedNotificationsRefreshTheList() = runBlocking {
        val fake = fixture("s1")
        val store = CoreSessionStore(fake, scope, refreshDelayMs = 0)
        fake.awaitCollector()
        // New session appears on the hub; the namespace scope pushes sessions_changed.
        fake.dtos["s2"] = baseDto("s2")
        fake.notifications.emit(BerryCoreNotification("sessions_changed", """{"sessions":[]}"""))
        val sessions = withTimeout(20_000) {
            store.sessions.first { it.size == 2 }
        }
        assertEquals(setOf("s1", "s2"), sessions.map { it.id }.toSet())
        assertEquals(SessionListRefreshState.READY, store.listRefreshState.value)
    }

    @Test
    fun refreshFailureMarksTheListFailed() = runBlocking {
        val failing = object : CoreSessionSource {
            override val notifications: SharedFlow<BerryCoreNotification>
                get() = MutableSharedFlow<BerryCoreNotification>()
            override suspend fun listSessionsFilteredJson(queryJson: String): String =
                throw IllegalStateException("boom")
            override suspend fun getSessionJson(id: String): String = throw IllegalStateException("no")
            override suspend fun patchSessionJson(id: String, patchJson: String): String = throw IllegalStateException("no")
            override suspend fun deleteSession(id: String) = Unit
            override suspend fun suggestSessionTitle(id: String): String = ""
            override suspend fun listMachinesJson(): String = "{}"
            override suspend fun snapshotJson(): String = "{}"
            override suspend fun sessionViewJson(sessionId: String): String? = null
            override suspend fun syncFromSnapshotLightJson(sessionId: String): String = "{}"
        }
        val store = CoreSessionStore(failing, scope)
        assertFailsWith<IllegalStateException> { store.refresh() }
        assertEquals(SessionListRefreshState.FAILED, store.listRefreshState.value)
    }
}
