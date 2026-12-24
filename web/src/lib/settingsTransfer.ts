import { VOICE_PERSONALITY_STORAGE_KEY } from '@berry/protocol/voice-personality'
import { LEGACY_ELEVENLABS_VOICE_STORAGE_KEY, VOICE_BACKEND_PREFERENCE_STORAGE_KEY, VOICE_PICKER_STORAGE_KEYS } from '@berry/protocol/voicePickerCatalog'
import { CHAT_SHORTCUTS_STORAGE_KEY } from './chatShortcuts'

/**
 * localStorage keys that hold user settings, i.e. values the user chose to
 * configure the app that make sense on another browser on the same hub,
 * plus legacy keys a setting still falls back to. Only these keys are
 * exported or imported.
 *
 * Adding a `berry*` storage key? Put it here if it is a setting, otherwise in
 * NOT_SETTINGS_KEYS in settingsTransfer.test.ts. That test fails on unclassified keys.
 */
export const SETTINGS_STORAGE_KEYS: readonly string[] = [
    // Display
    'berry-appearance',
    'berry-color-theme',
    'berry-theme-colors',
    'berry-font-scale',
    'berry-terminal-font-size',
    'berry-lang',
    'berry.groupSettings.v1', // stack: project-group pin/rename display names
    'berry-code-wrap',
    'berry-tool-card-display-mode',
    'berry-tool-grouping-mode', // legacy fallbacks, still read when the key above is unset
    'berry-terminal-tool-display-mode',
    'berry-tool-group-bg',
    'berry-user-message-bg',
    'berry-concise-chat-mode',
    'berry-reasoning-collapsed',
    'berry-codex-exploration-collapsed',
    'berry-session-header-metadata',
    'berry.filePreview.markdownMode.v1',
    // Chat and composer
    CHAT_SHORTCUTS_STORAGE_KEY,
    'berry-composer-enter-behavior',
    'berry-composer-toolbar-layout',
    'berry.composer.richMentions',
    'berry-open-external-links-in-new-tab',
    // 对话页是否自动加载图片/附件预览（显示设置里那个开关）
    'berry-auto-load-chat-media',
    'berry-auto-bridge-transient-model-errors',
    'berry.sessionExportFormat',
    // Sessions, machines, files
    'berry-app-badge-enabled',
    'berry-keep-unread-sessions-visible',
    'berry-smooth-list-indicators',
    'berry-pin-in-progress-sessions',
    'berry-session-list-status-mode',
    // Where the top status column sits: in place above the page, or floating over it.
    'berry-status-stack-mode',
    'berry-session-list-status',
    'berry-session-list-compact-rows',
    'berry-session-list-show-presence-badge',
    'berry-smooth-list-indicators',
    'berry-session-list-eager-loading',
    'berry-session-list-baseline-mode',
    'berry-session-list-sort',
    'berry-session-list-active-first',
    'berry-session-list-unread-only',
    'berry-show-active-sessions-only', // legacy fallback for berry-session-list-status
    'berry-session-preview-limit',
    'berry-machine-labels',
    'berry-directory-sort',
    'berry:workspaceBrowserShowHidden',
    // Voice
    'berry-voice-mode',
    'berry-voice-lang',
    'berry-voice-proactive',
    'berry-transcription-provider',
    'berry-transcription-mode',
    VOICE_BACKEND_PREFERENCE_STORAGE_KEY,
    ...Object.values(VOICE_PICKER_STORAGE_KEYS),
    LEGACY_ELEVENLABS_VOICE_STORAGE_KEY,
    VOICE_PERSONALITY_STORAGE_KEY,
]

const FORMAT = 'berry-web-settings'
/** Files exported before the rename carry the old tag; they import the same way. */
const LEGACY_FORMAT = 'berry-web-settings'

export type SettingsFile = {
    format: typeof FORMAT
    version: 1
    exportedAt: string
    settings: Record<string, string>
}

export function exportSettings(storage: Storage = localStorage): SettingsFile {
    const settings: Record<string, string> = {}
    for (const key of SETTINGS_STORAGE_KEYS) {
        const value = storage.getItem(key)
        if (value !== null) settings[key] = value
    }
    return { format: FORMAT, version: 1, exportedAt: new Date().toISOString(), settings }
}

/**
 * Replaces every settings key with the file's value; keys absent from the file
 * are removed (back to default). Unknown keys and non-string values are ignored.
 * Throws if the text is not a settings file; storage is untouched in that case.
 */
export function importSettings(text: string, storage: Storage = localStorage): number {
    const parsed: unknown = JSON.parse(text)
    const file = parsed as Partial<SettingsFile> | null
    if (
        typeof file !== 'object' || file === null
        || (file.format !== FORMAT && file.format !== LEGACY_FORMAT) || file.version !== 1
        || typeof file.settings !== 'object' || file.settings === null || Array.isArray(file.settings)
    ) {
        throw new Error('Not a Berry Bot settings file')
    }
    const settings = file.settings
    let applied = 0
    for (const key of SETTINGS_STORAGE_KEYS) {
        const value = Object.hasOwn(settings, key) ? settings[key] : undefined
        if (typeof value === 'string') {
            storage.setItem(key, value)
            applied += 1
        } else {
            storage.removeItem(key)
        }
    }
    return applied
}
