package app.berry.protocol.wire

import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

class AgentDirectoryTraceTest {
    private val cases = BerryJson.parseToJsonElement(
        File(System.getProperty("berry.fixtures.dir")).parentFile.resolve("src/agentDirectory.fixtures.json").readText(),
    ).jsonArray

    @Test fun `every Hub projection round trips without losing provider fields`() {
        assertEquals(9, cases.size)
        for (case in cases) {
            val obj = case.jsonObject.getValue("directory").jsonObject
            fun field(key: String) = obj.getValue(key).jsonPrimitive.content
            val directory = decodeAgentDirectory(obj.toString(), field("scope"), "fixture", field("flavor"), field("section"))
            assertEquals(case.jsonObject["raw"], directory.restore())
        }
    }

    @Test fun `typed version identity capabilities and options are not coercible`() {
        val input = cases.first().jsonObject.getValue("directory").toString()
        for (broken in listOf(
            input.replace("\"contract\":1", "\"contract\":\"1\""),
            input.replace("\"modelChange\":true", "\"modelChange\":\"true\""),
            input.replace("\"hasItems\":true", "\"hasItems\":false"),
            input.replace("\"scope\":\"session\"", "\"scope\":\"machine\""),
            input.replace("\"available\":false", "\"available\":\"false\""),
        )) assertFailsWith<IllegalArgumentException> { decodeAgentDirectory(broken, "session", "fixture", "dsh", "models") }
    }
}
