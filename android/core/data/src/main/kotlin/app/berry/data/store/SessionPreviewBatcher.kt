package app.berry.data.store

import app.berry.protocol.wire.PREVIEW_ITEM_MAX_BYTES
import app.berry.protocol.wire.PreviewBatchItem
import app.berry.protocol.wire.PreviewBatchQuery
import app.berry.protocol.wire.PreviewBatchResponse
import app.berry.protocol.wire.TIMELINE_BATCH_MAX
import app.berry.protocol.wire.timelineSessionKeyValid

/**
 * Batched provisional preview prewarm (`POST /api/sessions/previews`,
 * `previewBatch` capability) — the batch twin of [BerryApi.warmMessages]
 * warmup: one request provisions first-paint material for the head of a warm
 * plan (up to [TIMELINE_BATCH_MAX] sessions) instead of one GET each.
 *
 * What a preview is *not*: the answer is a fixed 20-row latest-direction page
 * without a read-through bound. It can only ever become provisional
 * cold-paint material in [WarmSessionCache] (`coldPaintFromWarmCache`) — it
 * never enters a window, never certifies a cursor, and never replaces the
 * authoritative tail sync that runs when the session is actually opened.
 *
 * Budget and preemption contract (the same envelope the per-session warmup
 * obeys):
 * - An item is only requested when its session still fits the warm prefix
 *   budget ([WarmSessionCache.fitsPrefix]) — a batched tail session must not
 *   evict a higher-priority prefix entry. A `changed` item the hub let grow
 *   past [PREVIEW_ITEM_MAX_BYTES] is not saved; it stays on the per-session
 *   warmup path.
 * - The pass yields without spending a network slot while the foreground is
 *   busy ([isForegroundBusy]); already-warm sessions are served from the
 *   index without any request.
 * - `deferred` and `unavailable` answers are recorded as attempts: they are
 *   **never** immediately retried with the per-session GET — on a large plan
 *   that would re-amplify into exactly the request storm batching exists to
 *   avoid. The next plan pass re-batches them cheaply; a version change
 *   re-arms the ordinary path.
 * - A `hit` is bound to the *old* version its token was saved with: it
 *   confirms the cached page of that version is still the content, so the
 *   round is recorded as an attempt (no duplicate per-session GET). A hit
 *   whose old row was evicted — or that landed on a stale version — is not
 *   warm; the per-session path refetches.
 *
 * Base tokens (`next`) rotate in memory only — never persisted, never reused
 * across scope switches, expiring after [BASE_TOKEN_TTL_MS] — and are kept
 * strictly while the local cache holds the content the token describes: each
 * token is bound to the warm-version of the row it was issued for.
 */
class SessionPreviewBatcher(
    private val previewSessions: suspend (List<PreviewBatchQuery.Item>, Int?) -> PreviewBatchResponse?,
    private val warmCache: WarmSessionCache,
    private val isForegroundBusy: () -> Boolean = { false },
    private val clockMs: () -> Long = System::currentTimeMillis,
    private val baseTokenTtlMs: Long = BASE_TOKEN_TTL_MS,
) {
    /** A `next` token plus the warm-version of the local row it describes. */
    private data class BaseToken(val token: String, val version: String, val atMs: Long)

    private val baseTokens = LinkedHashMap<String, BaseToken>()

    /**
     * Prewarm the head of a warm plan. [candidates] is the plan's *gated*
     * ordered sessionId → warm-version map (sessions the caller would itself
     * consider warming); [planVersions] is the original plan table — the
     * prefix budget is always judged against it, never against the filtered
     * subset. The first [TIMELINE_BATCH_MAX] candidates the request contract
     * can express, that are not already warm and still fit the prefix
     * budget, are batched into one request.
     *
     * Returns the sessionIds the caller should record as warm attempts:
     * already warm, saved by this pass, or answered `deferred`/`unavailable`
     * (no immediate per-session retry). Every other session of the plan
     * keeps flowing through the ordinary per-session warmup.
     */
    suspend fun prewarm(candidates: Map<String, String>, planVersions: Map<String, String>): Set<String> {
        val attempted = LinkedHashSet<String>()
        val requested = LinkedHashMap<String, String>()
        for ((sessionId, version) in candidates) {
            if (requested.size >= TIMELINE_BATCH_MAX) break
            // Warmup *selection*: an id the request contract cannot express is
            // not silently repaired — the session simply stays on the
            // per-session warmup path.
            if (sessionId.isBlank() || version.isBlank() || !timelineSessionKeyValid(sessionId)) continue
            if (warmCache.hasVersion(sessionId, version)) {
                // Served from the compact index: no request, no body read.
                attempted.add(sessionId)
                continue
            }
            if (!warmCache.fitsPrefix(planVersions, sessionId)) continue
            requested[sessionId] = version
        }
        // One foreground check gates the single network slot this pass spends.
        if (requested.isEmpty() || isForegroundBusy()) return attempted

        val items = requested.keys.map { sessionId ->
            PreviewBatchQuery.Item(sessionId = sessionId, base = currentBaseToken(sessionId))
        }
        val response = previewSessions(items, null) ?: return attempted
        for (item in response.items) {
            val version = requested[item.sessionId] ?: continue
            when (item) {
                is PreviewBatchItem.Changed -> {
                    // The per-item cap keeps preview material cheap; an item the
                    // hub let grow past it stays on the per-session warmup path.
                    val withinItemCap = WarmSessionCache.estimateWarmResponseBytes(
                        item.data,
                        PREVIEW_ITEM_MAX_BYTES + 1L,
                    ) <= PREVIEW_ITEM_MAX_BYTES
                    if (withinItemCap && warmCache.save(sessionId = item.sessionId, version = version, response = item.data)) {
                        // A token is kept only once the cache holds the content it describes,
                        // bound to the warm-version of the row it was issued for.
                        rememberBaseToken(item.sessionId, item.next, version)
                        attempted.add(item.sessionId)
                    }
                }
                is PreviewBatchItem.Hit -> {
                    // The token is bound to the *old* version its row was saved under; the
                    // hit confirms that page is still the content. Holding it means no
                    // duplicate per-session GET this round — merely an attempt. Without the
                    // old row (evicted, or no token was ever sent) the per-session path
                    // refetches normally.
                    val bound = baseTokens[item.sessionId]
                    if (bound != null && warmCache.hasVersion(item.sessionId, bound.version)) {
                        rememberBaseToken(item.sessionId, item.next, bound.version)
                        attempted.add(item.sessionId)
                    }
                }
                // Recorded as attempts: never retried through the big per-session
                // GET this pass — the next plan re-batches them instead.
                is PreviewBatchItem.Unavailable, is PreviewBatchItem.Deferred -> {
                    attempted.add(item.sessionId)
                }
            }
        }
        return attempted
    }

    private fun currentBaseToken(sessionId: String): String? {
        val entry = baseTokens[sessionId] ?: return null
        if (clockMs() - entry.atMs >= baseTokenTtlMs) {
            baseTokens.remove(sessionId)
            return null
        }
        return entry.token
    }

    private fun rememberBaseToken(sessionId: String, token: String, version: String) {
        if (sessionId.isBlank() || token.isBlank() || version.isBlank()) return
        baseTokens.remove(sessionId)
        baseTokens[sessionId] = BaseToken(token, version, clockMs())
        while (baseTokens.size > BASE_TOKEN_LIMIT) {
            baseTokens.keys.firstOrNull()?.let { baseTokens.remove(it) }
        }
    }

    /** Drop every in-memory token (scope/account switch, tests). */
    fun clearBaseTokens() = baseTokens.clear()

    companion object {
        /** Mirrors the tail base TTL (`TAIL_BASE_TTL_NANOS`, 5 minutes). */
        const val BASE_TOKEN_TTL_MS: Long = 5L * 60L * 1000L

        /** In-memory token ceiling: the warm cache's `perScope` (50) bounds disk, this bounds memory. */
        private const val BASE_TOKEN_LIMIT = 50
    }
}
