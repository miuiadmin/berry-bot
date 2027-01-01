package app.berry.data.compat

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Legacy `/api/model-catalog...` routes → the Rust hub's `/api/v1/model-catalog`
 * (Kotlin port of `web/src/core-bridge/routes-catalog.ts`). Every route here is
 * the hub's own route under its old name; writes answer with the hub's whole
 * status, which is what the Android model settings screen swaps in.
 *
 * `GET /api/model-catalog`: the hub's `broken` is a sentence where the page has
 * a fixed word (`migration-failed`), so the page gets the word plus
 * `brokenReason` beside it.
 */
private const val CATALOG_BASE = "/api/v1/model-catalog"

private fun catalogStatusForPage(status: JsonElement?): JsonObject {
    val obj = status as? JsonObject
        ?: return buildJsonObject {
            put("disabled", JsonNull)
            put("broken", JsonNull)
            put("unreadable", false)
            put("catalog", JsonNull)
            put("machines", JsonArray(emptyList()))
        }
    val brokenReason = obj.text("broken")?.trim()?.takeIf { it.isNotEmpty() }
    return JsonObject(
        LinkedHashMap(obj).apply {
            put("broken", if (brokenReason != null) JsonPrimitive("migration-failed") else JsonNull)
            if (brokenReason != null) put("brokenReason", JsonPrimitive(brokenReason))
        },
    )
}

private suspend fun CompatContext.catalogWrite(method: String, path: String, hasBody: Boolean): CompatResponse {
    val body = if (hasBody && !bodyText.isNullOrBlank()) bodyObject() else null
    val raw = v1(method, path, body = body)
    return okBody(raw)
}

internal val catalogRoutes: List<CompatRoute> = listOf(
    CompatRoute("GET", Regex("^/api/model-catalog$"), "getModelCatalog") { ctx ->
        val raw = ctx.v1("GET", CATALOG_BASE)
        okObject(catalogStatusForPage(raw))
    },
    CompatRoute("DELETE", Regex("^/api/model-catalog$"), "deleteModelCatalog") { ctx ->
        ctx.catalogWrite("DELETE", CATALOG_BASE, hasBody = false)
    },
    CompatRoute("GET", Regex("^/api/model-catalog/calls$"), "getModelCatalogCalls") { ctx ->
        val machineId = ctx.queryParam("machineId")?.trim()?.takeIf { it.isNotEmpty() }
        val query = if (machineId != null) mapOf("machineId" to machineId) else emptyMap()
        okBody(ctx.v1("GET", "$CATALOG_BASE/calls", query))
    },
    CompatRoute("PATCH", Regex("^/api/model-catalog/sources/([^/]+)$"), "updateModelCatalogSource") { ctx ->
        ctx.catalogWrite("PATCH", "$CATALOG_BASE/sources/${enc(ctx.param(3))}", hasBody = true)
    },
    CompatRoute("DELETE", Regex("^/api/model-catalog/sources/([^/]+)$"), "deleteModelCatalogSource") { ctx ->
        ctx.catalogWrite("DELETE", "$CATALOG_BASE/sources/${enc(ctx.param(3))}", hasBody = true)
    },
    CompatRoute("POST", Regex("^/api/model-catalog/sources/([^/]+)/discover$"), "discoverModelCatalogSource") { ctx ->
        ctx.catalogWrite("POST", "$CATALOG_BASE/sources/${enc(ctx.param(3))}/discover", hasBody = true)
    },
    CompatRoute("POST", Regex("^/api/model-catalog/models$"), "addModelCatalogModel") { ctx ->
        ctx.catalogWrite("POST", "$CATALOG_BASE/models", hasBody = true)
    },
    CompatRoute("POST", Regex("^/api/model-catalog/models/shown$"), "setModelCatalogModelsShown") { ctx ->
        ctx.catalogWrite("POST", "$CATALOG_BASE/models/shown", hasBody = true)
    },
    CompatRoute("PATCH", Regex("^/api/model-catalog/models/([^/]+)$"), "updateModelCatalogModel") { ctx ->
        ctx.catalogWrite("PATCH", "$CATALOG_BASE/models/${enc(ctx.param(3))}", hasBody = true)
    },
    CompatRoute("DELETE", Regex("^/api/model-catalog/models/([^/]+)$"), "deleteModelCatalogModel") { ctx ->
        ctx.catalogWrite("DELETE", "$CATALOG_BASE/models/${enc(ctx.param(3))}", hasBody = true)
    },
    CompatRoute("POST", Regex("^/api/model-catalog/collect$"), "recollectModelCatalog") { ctx ->
        ctx.catalogWrite("POST", "$CATALOG_BASE/collect", hasBody = true)
    },
    CompatRoute("POST", Regex("^/api/model-catalog/machines/([^/]+)/collect$"), "recollectModelCatalogMachine") { ctx ->
        ctx.catalogWrite("POST", "$CATALOG_BASE/machines/${enc(ctx.param(3))}/collect", hasBody = true)
    },
    CompatRoute("POST", Regex("^/api/model-catalog/machines/([^/]+)/probe$"), "probeModelCatalogMachine") { ctx ->
        ctx.catalogWrite("POST", "$CATALOG_BASE/machines/${enc(ctx.param(3))}/probe", hasBody = true)
    },
    CompatRoute("DELETE", Regex("^/api/model-catalog/machines/([^/]+)$"), "deleteModelCatalogMachine") { ctx ->
        ctx.catalogWrite("DELETE", "$CATALOG_BASE/machines/${enc(ctx.param(3))}", hasBody = true)
    },
    CompatRoute("POST", Regex("^/api/model-catalog/unreadable/acknowledge$"), "acknowledgeModelCatalogUnreadable") { ctx ->
        ctx.catalogWrite("POST", "$CATALOG_BASE/unreadable/acknowledge", hasBody = true)
    },
)
