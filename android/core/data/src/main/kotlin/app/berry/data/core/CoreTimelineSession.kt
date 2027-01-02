package app.berry.data.core

import app.berry.uniffi.BerryCoreNotification
import app.berry.uniffi.BerryCoreTimelinePresenter
import app.berry.uniffi.BerryTimelinePatch
import app.berry.uniffi.CorePresenterSource
import app.berry.uniffi.CoreStreamSource
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * One chat screen's consumer of the Berry 2.2 W1-07 Rust presenters over
 * UniFFI (`2.2-W3-03`):
 *
 * - seeds `rowsJson` from the stateless `presenterTimelineModelJson` for the
 *   core's live `SessionView` (`TimelineRenderModel.rows`);
 * - owns a stateful [BerryCoreTimelinePresenter] (`TimelinePresenterFfi`) and
 *   feeds it every session `StateChange[]` the Rust core emits (live `event`
 *   notifications carry their changes; replay/snapshot paths emit
 *   `state_changes` arrays), emitting the strongly-typed [BerryTimelinePatch]
 *   operations the shell would apply incrementally;
 * - refreshes the row snapshot after each applied patch.
 *
 * All derivation stays in `berry-client-kernel`; this class only routes core
 * notifications to the presenter and holds the latest view JSON.
 */
class CoreTimelineSession(
    private val sessionId: String,
    private val source: CoreStreamSource,
    private val presenters: CorePresenterSource,
    private val scope: CoroutineScope,
    private val maxRows: UInt? = null,
) : AutoCloseable {
    private val _rowsJson = MutableStateFlow<String?>(null)
    /** `RenderItem[]` JSON of the Rust `TimelineRenderModel`. */
    val rowsJson: StateFlow<String?> = _rowsJson.asStateFlow()

    private val _modelJson = MutableStateFlow<String?>(null)
    /** Full `TimelineRenderModel` JSON (rows + status side channel). */
    val modelJson: StateFlow<String?> = _modelJson.asStateFlow()

    private val _patches = MutableSharedFlow<BerryTimelinePatch>(extraBufferCapacity = 128)
    /** Strongly-typed incremental timeline patches from the Rust presenter. */
    val patches: SharedFlow<BerryTimelinePatch> = _patches.asSharedFlow()

    private var presenter: BerryCoreTimelinePresenter? =
        presenters.timelinePresenter("""{"sessionId":"$sessionId"}""", maxRows)
    private var job: Job? = null

    init {
        job = scope.launch {
            seedFromView()
            source.notifications.collect { notification -> onNotification(notification) }
        }
    }

    private suspend fun seedFromView() {
        val view = runCatching { source.sessionViewJson(sessionId) }.getOrNull() ?: return
        runCatching {
            val model = presenters.timelineModelJson(view, maxRows)
            _modelJson.value = model
            val obj = Json.parseToJsonElement(model) as? JsonObject
            (obj?.get("rows") as? JsonArray)?.let { _rowsJson.value = it.toString() }
        }
    }

    private suspend fun onNotification(notification: BerryCoreNotification) {
        try {
            val changesJson: String = when (notification.kind) {
                "event" -> {
                    val payload = runCatching { Json.parseToJsonElement(notification.payloadJson) as? JsonObject }.getOrNull()
                        ?: return
                    val eventSession = (payload["sessionId"] as? JsonPrimitive)?.content
                    if (eventSession != null && eventSession != sessionId) return
                    ((payload["changes"] as? JsonArray) ?: JsonArray(emptyList())).toString()
                }
                "state_changes" -> {
                    val array = runCatching { Json.parseToJsonElement(notification.payloadJson) as? JsonArray }.getOrNull()
                        ?: return
                    val matching = array.filter { element ->
                        val obj = element as? JsonObject ?: return@filter false
                        val changeSession = (obj["sessionId"] as? JsonPrimitive)?.content
                        changeSession == sessionId
                    }
                    if (matching.isEmpty()) return
                    JsonArray(matching).toString()
                }
                else -> return
            } ?: return
            if (changesJson == "[]") return
            val view = runCatching { source.sessionViewJson(sessionId) }.getOrNull()
            if (view == null) {
                seedFromView()
                return
            }
            val active = presenter ?: presenters.timelinePresenter(
                """{"sessionId":"$sessionId"}""",
                maxRows,
            ).also { presenter = it }
            val patch = active.apply(view, changesJson)
            _patches.tryEmit(patch)
            _rowsJson.value = active.rowsJson()
            _modelJson.value = active.snapshotJson()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // A stale/partial change batch must not kill the feed; the next
            // snapshot/connected event reseeds from the core view.
            seedFromView()
        }
    }

    override fun close() {
        job?.cancel()
        job = null
        presenter?.close()
        presenter = null
    }
}
