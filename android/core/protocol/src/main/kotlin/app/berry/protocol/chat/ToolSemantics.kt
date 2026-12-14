package app.berry.protocol.chat

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Display metadata only; the call used for permissions, input and results stays intact. */
data class ToolSemantic(val callId: String, val rawName: String, val canonicalName: String, val category: String)

class ToolCatalog private constructor(private val rules: Map<String, Rule>) {
    private data class Rule(val canonicalName: String, val category: String)

    fun project(tool: ChatToolCall): ToolSemantic? {
        val rule = rules[tool.name.removePrefix("functions.")] ?: return null
        return ToolSemantic(tool.id, tool.name, rule.canonicalName, rule.category)
    }

    companion object {
        // Only honor the intersection of advertised and locally supported rules.
        // The shared resource also prevents relabeling e.g. a write as a read.
        private val supported by lazy {
            val source = ToolCatalog::class.java.getResourceAsStream("/toolSemantics.v1.json")
            val json = source?.bufferedReader()?.use { Json.parseToJsonElement(it.readText()) }
            (json as? JsonObject)?.get("tools") as? JsonArray
        }

        fun decode(value: JsonElement?): ToolCatalog? {
            if (value !is JsonObject || value["version"] != JsonPrimitive(1)) return null
            val tools = value["tools"] as? JsonArray ?: return null
            if (tools.size !in 1..128) return null
            val index = mutableMapOf<String, Rule>()
            for (item in supported ?: return null) {
                if (item !is JsonObject || item !in tools) continue
                val name = (item["canonicalName"] as JsonPrimitive).content
                val rule = Rule(name, (item["category"] as JsonPrimitive).content)
                index[name] = rule
                for (alias in item["aliases"] as JsonArray) index[(alias as JsonPrimitive).content] = rule
            }
            return if (index.isEmpty()) null else ToolCatalog(index)
        }
    }
}
