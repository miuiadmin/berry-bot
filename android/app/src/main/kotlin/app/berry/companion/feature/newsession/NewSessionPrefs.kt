package app.berry.companion.feature.newsession

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.stringPreferencesKey
import app.berry.companion.di.DataStoreChatDrafts
import app.berry.protocol.wire.BerryJson
import app.berry.protocol.wire.SpawnSessionRequest
import kotlinx.serialization.encodeToString
import java.io.IOException
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.first
import kotlinx.serialization.Serializable

/**
 * Create-form persistence: last-used machine + per-machine recent paths
 * (web `useRecentPaths`, localStorage → DataStore here) and the in-progress
 * form draft (web `newSessionFormDraft.ts`, sessionStorage → DataStore) so
 * backing out of the screen loses nothing.
 */
@Serializable
data class NewSessionPrefsData(
    val lastMachineId: String? = null,
    /**
     * The agent picked last (web `berry:newSession:agent`, saved on every pick): the form opens on it, and while
     * it is there the hub's default agent is not applied (2026-12-04, batch 44).
     */
    val lastAgent: String? = null,
    /** Machine id → most-recent-first spawn directories (cap [NewSessionLogic.MAX_RECENT_PATHS]). */
    val recentPaths: Map<String, List<String>> = emptyMap(),
    /**
     * Machine id → agent flavor → remembered launch defaults (web
     * `berry:newSession:launchSettings:v1:<machine>:<agent>`). Written only
     * after a successful spawn; stale shapes degrade field-by-field in
     * [NewSessionLogic.resolvePreferredLaunchSettings], never crash.
     */
    val launchSettings: Map<String, Map<String, PreferredLaunchSettings>> = emptyMap(),
)

/**
 * Remembered launch defaults for one `(machineId, agentFlavor)` pair — the
 * DataStore port of web `PreferredLaunchSettings`
 * (`web/src/components/NewSession/preferences.ts`). Field defaults mirror the
 * [NewSessionForm] sentinels; `cursorSelectedBase` rides the dual picker's
 * base row and `serviceTier` is remembered only while codex's fast tier was
 * visible at create time (both per the web save/load rules).
 */
@Serializable
data class PreferredLaunchSettings(
    /** `'auto'` = no explicit model. */
    val model: String = "auto",
    /** Cursor only: the dual picker's base row (web `cursorSelectedBase`); wire lives in [NewSessionForm.model]. */
    val cursorSelectedBase: String = "auto",
    /** Claude launch effort; `'auto'` = omit. */
    val effort: String = "auto",
    /** Codex-family reasoning effort; `'default'` = omit. */
    val modelReasoningEffort: String = "default",
    /** Codex only (`'fast' | 'standard'`); saved while the fast tier was visible, dropped for other flavors. */
    val serviceTier: String? = null,
    /**
     * Only written for shared-permission-mode flavors
     * ([NewSessionLogic.usesSharedPermissionModeState]); null otherwise.
     */
    val permissionMode: String? = null,
)

/** The exact target and local original survive cancellation, process loss and a changed machine list. */
@Serializable
data class PendingCreation(
    val form: NewSessionForm,
    val request: SpawnSessionRequest,
    val shareBatchId: String? = null,
    val sessionId: String? = null,
) {
    val machineId get() = requireNotNull(form.machineId)
    val requestId get() = requireNotNull(request.requestId)
}

interface NewSessionPrefs {
    suspend fun creations(): List<PendingCreation>
    suspend fun begin(creation: PendingCreation, known: List<PendingCreation>)
    suspend fun confirm(creation: PendingCreation, sessionId: String)
    suspend fun remove(creation: PendingCreation)
    suspend fun readPrefs(): NewSessionPrefsData
    suspend fun writePrefs(data: NewSessionPrefsData)

    /** Null when no draft is stored (or it fails to decode). */
    suspend fun readDraft(): NewSessionForm?
    suspend fun writeDraft(draft: NewSessionForm)
    suspend fun clearDraft()
}

/** Production uses the same account-scoped DataStore as the composer for an atomic handoff. */
class DataStoreNewSessionPrefs(
    private val dataStore: DataStore<Preferences>,
    private val account: String = "",
) : NewSessionPrefs {
    private val prefsKey = if (account.isEmpty()) PREFS_KEY else stringPreferencesKey("new_session_prefs:$account")
    private val draftKey = if (account.isEmpty()) DRAFT_KEY else stringPreferencesKey("new_session_draft:$account")
    private val pendingKey = stringPreferencesKey("pending_creations:$account")
    private val drafts = DataStoreChatDrafts(dataStore, account)

    // Navigation, a durable share binding and the first send are separate acknowledgements.
    // Clear each obligation only after its own write. Either acknowledgement may arrive first.
    val chatDrafts = object : app.berry.companion.feature.chat.composer.ChatDrafts by drafts {
        override suspend fun afterOutboxCommit(sessionId: String, clearDraft: Boolean) {
            dataStore.edit { prefs ->
                if (clearDraft) drafts.clearInTransaction(prefs, sessionId)
                val current = pending(prefs)
                val next = current.mapNotNull { item ->
                    when {
                        item.sessionId != sessionId || item.form.firstDraft.isBlank() -> item
                        item.shareBatchId == null -> null
                        else -> item.copy(form = item.form.copy(firstDraft = ""))
                    }
                }
                if (next != current) prefs[pendingKey] = BerryJson.encodeToString(next)
            }
        }
    }

    suspend fun finishNavigation(receipt: PendingCreation, boundBatch: String?) {
        require(receipt.sessionId != null && receipt.shareBatchId == boundBatch)
        dataStore.edit { prefs ->
            val current = pending(prefs)
            val next = current.mapNotNull { item ->
                when {
                    item.requestId != receipt.requestId || item.sessionId != receipt.sessionId ||
                        item.shareBatchId != boundBatch -> item
                    item.form.firstDraft.isBlank() -> null
                    else -> item.copy(shareBatchId = null)
                }
            }
            if (next != current) prefs[pendingKey] = BerryJson.encodeToString(next)
        }
    }

    // Never interpret an unreadable journal as permission to start a new process.
    private fun pending(prefs: Preferences): List<PendingCreation> =
        prefs[pendingKey]?.let { BerryJson.decodeFromString<List<PendingCreation>>(it) } ?: emptyList()

    override suspend fun creations() = pending(dataStore.data.first())

    override suspend fun begin(creation: PendingCreation, known: List<PendingCreation>) {
        dataStore.edit { prefs ->
            val current = pending(prefs)
            check(current == known && current.none { it.requestId == creation.requestId })
            prefs[pendingKey] = BerryJson.encodeToString(current + creation)
            prefs.remove(draftKey)
        }
    }

    override suspend fun confirm(creation: PendingCreation, sessionId: String) {
        require(sessionId.isNotBlank() && creation.sessionId == null)
        dataStore.edit { prefs ->
            val current = pending(prefs)
            check(creation in current)
            drafts.bindFirstDraft(prefs, sessionId, creation.form.firstDraft)
            prefs[pendingKey] = BerryJson.encodeToString(current.map {
                if (it == creation) it.copy(sessionId = sessionId) else it
            })
        }
    }

    override suspend fun remove(creation: PendingCreation) {
        dataStore.edit { prefs ->
            val current = pending(prefs)
            check(creation in current)
            prefs[pendingKey] = BerryJson.encodeToString(current - creation)
            if (creation.sessionId == null && prefs[draftKey] == null) {
                prefs[draftKey] = BerryJson.encodeToString(creation.form)
            }
        }
    }

    override suspend fun readPrefs(): NewSessionPrefsData =
        decode(read(prefsKey), NewSessionPrefsData.serializer()) ?: NewSessionPrefsData()

    override suspend fun writePrefs(data: NewSessionPrefsData) {
        dataStore.edit { it[prefsKey] = BerryJson.encodeToString(NewSessionPrefsData.serializer(), data) }
    }

    override suspend fun readDraft(): NewSessionForm? =
        decode(read(draftKey), NewSessionForm.serializer())

    override suspend fun writeDraft(draft: NewSessionForm) {
        dataStore.edit { it[draftKey] = BerryJson.encodeToString(NewSessionForm.serializer(), draft) }
    }

    override suspend fun clearDraft() {
        dataStore.edit { it.remove(draftKey) }
    }

    private suspend fun read(key: Preferences.Key<String>): String? =
        dataStore.data
            .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }
            .first()[key]

    private fun <T> decode(raw: String?, serializer: kotlinx.serialization.KSerializer<T>): T? {
        if (raw.isNullOrEmpty()) return null
        return try {
            BerryJson.decodeFromString(serializer, raw)
        } catch (_: Exception) {
            null
        }
    }

    companion object {
        val PREFS_KEY: Preferences.Key<String> = stringPreferencesKey("new_session_prefs")
        val DRAFT_KEY: Preferences.Key<String> = stringPreferencesKey("new_session_draft")
    }
}
