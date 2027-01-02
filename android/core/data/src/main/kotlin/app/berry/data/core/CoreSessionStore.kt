package app.berry.data.core

import app.berry.data.sse.SseSubscriptionKey
import app.berry.data.store.SessionDetailStore
import app.berry.data.store.SessionListRefreshState
import app.berry.data.store.SessionListStore
import app.berry.data.store.SessionStoreSurface
import app.berry.protocol.wire.BerryJson
import app.berry.protocol.wire.GithubPrExternalRef
import app.berry.protocol.wire.ReopenSessionResponse
import app.berry.protocol.wire.Session
import app.berry.protocol.wire.SessionSummary
import app.berry.protocol.wire.SyncEvent
import app.berry.protocol.wire.sortSessionSummaries
import app.berry.uniffi.BerryCoreNotification
import app.berry.uniffi.CoreSessionSource
import java.util.concurrent.ConcurrentHashMap
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Core-backed session list + detail cache (Berry 2.2 `2.2-W3-03`):
 * implements the UI-facing [SessionListStore] / [SessionDetailStore] over the
 * Rust Berry Core ([CoreSessionSource], i.e. `BerryCoreClient`) and the
 * `/api/v1` REST endpoints it wraps.
 *
 * The core owns the state machine, WS/SSE, snapshots, retries and persistence:
 * - [refresh] reads `GET /api/v1/sessions` (all archived states, limit 500)
 *   and projects every `SessionDto` through [CoreProjection] — with the
 *   session's core view when one is cached or streamed.
 * - [loadSessionDetail] reads `GET /api/v1/sessions/{id}`, applies the light
 *   snapshot (`/snapshot?light=1`) so the core builds the session's view, and
 *   projects the full `Session`.
 * - Core notifications drive updates: `connected` / `sessions_changed` refresh
 *   the list (debounced), `state_changes` / `event` re-project the affected
 *   session from the core view.
 * - Session actions use the `PATCH`/`DELETE` mapping the web core-bridge uses:
 *   rename → `title`, title lock → `titleLocked`, summary → `title`, pin mode
 *   → `pinned` + `metadataPatch.globalPinned`, archive → `status: archived`,
 *   delete → DELETE (archiving first when the hub answers
 *   `session_not_archived`).
 *
 * Endpoints the v1 hub does not offer yet (`reopen`, stale-job clearing,
 * external refs) throw [UnsupportedOperationException] — their replay pointer
 * is the hub's own state.
 */
class CoreSessionStore(
    private val source: CoreSessionSource,
    private val scope: CoroutineScope,
    private val now: () -> Long = System::currentTimeMillis,
    private val refreshDelayMs: Long = 16,
) : SessionStoreSurface {
    private val lock = Any()
    private val dtoById = LinkedHashMap<String, JsonObject>()
    private val viewById = LinkedHashMap<String, JsonObject>()
    private val pendingSeenAt = HashMap<String, MutableMap<String, Long>>()
    private val resolvedBySession = HashMap<String, CoreProjection.ResolvedLog>()
    private var onlineMachineIds: Set<String>? = null

    private val _sessions = MutableStateFlow<List<SessionSummary>>(emptyList())
    override val sessions: StateFlow<List<SessionSummary>> = _sessions.asStateFlow()

    private val _details = MutableStateFlow<Map<String, Session>>(emptyMap())
    val details: StateFlow<Map<String, Session>> = _details.asStateFlow()

    private val _listRefreshState = MutableStateFlow(SessionListRefreshState.NOT_LOADED)
    override val listRefreshState: StateFlow<SessionListRefreshState> = _listRefreshState.asStateFlow()

    private val _scratchlistInvalidations = MutableSharedFlow<String>(extraBufferCapacity = 16)
    override val scratchlistInvalidations: SharedFlow<String> = _scratchlistInvalidations.asSharedFlow()

    private val refreshMutex = Mutex()
    private var scheduledRefresh: Job? = null

    init {
        scope.launch {
            source.notifications.collect { notification -> onNotification(notification) }
        }
    }

    // -----------------------------------------------------------------------
    // Core notification routing
    // -----------------------------------------------------------------------

    private suspend fun onNotification(notification: BerryCoreNotification) {
        when (notification.kind) {
            "connected", "sessions_changed" -> scheduleRefreshNow()
            "state_changes" -> handleStateChanges(notification.payloadJson)
            "event" -> {
                val sessionId = parseObjectOrNull(notification.payloadJson)?.text("sessionId")
                if (sessionId != null) reproject(sessionId)
            }
            else -> Unit
        }
    }

    private fun scheduleRefreshNow() {
        synchronized(lock) {
            if (scheduledRefresh?.isActive == true) return
            scheduledRefresh = scope.launch {
                delay(refreshDelayMs)
                runCatching { refresh() }
            }
        }
    }

    private suspend fun handleStateChanges(payloadJson: String) {
        val changes = runCatching { Json.parseToJsonElement(payloadJson) as? JsonArray }.getOrNull() ?: return
        val touched = LinkedHashSet<String>()
        val nowMs = now()
        synchronized(lock) {
            for (element in changes) {
                val change = element as? JsonObject ?: continue
                val type = change.text("type") ?: continue
                val sessionId = change.text("sessionId") ?: continue
                val requestId = change.text("requestId")
                when (type) {
                    "permission_resolved", "permission_cancelled" -> if (requestId != null) {
                        val log = resolvedBySession.getOrPut(sessionId) { CoreProjection.ResolvedLog() }
                        val resolution = if (type == "permission_cancelled") "cancelled" else "resolved"
                        resolvedBySession[sessionId] = log.copy(
                            permissions = log.permissions +
                                (requestId to CoreProjection.ResolvedRecord(
                                    requestId = requestId,
                                    resolution = resolution,
                                    timestamp = nowMs,
                                    reason = change.text("reason"),
                                ))
                        )
                    }
                    "question_resolved", "question_cancelled" -> if (requestId != null) {
                        val log = resolvedBySession.getOrPut(sessionId) { CoreProjection.ResolvedLog() }
                        val resolution = if (type == "question_cancelled") "cancelled" else "resolved"
                        resolvedBySession[sessionId] = log.copy(
                            questions = log.questions +
                                (requestId to CoreProjection.ResolvedRecord(
                                    requestId = requestId,
                                    resolution = resolution,
                                    timestamp = nowMs,
                                    reason = change.text("reason"),
                                ))
                        )
                    }
                }
                touched.add(sessionId)
            }
        }
        for (sessionId in touched) reproject(sessionId)
    }

    // -----------------------------------------------------------------------
    // Projection plumbing
    // -----------------------------------------------------------------------

    /** Caller must hold [lock]. */
    private fun contextFor(sessionId: String, view: JsonObject?, nowMs: Long): CoreProjection.ProjectionContext {
        val seen = pendingSeenAt.getOrPut(sessionId) { HashMap() }
        val normalized = view?.let { CoreProjection.normalizeSessionView(it) }
        if (normalized != null) {
            val ids = LinkedHashSet<String>()
            normalized.pendingPermissions.forEachIndexed { index, record ->
                ids.add(record.text("requestId")?.takeIf { it.isNotEmpty() } ?: "permission-$index")
            }
            normalized.questions.forEachIndexed { index, record ->
                ids.add(record.text("requestId")?.takeIf { it.isNotEmpty() } ?: "question-$index")
            }
            for (id in ids) {
                if (!seen.containsKey(id)) seen[id] = nowMs
            }
            seen.keys.retainAll(ids)
        }
        return CoreProjection.ProjectionContext(
            now = nowMs,
            pendingSeenAt = HashMap(seen),
            resolved = resolvedBySession[sessionId],
            onlineMachineIds = onlineMachineIds,
        )
    }

    /** Caller must hold [lock]. */
    private fun upsertSummary(summary: SessionSummary) {
        val current = _sessions.value
        val next = if (current.any { it.id == summary.id }) {
            current.map { if (it.id == summary.id) summary else it }
        } else {
            current + summary
        }
        _sessions.value = sortSessionSummaries(next)
    }

    /** Caller must hold [lock]. */
    private fun projectInto(sessionId: String, dto: JsonObject?, view: JsonObject?) {
        if (dto == null && view == null) return
        val nowMs = now()
        val ctx = contextFor(sessionId, view, nowMs)
        upsertSummary(CoreProjection.projectSessionSummary(dto, view, ctx))
        val cached = _details.value
        if (cached.containsKey(sessionId)) {
            _details.value = cached + (sessionId to CoreProjection.projectSession(dto, view, ctx))
        }
    }

    private suspend fun reproject(sessionId: String) {
        val view = runCatching { source.sessionViewJson(sessionId) }.getOrNull()?.let(::parseObjectOrNull)
        synchronized(lock) {
            if (view != null) viewById[sessionId] = view
        }
        var dto: JsonObject? = synchronized(lock) { dtoById[sessionId] }
        if (dto == null && view != null) {
            dto = runCatching { source.getSessionJson(sessionId) }.getOrNull()?.let(::parseObjectOrNull)
            if (dto != null) {
                synchronized(lock) { dtoById[sessionId] = dto }
            }
        }
        if (view == null && dto == null) {
            scheduleRefreshNow()
            return
        }
        synchronized(lock) { projectInto(sessionId, dto, view) }
    }

    // -----------------------------------------------------------------------
    // SessionListStore
    // -----------------------------------------------------------------------

    override suspend fun refresh() {
        refreshMutex.withLock {
            _listRefreshState.value = SessionListRefreshState.REFRESHING
            try {
                val page = parseObjectOrNull(
                    source.listSessionsFilteredJson(LIST_QUERY_JSON)
                )
                val listed = page?.obj("data")?.objects("sessions") ?: emptyList()
                val online = runCatching {
                    parseObjectOrNull(source.listMachinesJson())
                        ?.objects("machines")
                        ?.filter { it.text("onlineState") == "online" }
                        ?.mapNotNull { it.text("id") }
                        ?.toSet()
                }.getOrNull()
                // Core views the hub's list alone does not carry (thinking,
                // pending requests, plan, …): read them from the core state
                // for every listed session it tracks.
                val coreViews = HashMap<String, JsonObject>()
                for (dto in listed) {
                    val id = dto.text("id") ?: continue
                    runCatching { source.sessionViewJson(id) }.getOrNull()
                        ?.let(::parseObjectOrNull)
                        ?.let { view -> coreViews[id] = view }
                }
                val nowMs = now()
                synchronized(lock) {
                    onlineMachineIds = online
                    for ((id, view) in coreViews) viewById[id] = view
                    val listedIds = listed.mapNotNull { it.text("id") }.toSet()
                    val cachedDetailIds = _details.value.keys
                    dtoById.keys.retainAll { it in listedIds || it in cachedDetailIds }
                    for (dto in listed) {
                        val id = dto.text("id") ?: continue
                        dtoById[id] = dto
                    }
                    val summaries = ArrayList<SessionSummary>(dtoById.size)
                    val updatedDetails = LinkedHashMap(_details.value)
                    for ((id, dto) in dtoById) {
                        val view = viewById[id]
                        val ctx = contextFor(id, view, nowMs)
                        summaries.add(CoreProjection.projectSessionSummary(dto, view, ctx))
                        if (updatedDetails.containsKey(id)) {
                            updatedDetails[id] = CoreProjection.projectSession(dto, view, ctx)
                        }
                    }
                    _sessions.value = sortSessionSummaries(summaries)
                    _details.value = updatedDetails
                }
                _listRefreshState.value = SessionListRefreshState.READY
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                _listRefreshState.value = SessionListRefreshState.FAILED
                throw error
            }
        }
    }

    override fun scheduleRefresh() {
        scheduleRefreshNow()
    }

    override suspend fun fullResync() {
        val detailIds = synchronized(lock) { _details.value.keys.toList() }
        for (id in detailIds) {
            val dto = runCatching { source.getSessionJson(id) }.getOrNull()?.let(::parseObjectOrNull)
            if (dto != null) synchronized(lock) { dtoById[id] = dto }
            reproject(id)
        }
        refresh()
    }

    /** Legacy SSE transport hook — the core store is fed by core notifications instead. */
    override fun applySessionEvent(scope: SseSubscriptionKey, event: SyncEvent) = Unit

    override fun applyPromptWait(sessionId: String, wait: app.berry.protocol.wire.PromptWait?) = Unit

    override suspend fun setPinMode(sessionId: String, mode: String) {
        val patch = buildJsonObject {
            put("pinned", mode == "project")
            put("metadataPatch", buildJsonObject { put("globalPinned", mode == "global") })
        }
        applyPatchedDto(patchSession(sessionId, patch))
    }

    override suspend fun archiveSession(sessionId: String) {
        applyPatchedDto(patchSession(sessionId, buildJsonObject { put("status", "archived") }))
    }

    override suspend fun renameSession(sessionId: String, name: String) {
        applyPatchedDto(patchSession(sessionId, buildJsonObject { put("title", name) }))
    }

    override suspend fun renameSession(sessionId: String, name: String?, titleLocked: Boolean?) {
        val patch = buildJsonObject {
            put("title", name ?: "")
            if (titleLocked != null) put("titleLocked", titleLocked)
        }
        applyPatchedDto(patchSession(sessionId, patch))
    }

    override suspend fun setSessionTitleLock(sessionId: String, titleLocked: Boolean) {
        applyPatchedDto(patchSession(sessionId, buildJsonObject { put("titleLocked", titleLocked) }))
    }

    override suspend fun updateSessionSummary(sessionId: String, text: String) {
        updateSessionSummary(sessionId, text, null)
    }

    override suspend fun updateSessionSummary(sessionId: String, text: String, titleLocked: Boolean?) {
        val patch = buildJsonObject {
            put("title", text.trim())
            if (titleLocked != null) put("titleLocked", titleLocked)
        }
        applyPatchedDto(patchSession(sessionId, patch))
    }

    override suspend fun suggestSessionTitle(sessionId: String): String =
        source.suggestSessionTitle(sessionId)

    /** The v1 hub always serves `POST /sessions/{id}/title-suggestion`. */
    override suspend fun titleSuggestionAvailable(): Boolean = true

    override suspend fun deleteSession(sessionId: String, clearAttachedJobs: Boolean) {
        try {
            source.deleteSession(sessionId)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            if (!isSessionNotArchived(error)) throw error
            applyPatchedDto(patchSession(sessionId, buildJsonObject { put("status", "archived") }))
            source.deleteSession(sessionId)
        }
        synchronized(lock) {
            dtoById.remove(sessionId)
            viewById.remove(sessionId)
            pendingSeenAt.remove(sessionId)
            resolvedBySession.remove(sessionId)
            _details.value = _details.value - sessionId
            _sessions.value = _sessions.value.filter { it.id != sessionId }
        }
    }

    override suspend fun clearStaleSessionJob(sessionId: String, job: app.berry.protocol.wire.AttachedJob) {
        throw UnsupportedOperationException("stale job clearing is not exposed on /api/v1 yet")
    }

    override suspend fun reopenSession(sessionId: String): ReopenSessionResponse {
        // v1 reopens an archived session by patching its status back to active.
        val dto = patchSession(sessionId, buildJsonObject { put("status", "active") })
        val id = dto.text("id") ?: sessionId
        val nowMs = now()
        val session = synchronized(lock) {
            dtoById[id] = dto
            val projected = CoreProjection.projectSession(dto, viewById[id], contextFor(id, viewById[id], nowMs))
            val active = projected.copy(active = true, activeAt = maxOf(projected.activeAt, nowMs))
            _details.value = _details.value + (id to active)
            upsertSummary(CoreProjection.projectSessionSummary(dto, viewById[id], contextFor(id, viewById[id], nowMs)))
            active
        }
        if (id != sessionId) scheduleRefreshNow()
        return ReopenSessionResponse(ok = true, sessionId = session.id, resumed = true)
    }

    override suspend fun upsertExternalRef(sessionId: String, ref: GithubPrExternalRef) {
        val encode: (GithubPrExternalRef) -> JsonElement = { BerryJson.encodeToJsonElement(GithubPrExternalRef.serializer(), it) }
        val current = existingExternalRefs(sessionId)
        val incoming = encode(ref) as JsonObject
        val isPrimary = ref.role == "primary" || (incoming["primary"] as? JsonPrimitive)?.booleanOrNull == true
        fun key(candidate: JsonObject): String =
            (candidate.text("kind") ?: "") + ":" + (candidate.text("repo") ?: "") + "#" +
                (candidate["number"]?.toString() ?: candidate.text("url").orEmpty())
        val others = current.filter { key(it) != key(incoming) }
        val externalRefs = if (isPrimary) {
            val rest = others.map { other ->
                if (other.text("role") == "primary" || (other["primary"] as? JsonPrimitive)?.booleanOrNull == true) {
                    JsonObject(LinkedHashMap(other).apply { put("role", JsonPrimitive("secondary")); put("primary", JsonPrimitive(false)) })
                } else {
                    other
                }
            }
            listOf(JsonObject(LinkedHashMap(incoming).apply {
                put("role", JsonPrimitive("primary")); put("primary", JsonPrimitive(true))
            })) + rest
        } else {
            others + incoming
        }
        patchExternalRefs(sessionId, externalRefs)
    }

    override suspend fun removePrimaryExternalRef(sessionId: String) {
        val externalRefs = existingExternalRefs(sessionId).mapIndexed { index, ref ->
            val primary = index == 0 || ref.text("role") == "primary" || (ref["primary"] as? JsonPrimitive)?.booleanOrNull == true
            if (primary) {
                JsonObject(LinkedHashMap(ref).apply {
                    put("role", JsonPrimitive("secondary"))
                    put("primary", JsonPrimitive(false))
                })
            } else {
                ref
            }
        }
        patchExternalRefs(sessionId, externalRefs)
    }

    override suspend fun flushPersistence() {
        source.savePersistedState()
    }

    // -----------------------------------------------------------------------
    // SessionDetailStore
    // -----------------------------------------------------------------------

    override fun sessionDetail(sessionId: String): Flow<Session?> =
        _details.map { it[sessionId] }

    override fun currentDetail(sessionId: String): Session? = _details.value[sessionId]

    override suspend fun loadSessionDetail(sessionId: String): Session {
        val dto = parseObjectOrNull(source.getSessionJson(sessionId))
        // Light snapshot: the core resets and applies the session's state so
        // the view is ready for projection (a failure falls back to DTO-only).
        val outcome = runCatching { source.syncFromSnapshotLightJson(sessionId) }
            .getOrNull()
            ?.let(::parseObjectOrNull)
        val outcomeDto = outcome?.obj("session")?.takeIf { it.text("id") == sessionId }
        val effectiveDto = outcomeDto ?: dto
        val view = runCatching { source.sessionViewJson(sessionId) }
            .getOrNull()
            ?.let(::parseObjectOrNull)
        return synchronized(lock) {
            if (effectiveDto != null) dtoById[sessionId] = effectiveDto
            if (view != null) viewById[sessionId] = view
            val ctx = contextFor(sessionId, view, now())
            val session = CoreProjection.projectSession(effectiveDto, view, ctx)
            upsertSummary(CoreProjection.projectSessionSummary(effectiveDto, view, ctx))
            _details.value = _details.value + (sessionId to session)
            session
        }
    }

    override fun releaseDetail(sessionId: String) {
        synchronized(lock) {
            _details.value = _details.value - sessionId
        }
    }

    override fun unobserveDetail(sessionId: String) = Unit

    override fun updateDetailLocal(sessionId: String, transform: (Session) -> Session) {
        synchronized(lock) {
            val current = _details.value[sessionId] ?: return
            _details.value = _details.value + (sessionId to transform(current))
        }
    }

    // -----------------------------------------------------------------------
    // Internals
    // -----------------------------------------------------------------------

    private suspend fun patchSession(sessionId: String, patch: JsonObject): JsonObject =
        parseObjectOrNull(source.patchSessionJson(sessionId, patch.toString()))
            ?: throw IllegalStateException("PATCH session $sessionId returned no JSON object")

    private suspend fun existingExternalRefs(sessionId: String): List<JsonObject> {
        val dto = synchronized(lock) { dtoById[sessionId] }
            ?: runCatching { source.getSessionJson(sessionId) }.getOrNull()?.let(::parseObjectOrNull)
            ?: return emptyList()
        val refs = dto.obj("metadata")?.get("externalRefs") as? JsonArray ?: return emptyList()
        return refs.mapNotNull { it as? JsonObject }
    }

    private suspend fun patchExternalRefs(sessionId: String, externalRefs: List<JsonObject>) {
        val patch = buildJsonObject {
            put(
                "metadataPatch",
                buildJsonObject {
                    put("externalRefs", JsonArray(externalRefs))
                },
            )
        }
        applyPatchedDto(patchSession(sessionId, patch))
    }

    private suspend fun applyPatchedDto(dto: JsonObject) {
        val id = dto.text("id") ?: return
        synchronized(lock) {
            dtoById[id] = dto
            projectInto(id, dto, viewById[id])
        }
    }

    private fun isSessionNotArchived(error: Throwable): Boolean {
        var current: Throwable? = error
        val visited = HashSet<Throwable>()
        while (current != null && visited.add(current)) {
            val text = current.message.orEmpty()
            if (text.contains("session_not_archived")) return true
            current = current.cause
        }
        return false
    }

    private fun parseObjectOrNull(raw: String?): JsonObject? {
        raw ?: return null
        return runCatching { Json.parseToJsonElement(raw) as? JsonObject }.getOrNull()
    }

    private fun JsonObject.text(key: String): String? =
        (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

    private fun JsonObject.obj(key: String): JsonObject? = this[key] as? JsonObject

    private fun JsonObject.objects(key: String): List<JsonObject> =
        (this[key] as? JsonArray)?.mapNotNull { it as? JsonObject } ?: emptyList()

    private companion object {
        /** `SessionListQuery` JSON: archived sessions included, bounded page. */
        const val LIST_QUERY_JSON = """{"limit":500,"archived":"all"}"""
    }
}
