package app.berry.companion.feature.settings

import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.stringPreferencesKey
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The 54 distinct entries in Web's `lib/settingsTransfer.ts` v1, not every
 * `berry*` key — plus the P6q mention fold, kept under the web's own
 * localStorage key so a backup of either client can carry it.
 */
internal enum class WebSettingsKey(val storageKey: String, val webOnly: Boolean = false) {
    APPEARANCE("berry-appearance"),
    COLOR_THEME("berry-color-theme"),
    THEME_COLORS("berry-theme-colors"),
    FONT_SCALE("berry-font-scale"),
    TERMINAL_FONT_SIZE("berry-terminal-font-size"),
    LANGUAGE("berry-lang"),
    GROUP_SETTINGS("berry.groupSettings.v1"),
    CODE_WRAP("berry-code-wrap"),
    TOOL_CARD_MODE("berry-tool-card-display-mode"),
    LEGACY_TOOL_GROUPING("berry-tool-grouping-mode"),
    LEGACY_TERMINAL_TOOL_MODE("berry-terminal-tool-display-mode"),
    TOOL_GROUP_BACKGROUND("berry-tool-group-bg"),
    USER_MESSAGE_BACKGROUND("berry-user-message-bg"),
    CONCISE_CHAT("berry-concise-chat-mode"),
    REASONING_COLLAPSED("berry-reasoning-collapsed"),
    EXPLORATION_COLLAPSED("berry-codex-exploration-collapsed"),
    HEADER_METADATA("berry-session-header-metadata"),
    MARKDOWN_MODE("berry.filePreview.markdownMode.v1"),
    CHAT_SHORTCUTS("berry-chat-shortcuts"),
    COMPOSER_ENTER("berry-composer-enter-behavior"),
    COMPOSER_TOOLBAR("berry-composer-toolbar-layout"),
    RICH_MENTIONS("berry.composer.richMentions", webOnly = true),
    EXTERNAL_LINKS_NEW_TAB("berry-open-external-links-in-new-tab", webOnly = true),
    AUTO_BRIDGE_MODEL_ERRORS("berry-auto-bridge-transient-model-errors", webOnly = true),
    SESSION_EXPORT_FORMAT("berry.sessionExportFormat"),
    APP_BADGE("berry-app-badge-enabled"),
    /** 对话页自动加载图片/附件预览（web `berry-auto-load-chat-media`，默认开，落后端一起带走）。 */
    AUTO_LOAD_CHAT_MEDIA("berry-auto-load-chat-media"),
    KEEP_UNREAD("berry-keep-unread-sessions-visible"),
    /** Native since P6h (`DisplaySettings.smoothIndicators`): a real key, exported and imported like the rest. */
    SMOOTH_LIST_INDICATORS("berry-smooth-list-indicators"),
    PIN_IN_PROGRESS("berry-pin-in-progress-sessions"),
    SESSION_STATUS_MODE("berry-session-list-status-mode"),
    SESSION_STATUS("berry-session-list-status"),
    COMPACT_ROWS("berry-session-list-compact-rows"),
    SHOW_PRESENCE_BADGE("berry-session-list-show-presence-badge"),
    EAGER_LOADING("berry-session-list-eager-loading"),
    BASELINE_LOADING("berry-session-list-baseline-mode"),
    SESSION_SORT("berry-session-list-sort"),
    SESSION_ACTIVE_FIRST("berry-session-list-active-first"),
    SESSION_UNREAD_ONLY("berry-session-list-unread-only"),
    LEGACY_ACTIVE_ONLY("berry-show-active-sessions-only"),
    SESSION_PREVIEW_LIMIT("berry-session-preview-limit"),
    MACHINE_LABELS("berry-machine-labels"),
    DIRECTORY_SORT("berry-directory-sort"),
    SHOW_HIDDEN("berry:workspaceBrowserShowHidden"),
    VOICE_MODE("berry-voice-mode"),
    VOICE_LANGUAGE("berry-voice-lang"),
    VOICE_PROACTIVE("berry-voice-proactive"),
    TRANSCRIPTION_PROVIDER("berry-transcription-provider"),
    TRANSCRIPTION_MODE("berry-transcription-mode"),
    VOICE_BACKEND("berry-voice-backend"),
    ELEVENLABS_VOICE("berry-voice-elevenlabs"),
    GEMINI_VOICE("berry-voice-gemini"),
    QWEN_VOICE("berry-voice-qwen"),
    LEGACY_ELEVENLABS_VOICE("berry-voice-id"),
    VOICE_PERSONALITY("berry-voice-personality"),

    /**
     * First-sighting acknowledgements (P6i, web `useFue`): the web's own
     * localStorage keys, so a backup built on one client carries a dismissed
     * explainer to the other instead of showing it again — and a Web export
     * imports as "acknowledged" here. Native now, so not `webOnly`.
     */
    FUE_SESSION_LIST_VIEW_MENU("berry.fue.v1.session-list-view-menu"),
    FUE_SESSION_LIST_SEARCH_SCOPE("berry.fue.v1.session-list-search-scope"),

    /** P6l: the composer's three first-sightings and the rename padlock's. */
    FUE_RICH_COMPOSER_MENTIONS("berry.fue.v1.rich-composer-mentions"),
    FUE_SCRATCHLIST_TOGGLE("berry.fue.v1.scratchlist-toggle"),
    FUE_COMPOSER_TERMINAL_TO_AGENT("berry.fue.v1.composer-terminal-to-agent"),
    FUE_SESSION_TITLE_LOCK("berry.fue.v1.session-title-lock"),

    /**
     * P6q: the `@` list's inactive fold (web `useMentionInactiveCollapsed`).
     * Native now, so a backup carries the fold both ways: present as `true`
     * when folded, absent when unfolded, exactly as the web's localStorage key
     * behaves.
     */
    MENTION_INACTIVE_COLLAPSED("berry-mention-inactive-collapsed"),
}

internal fun JsonObject.string(key: String): String? = (get(key) as? JsonPrimitive)
    ?.takeIf { it.isString }?.content

internal fun String.asSettingsObject(): JsonObject? =
    runCatching { Json.parseToJsonElement(this) as? JsonObject }.getOrNull()

/**
 * Backup-only residuals in one preference blob. Copy only classified v1 keys, or the individually
 * sanitized Web-only parts of a shared setting. Nothing here is applied to Android features.
 */
internal object SettingsBackupPassthrough {
    fun read(prefs: Preferences): Map<WebSettingsKey, String> {
        val obj = prefs[KEY]?.asSettingsObject() ?: return emptyMap()
        return selectWebResiduals { obj.string(it.storageKey) }
    }

    fun prepare(settings: Map<WebSettingsKey, String>): String? {
        val values = selectWebResiduals(settings::get)
        if (values.isEmpty()) return null
        return buildJsonObject { values.forEach { (key, value) -> put(key.storageKey, value) } }.toString()
    }

    fun write(prefs: MutablePreferences, raw: String?) {
        if (raw == null) prefs.remove(KEY) else prefs[KEY] = raw
    }

    private val KEY = stringPreferencesKey("web_settings_backup_residuals_v1")
}

/** Per-key bound for opaque Web-only settings; structured residuals have their own field limits. */
private const val MAX_WEB_ONLY_VALUE_BYTES = 64 * 1024

private fun selectWebResiduals(valueOf: (WebSettingsKey) -> String?): Map<WebSettingsKey, String> = buildMap {
    for (key in WebSettingsKey.entries) {
        val value = valueOf(key) ?: continue
        val residual = when {
            key.webOnly -> value.takeIf { it.length <= MAX_WEB_ONLY_VALUE_BYTES && it.toByteArray().size <= MAX_WEB_ONLY_VALUE_BYTES }
            key == WebSettingsKey.TOOL_GROUP_BACKGROUND || key == WebSettingsKey.USER_MESSAGE_BACKGROUND ->
                // A valid custom color is applied natively now; only a malformed
                // custom value stays here so the next export can still round-trip it.
                value.takeIf { it.startsWith("custom:") && !ChatSurfaceColor.fromStorageKey(it).isCustom }
            key == WebSettingsKey.COMPOSER_TOOLBAR -> SettingsBackupValueCodecs.toolbarResidual(value)
            key == WebSettingsKey.VOICE_PERSONALITY -> SettingsBackupValueCodecs.voicePersonalityResidual(value)
            else -> null
        }
        if (residual != null) put(key, residual)
    }
}
