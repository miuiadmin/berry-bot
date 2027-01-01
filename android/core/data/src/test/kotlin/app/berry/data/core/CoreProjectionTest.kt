package app.berry.data.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Ported expectations from the web core-bridge projection tests
 * (`web/src/core-bridge/projections.test.ts`) — the Kotlin projection must
 * answer the same for the same core SessionDto / SessionView JSON.
 */
class CoreProjectionTest {
    private val dtoJson = """
        {
          "id": "s1",
          "namespace": "work",
          "machineId": "m1",
          "tag": "tag1",
          "agent": "codex",
          "model": "gpt-x",
          "cwd": "/repo",
          "status": "active",
          "title": "My title",
          "titleLocked": true,
          "pinned": true,
          "pinnedAt": 123,
          "unreadCount": 6,
          "lastReadSeq": 4,
          "permissionMode": "plan",
          "interactionMode": "plan",
          "epoch": 2,
          "lastSeq": 10,
          "createdAt": 500,
          "updatedAt": 1400,
          "lastEventAt": 1500,
          "lastUserMessageAt": 1300,
          "metadata": {
            "host": "box",
            "name": "meta-name",
            "flavor": "codex",
            "codexSessionId": "cx-1",
            "summary": { "text": "sum" },
            "startingMode": "remote",
            "modelReasoningEffort": "high",
            "effort": "high",
            "serviceTier": "fast",
            "keepMe": 1
          }
        }
    """.trimIndent()

    private val viewJson = """
        {
          "sessionId": "s1",
          "epoch": 2,
          "lastSeq": 10,
          "title": "My title",
          "state": "running",
          "mode": { "permissionMode": "plan", "interactionMode": "plan" },
          "needsResync": false,
          "resyncReason": null,
          "messages": [
            { "id": "core-m1", "role": "assistant", "kind": "message", "text": "hello there", "seq": 9, "timestamp": 1100, "streamId": "st1" },
            { "id": "core-m2", "role": "assistant", "kind": "thinking", "text": "pondering", "seq": 8, "timestamp": 1000 },
            { "id": "core-m3", "role": "user", "text": "do it", "localId": "u1", "timestamp": 900 }
          ],
          "streams": [{ "streamId": "st2", "kind": "text", "text": "partial" }],
          "tools": [
            { "callId": "tc1", "name": "Bash", "title": "Run tests", "kind": "execute", "status": "in_progress", "input": { "command": "pnpm test" }, "output": null, "exitCode": null, "error": null, "scope": "local", "nativeCallId": "n1" },
            { "callId": "tc2", "name": "request_user_input", "title": "Ask user", "kind": "other", "status": "completed", "input": {}, "output": { "ok": true } }
          ],
          "pendingPermissions": [
            {
              "requestId": "p1",
              "sessionId": "s1",
              "toolCallId": "tc1",
              "kind": "approval",
              "title": "Bash",
              "input": { "tool": "ignored" },
              "options": [
                { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" },
                { "optionId": "reject_once", "name": "Reject", "kind": "reject_once" }
              ]
            },
            { "requestId": "p2", "sessionId": "s1", "title": "Edit file", "input": { "path": "a.ts" }, "description": "Edit a.ts" },
            { "requestId": "p3", "sessionId": "s1", "input": { "tool": "CustomTool" } }
          ],
          "questions": [
            {
              "requestId": "q1",
              "sessionId": "s1",
              "toolCallId": "tc2",
              "prompt": "Pick",
              "fields": {
                "questions": [
                  {
                    "id": "color",
                    "header": "Color",
                    "question": "Favourite color?",
                    "options": [{ "label": "Red", "description": "warm" }, { "id": "blue", "label": "Blue" }],
                    "multiSelect": false,
                    "allowFreeText": false
                  }
                ]
              }
            },
            {
              "requestId": "q2",
              "sessionId": "s1",
              "prompt": "Schema form",
              "fields": {
                "type": "object",
                "properties": {
                  "name": { "type": "string", "title": "Name" },
                  "mode": { "type": "string", "enum": ["a", "b"], "description": "Mode" }
                },
                "required": ["name"]
              }
            }
          ],
          "plan": {
            "planId": "pl1",
            "kind": "todo_list",
            "status": "in_progress",
            "entries": [
              { "id": "t1", "content": "one", "status": "completed", "priority": "high" },
              { "id": "t2", "content": "two", "status": "in_progress", "priority": "medium", "activeForm": "doing two" },
              { "id": "t3", "content": "three", "status": "weird-status" },
              { "id": "t4", "content": "four", "status": "pending", "priority": "low" }
            ]
          },
          "background": [
            { "taskId": "b1", "kind": "command", "label": "server", "status": "running" },
            { "taskId": "b2", "kind": "monitor", "description": "watching", "status": "waiting" },
            { "taskId": "b3", "kind": "command", "status": "completed" }
          ],
          "activeTurn": { "turnId": "turn1", "startedAt": 1200, "status": "running", "model": "gpt-x" },
          "usage": { "model": "usage-model", "inputTokens": 10 },
          "waiting": { "waiting": true, "reason": "awaiting_user", "timestamp": 1400 },
          "goal": { "goalId": "g1" },
          "prompts": []
        }
    """.trimIndent()

    private val pendingSeenAt = mapOf("p1" to 1000L, "p2" to 1150L, "q1" to 1300L, "q2" to 1350L)
    private val ctx = CoreProjection.ProjectionContext(now = 2000, pendingSeenAt = pendingSeenAt)

    private fun obj(text: String): JsonObject = Json.parseToJsonElement(text).jsonObject

    private fun dto(transform: (MutableMap<String, kotlinx.serialization.json.JsonElement>) -> Unit = {}): JsonObject {
        val map = obj(dtoJson).toMutableMap()
        transform(map)
        return JsonObject(map)
    }

    private fun view(transform: (MutableMap<String, kotlinx.serialization.json.JsonElement>) -> Unit = {}): JsonObject {
        val map = obj(viewJson).toMutableMap()
        transform(map)
        return JsonObject(map)
    }

    @Test
    fun summaryProjectsDtoViewAndContextIntoLegacySessionSummary() {
        val summary = CoreProjection.projectSessionSummary(obj(dtoJson), obj(viewJson), ctx)
        assertEquals("s1", summary.id)
        assertTrue(summary.active)
        assertTrue(summary.thinking)
        assertEquals(1200, summary.activeAt)
        assertEquals(1500, summary.updatedAt)
        assertEquals(1300, summary.lastUserMessageAt)
        assertEquals(500, summary.createdAt)
        assertEquals(true, summary.pinned)
        assertEquals(false, summary.globalPinned)
        val metadata = assertNotNull(summary.metadata)
        assertEquals("/repo", metadata.path)
        assertEquals("My title", metadata.name)
        assertEquals(true, metadata.titleLocked)
        assertEquals("codex", metadata.flavor)
        assertEquals("m1", metadata.machineId)
        assertEquals("cx-1", metadata.agentSessionId)
        assertEquals("sum", metadata.summary?.text)
        assertEquals("running", metadata.lifecycleState)
        assertEquals(1400, summary.metadataVersion)
        assertEquals(10, summary.agentStateVersion)
        assertEquals(0, summary.todosUpdatedAt)
        assertEquals(1 to 4, summary.todoProgress?.let { it.completed to it.total })
        assertEquals(10, summary.contentRevision)
        assertTrue(summary.hasConversationContent)
        assertEquals(4, summary.readState?.readRevision)
        assertEquals(false, summary.readState?.manualUnread)
        assertEquals(4, summary.readState?.version)
        assertEquals(5, summary.pendingRequestsCount)
        assertEquals(listOf("permission", "input"), summary.pendingRequestKinds)
        assertEquals(
            listOf(
                Triple("p1", "permission", "Bash") to 1000L,
                Triple("p2", "permission", "Edit file") to 1150L,
                Triple("q1", "input", "request_user_input") to 1300L,
                Triple("q2", "input", "AskUserQuestion") to 1350L,
                Triple("p3", "permission", "CustomTool") to 1400L,
            ),
            summary.pendingRequests.map { Triple(it.id, it.kind, it.tool) to it.since },
        )
        assertEquals(2, summary.backgroundTaskCount)
        assertEquals(true, summary.derivedToolWork)
        assertEquals(0, summary.futureScheduledMessageCount)
        assertNull(summary.nextScheduledAt)
        assertEquals(0, summary.activeTaskCount)
        assertNull(summary.nextTaskRunAt)
        assertEquals("awaiting_user", summary.promptWait?.reason)
        assertEquals(1400, summary.promptWait?.since)
        assertNull(summary.attachedJob)
        assertEquals(0, summary.attachedJobUpdatedAt)
        assertEquals("gpt-x", summary.model)
        assertEquals("high", summary.modelReasoningEffort)
        assertEquals("high", summary.effort)
    }

    @Test
    fun lastUserMessageAtIsTheOrderingClockNotLastEventAt() {
        val summary = CoreProjection.projectSessionSummary(
            dto {
                it["lastUserMessageAt"] = kotlinx.serialization.json.JsonPrimitive(1300)
                it["updatedAt"] = kotlinx.serialization.json.JsonPrimitive(9000)
                it["lastEventAt"] = kotlinx.serialization.json.JsonPrimitive(8000)
            },
            null,
        )
        assertEquals(1300, summary.lastUserMessageAt)
        assertEquals(8000, summary.updatedAt)
        val noClock = CoreProjection.projectSessionSummary(
            dto { it.remove("lastUserMessageAt") },
            null,
        )
        assertNull(noClock.lastUserMessageAt)
    }

    @Test
    fun pendingRequestsAreCappedAtFiveWhileKeepingTheFullCount() {
        val permissions = (0 until 7).joinToString(",") { i ->
            """{"requestId":"r$i","input":{}}"""
        }
        val view = view {
            it["pendingPermissions"] = Json.parseToJsonElement("[$permissions]")
            it["questions"] = Json.parseToJsonElement("[]")
        }
        val seen = (0 until 7).associate { i -> "r$i" to (100L + i * 10) }
        val summary = CoreProjection.projectSessionSummary(
            obj(dtoJson),
            view,
            CoreProjection.ProjectionContext(pendingSeenAt = seen),
        )
        assertEquals(7, summary.pendingRequestsCount)
        assertEquals(5, summary.pendingRequests.size)
        assertEquals(listOf("r0", "r1", "r2", "r3", "r4"), summary.pendingRequests.map { it.id })
        assertEquals(listOf("permission"), summary.pendingRequestKinds)
    }

    @Test
    fun summaryWithoutViewDerivesInactiveDefaults() {
        val summary = CoreProjection.projectSessionSummary(obj(dtoJson), null)
        assertTrue(summary.active, "a session bound to a machine is attached before its view loads")
        assertFalse(summary.thinking)
        assertEquals(1500, summary.activeAt)
        assertEquals(1500, summary.updatedAt)
        assertEquals(1300, summary.lastUserMessageAt)
        assertNull(summary.todoProgress)
        assertEquals(0, summary.pendingRequestsCount)
        assertTrue(summary.pendingRequests.isEmpty())
        assertTrue(summary.pendingRequestKinds.isEmpty())
        assertEquals(0, summary.backgroundTaskCount)
        assertEquals(false, summary.derivedToolWork)
        assertNull(summary.promptWait)
        assertEquals("idle", summary.metadata?.lifecycleState)
        assertEquals("gpt-x", summary.model)
        assertEquals(10, summary.contentRevision)

        val migrated = CoreProjection.projectSessionSummary(
            dto { it.remove("machineId") },
            null,
        )
        assertFalse(migrated.active, "a migrated session without a machine stays inactive")
    }

    @Test
    fun contentRevisionComesFromTheLastTranscriptRowSeen() {
        assertEquals(10, CoreProjection.projectSessionSummary(dto { it["transcriptSeq"] = kotlinx.serialization.json.JsonPrimitive(10) }, null).contentRevision)
        assertEquals(4, CoreProjection.projectSessionSummary(dto { it["transcriptSeq"] = kotlinx.serialization.json.JsonPrimitive(4) }, null).contentRevision)
        assertEquals(10, CoreProjection.projectSessionSummary(dto { it["transcriptSeq"] = kotlinx.serialization.json.JsonPrimitive(99) }, null).contentRevision)
        assertEquals(10, CoreProjection.projectSessionSummary(dto { it["transcriptSeq"] = kotlinx.serialization.json.JsonNull }, null).contentRevision)
    }

    @Test
    fun archivedSessionIsInactiveWhateverTheViewShows() {
        val archived = CoreProjection.projectSessionSummary(
            dto {
                it["status"] = kotlinx.serialization.json.JsonPrimitive("archived")
                it["permissionMode"] = kotlinx.serialization.json.JsonNull
            },
            view { it["activeTurn"] = obj("""{"turnId":"t","startedAt":5,"status":"running"}""") },
        )
        assertFalse(archived.active)
        assertTrue(archived.thinking)
        assertEquals("archived", archived.metadata?.lifecycleState)
    }

    @Test
    fun emptyAndMalformedPayloadsDoNotThrow() {
        val summary = CoreProjection.projectSessionSummary(obj("{}"), obj("{}"), CoreProjection.ProjectionContext(now = 1))
        assertEquals("", summary.id)
        assertFalse(summary.active)
        assertFalse(summary.thinking)
        assertEquals("", summary.metadata?.path)
        assertEquals("idle", summary.metadata?.lifecycleState)
        assertEquals(0, summary.readState?.readRevision)
        assertTrue(summary.pendingRequests.isEmpty())
        assertNull(summary.todoProgress)
        assertNull(summary.promptWait)
        val nullSummary = CoreProjection.projectSessionSummary(null, null)
        assertEquals("", nullSummary.id)
        assertFalse(nullSummary.active)
        assertEquals(0, nullSummary.contentRevision)
    }

    @Test
    fun modelFallsBackToUsageModelAndUpdatedAtComesFromDto() {
        val summary = CoreProjection.projectSessionSummary(
            dto {
                it["model"] = kotlinx.serialization.json.JsonNull
                it["updatedAt"] = kotlinx.serialization.json.JsonPrimitive(700)
                it["lastEventAt"] = kotlinx.serialization.json.JsonNull
            },
            obj("""{"usage":{"model":"from-usage"}}"""),
        )
        assertEquals("from-usage", summary.model)
        assertEquals(700, summary.updatedAt)
        assertEquals(700, summary.activeAt)
        assertEquals(500, summary.createdAt)
    }

    @Test
    fun hubAvailabilityDecidesActive() {
        val offline = dto {
            it["availability"] = obj("""{"state":"unavailable","reason":"machine_offline"}""")
        }
        val busyView = obj("""{"activeTurn":{"turnId":"t","startedAt":5,"status":"running"},"pendingPermissions":[{"requestId":"p","input":{}}],"waiting":{"waiting":true}}""")
        val summary = CoreProjection.projectSessionSummary(offline, busyView)
        assertFalse(summary.active)
        assertTrue(summary.thinking, "what the view shows is still reported")
        val session = CoreProjection.projectSession(offline, busyView)
        assertFalse(session.active)
        assertTrue(session.thinking)
        val attached = dto { it["availability"] = obj("""{"state":"ready"}""") }
        assertTrue(CoreProjection.projectSessionSummary(attached, null).active)
    }

    @Test
    fun agentStateVersionUsesTheViewSeqWhenAViewExists() {
        val ahead = dto { it["lastSeq"] = kotlinx.serialization.json.JsonPrimitive(900) }
        assertEquals(10, CoreProjection.projectSession(ahead, obj(viewJson), ctx).agentStateVersion)
        assertEquals(10, CoreProjection.projectSessionSummary(ahead, obj(viewJson), ctx).agentStateVersion)
        assertEquals(900, CoreProjection.projectSession(ahead, null, ctx).agentStateVersion)
    }

    @Test
    fun sessionProjectsTodosBackgroundModesAndPromptWait() {
        val session = CoreProjection.projectSession(obj(dtoJson), obj(viewJson), ctx)
        assertEquals("s1", session.id)
        assertEquals("work", session.namespace)
        assertEquals(10, session.seq)
        assertEquals(500, session.createdAt)
        assertEquals(1500, session.updatedAt)
        assertEquals(1300, session.lastUserMessageAt)
        assertTrue(session.active)
        assertTrue(session.thinking)
        assertEquals(1200, session.activeAt)
        assertEquals(1200, session.thinkingAt)
        assertEquals(1200, session.activeTurnStartedAt)
        assertEquals(1400, session.metadataVersion)
        assertEquals(10, session.agentStateVersion)
        assertEquals(10, session.contentRevision)
        assertEquals(4, session.readState?.readRevision)
        assertEquals("plan", session.permissionMode)
        assertEquals("plan", session.collaborationMode)
        assertEquals("fast", session.serviceTier)
        assertEquals("gpt-x", session.model)
        assertEquals("high", session.modelReasoningEffort)
        assertEquals("high", session.effort)
        assertEquals(2, session.backgroundTaskCount)
        assertEquals(true, session.derivedToolWork)
        assertEquals("awaiting_user", session.promptWait?.reason)
        assertEquals(1400, session.promptWait?.since)
        val todos = assertNotNull(session.todos)
        assertEquals(4, todos.size)
        assertEquals("one", todos[0].content)
        assertEquals("completed", todos[0].status)
        assertEquals("high", todos[0].priority)
        assertEquals("doing two", todos[1].activeForm)
        assertEquals("pending", todos[2].status)
        assertEquals("medium", todos[2].priority)
        assertEquals("low", todos[3].priority)
        val agentState = assertNotNull(session.agentState)
        assertEquals(false, agentState.controlledByUser)
        assertEquals("remote", agentState.startingMode)
        assertNull(agentState.codexPlanProposalId)
        assertEquals("/repo", session.metadata?.path)
        assertEquals("box", session.metadata?.host)
    }

    @Test
    fun unknownModesAreDroppedAndViewModesAreTheFallback() {
        val weird = CoreProjection.projectSession(
            dto {
                it["permissionMode"] = kotlinx.serialization.json.JsonPrimitive("weird-mode")
                it["interactionMode"] = kotlinx.serialization.json.JsonPrimitive("weird-interaction")
            },
            view { it["mode"] = kotlinx.serialization.json.JsonNull },
        )
        assertNull(weird.permissionMode)
        assertNull(weird.collaborationMode)
        val fromView = CoreProjection.projectSession(
            dto {
                it["permissionMode"] = kotlinx.serialization.json.JsonNull
                it["interactionMode"] = kotlinx.serialization.json.JsonNull
            },
            view { it["mode"] = obj("""{"permissionMode":"acceptEdits","interactionMode":"default"}""") },
        )
        assertEquals("acceptEdits", fromView.permissionMode)
        assertEquals("default", fromView.collaborationMode)
    }

    @Test
    fun nullSessionProjectsDefaultsWithoutThrowing() {
        val session = CoreProjection.projectSession(null, null)
        assertEquals("", session.metadata?.path)
        assertEquals("", session.metadata?.host)
        assertEquals(emptyMap(), session.agentState?.requests)
        assertEquals(emptyMap(), session.agentState?.completedRequests)
        assertEquals(0, session.backgroundTaskCount)
        assertNull(session.todos)
        assertNull(session.permissionMode)
    }

    @Test
    fun reasoningLevelIsReadUnderBothNames() {
        val storedByHub = CoreProjection.projectSession(
            dto {
                it["agent"] = kotlinx.serialization.json.JsonPrimitive("claude")
                it["metadata"] = obj("""{"modelReasoningEffort":"high"}""")
            },
            obj(viewJson),
            ctx,
        )
        assertEquals("high", storedByHub.modelReasoningEffort)
        assertEquals("high", storedByHub.effort)
        val madeWithEffort = CoreProjection.projectSession(
            dto {
                it["agent"] = kotlinx.serialization.json.JsonPrimitive("claude")
                it["metadata"] = obj("""{"effort":"max"}""")
            },
            obj(viewJson),
            ctx,
        )
        assertEquals("max", madeWithEffort.modelReasoningEffort)
        assertEquals("max", madeWithEffort.effort)
        val neither = CoreProjection.projectSession(
            dto {
                it["agent"] = kotlinx.serialization.json.JsonPrimitive("claude")
                it["metadata"] = obj("""{"flavor":"claude"}""")
            },
            obj(viewJson),
            ctx,
        )
        assertNull(neither.modelReasoningEffort)
        assertNull(neither.effort)
    }

    @Test
    fun codexPlanProposalIdOnlyForAnActiveProposedPlan() {
        val withPlan = CoreProjection.projectAgentState(
            obj("{}"),
            obj("""{"plan":{"planId":"plan-9","kind":"proposed_plan","status":"proposed"}}"""),
        )
        assertEquals("plan-9", withPlan.codexPlanProposalId)
        val approved = CoreProjection.projectAgentState(
            obj("{}"),
            obj("""{"plan":{"planId":"plan-9","kind":"proposed_plan","status":"approved"}}"""),
        )
        assertNull(approved.codexPlanProposalId)
    }

    @Test
    fun pendingPermissionsMapToolNamesOptionsAndArguments() {
        val state = CoreProjection.projectAgentState(obj(dtoJson), obj(viewJson), ctx)
        val requests = assertNotNull(state.requests)
        assertEquals(listOf("p1", "p2", "p3", "q1", "q2"), requests.keys.toList())
        val p1 = assertNotNull(requests["p1"])
        assertEquals("Bash", p1.tool)
        assertEquals("tc1", p1.toolCallId)
        assertEquals(obj("""{"tool":"ignored"}"""), p1.arguments)
        assertEquals(1000, p1.createdAt)
        assertEquals(listOf("allow_once", "reject_once"), p1.options?.map { it.optionId })
        assertEquals(listOf("Allow once", "Reject"), p1.options?.map { it.name })
        val p2 = assertNotNull(requests["p2"])
        assertEquals("Edit file", p2.tool)
        assertEquals(obj("""{"path":"a.ts"}"""), p2.arguments)
        assertEquals(1150, p2.createdAt)
        assertNull(p2.options)
        val p3 = assertNotNull(requests["p3"])
        assertEquals("CustomTool", p3.tool)
        assertEquals(obj("""{"tool":"CustomTool"}"""), p3.arguments)
        assertEquals(1400, p3.createdAt)

        val fromDescription = CoreProjection.projectAgentState(
            obj("{}"),
            obj("""{"pendingPermissions":[{"requestId":"d1","title":"Do it","description":"please do"}]}"""),
            CoreProjection.ProjectionContext(pendingSeenAt = mapOf("d1" to 5L)),
        )
        val descriptionRequests = assertNotNull(fromDescription.requests)
        val d1 = assertNotNull(descriptionRequests["d1"])
        assertEquals("Do it", d1.tool)
        assertEquals("please do", (d1.arguments as? kotlinx.serialization.json.JsonPrimitive)?.content)
        assertEquals(5, d1.createdAt)
        val fallback = CoreProjection.projectAgentState(
            obj("{}"),
            obj("""{"pendingPermissions":[{"requestId":"x1","input":{"other":1}}]}"""),
        )
        assertEquals("Tool", assertNotNull(fallback.requests)["x1"]?.tool)
    }

    @Test
    fun questionsNormalizeCodexAndAcpJsonSchemaFields() {
        val state = CoreProjection.projectAgentState(obj(dtoJson), obj(viewJson), ctx)
        val requests = assertNotNull(state.requests)
        val q1 = assertNotNull(requests["q1"])
        assertEquals("request_user_input", q1.tool)
        assertEquals("tc2", q1.toolCallId)
        assertEquals(1300, q1.createdAt)
        val q1Args = q1.arguments.jsonObject
        assertEquals("Pick", (q1Args["prompt"] as? kotlinx.serialization.json.JsonPrimitive)?.content)
        val q1Question = q1Args["questions"]!!.let { (it as kotlinx.serialization.json.JsonArray)[0].jsonObject }
        assertEquals("color", (q1Question["id"] as? kotlinx.serialization.json.JsonPrimitive)?.content)
        assertEquals("Color", (q1Question["header"] as? kotlinx.serialization.json.JsonPrimitive)?.content)
        assertEquals("Favourite color?", (q1Question["question"] as? kotlinx.serialization.json.JsonPrimitive)?.content)
        assertEquals(false, (q1Question["multiSelect"] as? kotlinx.serialization.json.JsonPrimitive)?.content?.toBoolean())
        assertEquals(false, (q1Question["allowFreeText"] as? kotlinx.serialization.json.JsonPrimitive)?.content?.toBoolean())
        val options = q1Question["options"]!!.let { it as kotlinx.serialization.json.JsonArray }
        assertEquals("Red", (options[0].jsonObject["label"] as? kotlinx.serialization.json.JsonPrimitive)?.content)
        assertEquals("warm", (options[0].jsonObject["description"] as? kotlinx.serialization.json.JsonPrimitive)?.content)
        assertEquals("blue", (options[1].jsonObject["id"] as? kotlinx.serialization.json.JsonPrimitive)?.content)
        assertEquals("Blue", (options[1].jsonObject["label"] as? kotlinx.serialization.json.JsonPrimitive)?.content)

        val q2 = assertNotNull(requests["q2"])
        assertEquals("AskUserQuestion", q2.tool)
        val q2Args = q2.arguments.jsonObject
        assertEquals("Schema form", (q2Args["prompt"] as? kotlinx.serialization.json.JsonPrimitive)?.content)
        assertEquals("object", (q2Args["__rawFields"]!!.jsonObject["type"] as? kotlinx.serialization.json.JsonPrimitive)?.content)
        val q2Questions = q2Args["questions"]!!.let { it as kotlinx.serialization.json.JsonArray }
        val name = q2Questions[0].jsonObject
        assertEquals("name", (name["id"] as? kotlinx.serialization.json.JsonPrimitive)?.content)
        assertEquals("Name", (name["question"] as? kotlinx.serialization.json.JsonPrimitive)?.content)
        assertEquals(0, (name["options"] as? kotlinx.serialization.json.JsonArray)?.size)
        assertEquals(true, (name["allowFreeText"] as? kotlinx.serialization.json.JsonPrimitive)?.content?.toBoolean())
        val mode = q2Questions[1].jsonObject
        assertEquals("Mode", (mode["question"] as? kotlinx.serialization.json.JsonPrimitive)?.content)
        val modeOptions = mode["options"] as kotlinx.serialization.json.JsonArray
        assertEquals(listOf("a", "b"), modeOptions.map { (it.jsonObject["label"] as kotlinx.serialization.json.JsonPrimitive).content })
        assertEquals(false, (mode["allowFreeText"] as? kotlinx.serialization.json.JsonPrimitive)?.content?.toBoolean())
    }

    @Test
    fun malformedViewsAreTolerated() {
        val state = CoreProjection.projectAgentState(
            null,
            obj("""{"pendingPermissions":[{}],"questions":[{}]}"""),
            CoreProjection.ProjectionContext(now = 0),
        )
        val requests = assertNotNull(state.requests)
        assertEquals(listOf("permission-0", "question-0"), requests.keys.toList())
        assertEquals("AskUserQuestion", requests["question-0"]?.tool)
        val garbage = CoreProjection.projectAgentState(
            obj("{}"),
            obj("""{"pendingPermissions":"garbage","questions":null}"""),
        )
        assertEquals(emptyMap(), garbage.requests)
        assertEquals(emptyMap(), garbage.completedRequests)
        assertEquals(false, garbage.controlledByUser)
        assertNull(garbage.codexPlanProposalId)
        assertNull(garbage.startingMode)
    }

    @Test
    fun unknownFieldsInsideMetadataDoNotBreakDecoding() {
        // metadata has many modeled fields; a required nested field missing
        // (summary.updatedAt) must not lose the rest.
        val summary = CoreProjection.projectSessionSummary(
            dto {
                it["metadata"] = buildJsonObject {
                    put("host", "box")
                    put("promptTitle", "First prompt")
                    put("summary", buildJsonObject { put("text", "sum") })
                    put("flavor", "codex")
                    put("codexSessionId", "cx-9")
                }
            },
            null,
        )
        assertEquals("First prompt", summary.metadata?.promptTitle)
        assertEquals("sum", summary.metadata?.summary?.text)
        assertEquals("cx-9", summary.metadata?.agentSessionId)
    }
}