package app.berry.data.compat

import kotlin.coroutines.cancellation.CancellationException

/**
 * The legacy `/api/...` → Berry Protocol v1 router (Android twin of web
 * `core-bridge/facade.ts` + `facadeRoutes.ts`): a matched legacy request runs
 * a handler that calls the Rust hub's `/api/v1/...` routes through
 * [CompatHost.v1] and projects the answer into the legacy response shape the
 * Android data layer already decodes. An unmatched legacy route answers 501
 * `core_route_unmapped` (never falls through to the legacy hub, which no
 * longer exists).
 */
class LegacyCompatRouter {
    private val routes: List<CompatRoute> = buildList {
        addAll(featureRoutes)
        addAll(sessionRoutes)
        addAll(taskRoutes)
        addAll(machineFileRoutes)
        addAll(searchRoutes)
        addAll(flavorRoutes)
        addAll(machineRoutes)
        addAll(catalogRoutes)
    }

    private val byMethod: Map<String, List<CompatRoute>> = routes.groupBy { it.method }

    private fun pathOf(segments: List<String>): String = "/" + segments.joinToString("/")

    fun matches(method: String, segments: List<String>): Boolean {
        val path = pathOf(segments)
        return byMethod[method.uppercase()].orEmpty().any { it.pattern.matches(path) }
    }

    suspend fun handle(
        host: CompatHost,
        method: String,
        segments: List<String>,
        query: Map<String, String>,
        bodyText: String?,
    ): CompatResponse {
        val upper = method.uppercase()
        val path = pathOf(segments)
        val matched = byMethod[upper].orEmpty().firstNotNullOfOrNull { route ->
            route.pattern.matchEntire(path)?.let { route to it }
        }
        if (matched == null) {
            return CompatResponse(
                501,
                legacyErrorBody(
                    CompatException(
                        501,
                        "core_route_unmapped",
                        "legacy route $upper $path is not bridged to the Rust hub yet",
                    ),
                ),
            )
        }
        val ctx = CompatContext(host, upper, segments, query, bodyText)
        return try {
            matched.first.handler(ctx)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: CompatException) {
            CompatResponse(error.status, legacyErrorBody(error))
        } catch (error: Exception) {
            CompatResponse(
                500,
                legacyErrorBody(CompatException(500, "core_bridge_internal", error.message ?: error.toString())),
            )
        }
    }
}