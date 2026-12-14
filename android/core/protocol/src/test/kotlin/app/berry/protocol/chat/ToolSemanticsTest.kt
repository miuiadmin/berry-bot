package app.berry.protocol.chat

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull

class ToolSemanticsTest {
    private val source = checkNotNull(javaClass.getResource("/toolSemantics.v1.json")).readText()
    private val call = ChatToolCall(
        id = "abc", name = "functions.exec_command", state = "completed", createdAt = 1,
        description = null, input = JsonPrimitive("private"), result = JsonPrimitive("private"),
    )

    @Test fun resolvesOnlyAdvertisedRulesWithOriginalIdentity() {
        val features = Json.decodeFromString<app.berry.protocol.wire.FeaturesResponse>("""{"toolSemantics":$source}""")
        val catalog = assertNotNull(ToolCatalog.decode(features.toolSemantics))
        assertEquals(ToolSemantic("abc", call.name, "Bash", "shell"), catalog.project(call))
        assertEquals("file-read", catalog.project(call.copy(name = "Read"))?.category)
        assertEquals("file-change", catalog.project(call.copy(name = "apply_patch"))?.category)
        assertEquals("LS", catalog.project(call.copy(name = "list_directory"))?.canonicalName)
        assertNull(catalog.project(call.copy(name = "mcp__vendor__exec_command")))
        assertNull(catalog.project(call.copy(name = "AskUserQuestion")))
    }

    @Test fun invalidHintsAndOldHubsFallBack() {
        assertNull(ToolCatalog.decode(null))
        assertNull(ToolCatalog.decode(JsonPrimitive("bad")))
        assertNull(ToolCatalog.decode(Json.parseToJsonElement(source.replace("\"version\": 1", "\"version\": 2"))))
        for (bad in listOf(source.replace("\"shell\"", "\"web\""), source.replace("exec_command", "AskUserQuestion"))) {
            val catalog = assertNotNull(ToolCatalog.decode(Json.parseToJsonElement(bad)))
            assertNull(catalog.project(call))
            assertNull(catalog.project(call.copy(name = "AskUserQuestion")))
            assertEquals("Read", catalog.project(call.copy(name = "read_file"))?.canonicalName)
        }
    }
}
