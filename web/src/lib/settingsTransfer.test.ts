import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { CHAT_SHORTCUTS_STORAGE_KEY, DEFAULT_CHAT_SHORTCUTS } from './chatShortcuts'
import { exportSettings, importSettings, SETTINGS_STORAGE_KEYS } from './settingsTransfer'

/**
 * `berry*` literals in storage code that are NOT settings: data, drafts, history,
 * per-session/per-path UI state, last-used values, dismissals, device-bound
 * state, credentials, trust grants, and event names.
 */
const NOT_SETTINGS_KEYS = new Set([
    // Credentials, hub, device-bound state
    'berry_access_token::',
    // Rust Core bridge (v0.4): mode selection, hub URL, credentials and cached user identity are device-bound, not settings
    'berry_core_',
    'berry_core_mode',
    'berry_core_hub_url',
    'berry_core_access_token::',
    'berry_core_auth_kind::',
    'berry_core_user',
    'berry_hub_url',
    'berry_fallback_origins',
    'berry.push.disabled',
    'berry.push.vapidKey',
    'berry-sidebar-width',
    'berry-workspace-tabs.v1:', // session-scoped workspace tab persistence (device-local, not a setting)
    'berry-files-panel-width', // side-pane width memory (device-local layout, not exported)
    'berry.sessionLastSeen.v1', // stack: device-local per-session read watermark
    'berry-last-opened-session', // device-local row highlight memory (which session the user last opened)
    'berry_core_window_cache_rev', // device-local cache revision marker for the Rust core window cache
    'berry_client_v1:', // BerryClient wasm localStorage prefix (device-local cached state + outbox)
    'berry_client_v2', // IndexedDB database name for the async cursor/state cache (device-local, not a setting)
    'berry-client-tab-sync-v1', // BroadcastChannel name for multi-tab leader sync (not a storage key)
    'berry-client-ws-leader-v1', // Web Locks name electing the multi-tab WS leader (not a storage key)
    'berry-hide-scrollbar', // CSS utility class name in ScratchlistPanel, picked up by the berry-* scanner
    'berry_core_served_schedules:', // device-local record of the scheduled rows each session's pages were served
    'berry:shell-idle-reload-at', // device-local throttle timestamp for the shell's idle reload
    'berry_client_core::BerryClient', // doc reference (Rust type name), not a storage key
    'berry-client-core', // crate/package name in docs, not a storage key
    'berry-web-core-bridge', // CORE_BRIDGE_CLIENT_VERSION value, not a storage key
    'berry-task:', // hub prompt row id prefix for scheduled sends, not a storage key
    'berry-pin-in-progress-restored-v1', // stack: device-local one-time restore marker (not a setting)
    'berry:telemetry:device:v1', // telemetry SDK device identity (device-local, non-credential)
    'berry:telemetry:outbox:v1', // telemetry SDK failed-delivery outbox (device-local buffer)
    'berry:chunk-preload-reload-at', // device-local chunk reload throttle timestamp (lib/lazyWithRetry.ts)
    // Trust grant: an imported file must not be able to allow link schemes
    'berry-allowed-schemes',
    // Data, drafts, history, last-used values
    'berry.codexImportedSessions',
    'berry.sessionReadState.v1:',
    'berry.scratchlist.v1.',
    'berry-recent-skills',
    'berry:recentPaths',
    'berry:lastMachineId',
    'berry:newSession:agent',
    'berry:newSession:yolo',
    'berry:newSession:launchSettings:v1',
    'berry-share-transfers',
    'berry:composer-drafts',
    'berry:ask-user-question-drafts',
    'berry:new-session-form-draft',
    'berry:pending-spawn:v2:', // device-local creation receipts awaiting verification
    'berry:spawn-tab:', // tab-local pointer to the active creation request
    'berry:queued-edit-recovery',
    'berry:message-window:v2:',
    'berry:message-window:v3:', // cached transcript windows + their __lru__ index (device-local)
    'berry-timeline-cache',
    'berry-composer-drafts',
    'berry-offline-cache', // IndexedDB offline cache db name (device-local)
    'berry:aborted-sends:v1', // sends cancelled in flight, until the hub's answer settles (device-local); one list, as an earlier version kept them
    'berry:aborted-send:v2:', // the same, one entry per key
    'berry:send-outbox:v1', // sends that left the composer and are not the hub's yet (device-local)
    // Transient UI state and filters
    'berry.closed-projects.v1:',
    'berry.closed-sections.v1:', // the list's folded Pinned / In progress sections (device-local, per account)
    'berry-dir-scroll-',
    'berry-dir-expanded-',
    'berry-file-candidate',
    'berry-files-tab',
    'berry-mention-inactive-collapsed',
    'berry-session-list-machine-filter',
    'berry.scratchlist-collapsed.v1.',
    // Onboarding and dismissals
    'berry.fue.v1.',
    'berry.fue.v1.scratchlist-toggle',
    // Legacy voice protocol keys: the web client no longer reads or writes them, but the shared protocol module still names them.
    'berry-voice-personality',
    'berry-voice-context-notice',
    'berry-voice-elevenlabs',
    'berry-voice-gemini',
    'berry-voice-qwen',
    'berry-voice-id',
    'berry-voice-backend',
    'berry.scratchlist.v2.banner-dismissed.',
    'berry.scratchlist.v2.migrated.',
    // Event names, not storage keys: each is dispatched and listened to inside this app only
    'berry-app-badge-changed',
    'berry-chat-shortcuts-change',
    'berry-color-theme-change',
    'berry-composer-toolbar-layout-change',
    'berry.push.subscriptionChanged',
    'berry-session-preview-limit-changed',
    'berry-tool-card-display-mode-change',
    'berry-user-message-bg-change',
    'berry.sessionReadState.changed',
    'berry:codex-imported-sessions-updated',
    // Not storage keys: a real host name, and the export file format tags (the legacy one still imports)
    'berry-settings-', // the export download's filename prefix (berry-settings-<date>.json)
    'berry-web-settings',
    'berry-web-settings',
    'berry.supertoken.lol', // a hub entry's host, classified for telemetry (lib/telemetry/device.ts)
])

function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) return entry.name === 'test' ? [] : sourceFiles(path)
        return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : []
    })
}

describe('SETTINGS_STORAGE_KEYS', () => {
    it('classifies every berry storage key as setting or not', () => {
        const roots = [resolve(__dirname, '..'), resolve(__dirname, '../../../shared/src')]
        const found = new Set<string>()
        for (const file of roots.flatMap(sourceFiles)) {
            const source = readFileSync(file, 'utf8')
            if (!/localStorage|STORAGE_KEY/.test(source)) continue
            for (const match of source.matchAll(/['"`](berry[-._:][\w.:-]*)/g)) found.add(match[1])
        }
        const settings = new Set(SETTINGS_STORAGE_KEYS)
        const unclassified = [...found].filter((key) => !settings.has(key) && !NOT_SETTINGS_KEYS.has(key))
        expect(unclassified, 'Add new keys to SETTINGS_STORAGE_KEYS (settingsTransfer.ts) or NOT_SETTINGS_KEYS (this file)').toEqual([])
        expect(SETTINGS_STORAGE_KEYS.filter((key) => NOT_SETTINGS_KEYS.has(key))).toEqual([])
        expect(SETTINGS_STORAGE_KEYS.filter((key) => !found.has(key)), 'Stale settings keys').toEqual([])
    })
})

describe('settings export/import', () => {
    beforeEach(() => localStorage.clear())

    it.each(['berry:pending-spawn:v2:"scope":request', 'berry:spawn-tab:["scope",null]'])(
        'keeps local creation state %s out of settings transfers', (key) => {
            localStorage.setItem(key, 'original')
            const file = exportSettings()
            expect(Object.hasOwn(file.settings, key)).toBe(false)
            expect(importSettings(JSON.stringify({ ...file, settings: { [key]: 'replacement' } }))).toBe(0)
            expect(localStorage.getItem(key)).toBe('original')
        }
    )

    it('round-trips settings and ignores everything else', () => {
        localStorage.setItem('berry-appearance', 'dark')
        localStorage.setItem('berry-machine-labels', '{"m1":"Laptop"}')
        localStorage.setItem('berry_access_token::https://hub', 'secret')
        const file = exportSettings()
        expect(file.settings).toEqual({ 'berry-appearance': 'dark', 'berry-machine-labels': '{"m1":"Laptop"}' })

        localStorage.clear()
        localStorage.setItem('berry-font-scale', '1.2')
        localStorage.setItem('berry-tool-grouping-mode', 'classified') // legacy fallback must not survive import
        expect(importSettings(JSON.stringify({
            ...file,
            settings: { ...file.settings, 'berry_hub_url': 'https://evil', 'berry-lang': 42 },
        }))).toBe(2)
        expect(localStorage.getItem('berry-appearance')).toBe('dark')
        expect(localStorage.getItem('berry-machine-labels')).toBe('{"m1":"Laptop"}')
        expect(localStorage.getItem('berry-font-scale')).toBeNull()
        expect(localStorage.getItem('berry-tool-grouping-mode')).toBeNull()
        expect(localStorage.getItem('berry_hub_url')).toBeNull()
        expect(localStorage.getItem('berry-lang')).toBeNull()
    })

    it('rejects files that are not settings exports without touching storage', () => {
        localStorage.setItem('berry-appearance', 'dark')
        expect(() => importSettings('{"settings":{}}')).toThrow()
        expect(() => importSettings('{"format":"berry-web-settings","version":1,"settings":[]}')).toThrow()
        expect(() => importSettings('{"format":"berry-web-settings","version":2,"settings":{}}')).toThrow()
        expect(() => importSettings('not json')).toThrow()
        expect(localStorage.getItem('berry-appearance')).toBe('dark')
    })

    it('round-trips custom chat shortcuts', () => {
        const shortcuts = JSON.stringify({ ...DEFAULT_CHAT_SHORTCUTS, permission: null, effort: 'shift+Tab' })
        localStorage.setItem(CHAT_SHORTCUTS_STORAGE_KEY, shortcuts)
        const file = exportSettings()
        expect(file.settings[CHAT_SHORTCUTS_STORAGE_KEY]).toBe(shortcuts)

        localStorage.clear()
        expect(importSettings(JSON.stringify(file))).toBe(1)
        expect(localStorage.getItem(CHAT_SHORTCUTS_STORAGE_KEY)).toBe(shortcuts)
    })
})
