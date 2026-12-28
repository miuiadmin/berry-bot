import { useCallback, useSyncExternalStore } from 'react'

/**
 * Session list view preferences: sort key, status filter and whether
 * connected sessions sort ahead of archived ones. The sidebar list and menu
 * share this store, and preferences sync across tabs.
 */
export type SessionListSort = 'last-message' | 'created'
export type SessionListStatus = 'all' | 'active' | 'archived'

export type SessionListView = {
    sort: SessionListSort
    status: SessionListStatus
    activeFirst: boolean
    unreadOnly: boolean
    /** Compact rows: smaller agent icon, no per-row subtitle line — restores
     *  the pre-two-line list density for users who prefer more rows on screen. */
    compactRows: boolean
    /** Presence badge on the agent icon corner. Off = the icon alone carries
     *  connection state; the activity spinner/unread marks are unaffected. */
    showPresenceBadge: boolean
    /** Eager loading: poll the session list on a short interval while the tab
     *  is visible and prefetch details for active/top sessions, so the list
     *  metadata and recently-viewed session content stay fresh without
     *  clicking into each session. SSE remains the primary real-time channel;
     *  the poll is a disconnection-recovery fallback that also refreshes
     *  anything SSE missed. */
    eagerLoading: boolean
    /** Baseline mode: prefetch the detail of EVERY session in the list (not
     *  just active + top N), so clicking any session renders from cache
     *  instantly. Implies eagerLoading behavior. Designed for users who
     *  switch between many sessions and want zero click-to-content latency. */
    baselineMode: boolean
}

// Default order = creation time, no liveness tier: a session keeps its place
// in the list. Sending a message does not move its row (the old default,
// `last-message`, moved it to the front on the user's own input; that order
// is still one pick away in the list's sort menu). Pins and the archived
// sink stay explicit user actions.
export const DEFAULT_SESSION_LIST_VIEW: SessionListView = {
    sort: 'created',
    status: 'all',
    activeFirst: false,
    unreadOnly: false,
    compactRows: false,
    showPresenceBadge: true,
    eagerLoading: false,
    baselineMode: false
}

const SORT_KEY = 'berry-session-list-sort'
const STATUS_KEY = 'berry-session-list-status'
const ACTIVE_FIRST_KEY = 'berry-session-list-active-first'
const UNREAD_ONLY_KEY = 'berry-session-list-unread-only'
const COMPACT_ROWS_KEY = 'berry-session-list-compact-rows'
const SHOW_PRESENCE_BADGE_KEY = 'berry-session-list-show-presence-badge'
const EAGER_LOADING_KEY = 'berry-session-list-eager-loading'
const BASELINE_MODE_KEY = 'berry-session-list-baseline-mode'
// Pre-status "Show active sessions only" setting; read once as the default status.
const LEGACY_ACTIVE_ONLY_KEY = 'berry-show-active-sessions-only'

const SORTS: readonly SessionListSort[] = ['last-message', 'created']
const STATUSES: readonly SessionListStatus[] = ['all', 'active', 'archived']

function safeGetItem(key: string): string | null {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage.getItem(key)
    } catch {
        return null
    }
}

function safeSetItem(key: string, value: string | null): boolean {
    try {
        if (typeof localStorage === 'undefined') return false
        if (value === null) localStorage.removeItem(key)
        else localStorage.setItem(key, value)
        return true
    } catch {
        return false
    }
}

export function readSessionListView(): SessionListView {
    const sort = safeGetItem(SORT_KEY)
    const status = safeGetItem(STATUS_KEY)
    const activeFirst = safeGetItem(ACTIVE_FIRST_KEY)
    const unreadOnly = safeGetItem(UNREAD_ONLY_KEY)
    const compactRows = safeGetItem(COMPACT_ROWS_KEY)
    const showPresenceBadge = safeGetItem(SHOW_PRESENCE_BADGE_KEY)
    const eagerLoading = safeGetItem(EAGER_LOADING_KEY)
    const baselineMode = safeGetItem(BASELINE_MODE_KEY)
    return {
        sort: SORTS.includes(sort as SessionListSort) ? sort as SessionListSort : DEFAULT_SESSION_LIST_VIEW.sort,
        status: STATUSES.includes(status as SessionListStatus)
            ? status as SessionListStatus
            : safeGetItem(LEGACY_ACTIVE_ONLY_KEY) === 'true' ? 'active' : DEFAULT_SESSION_LIST_VIEW.status,
        activeFirst: activeFirst === null ? DEFAULT_SESSION_LIST_VIEW.activeFirst : activeFirst === 'true',
        unreadOnly: unreadOnly === null ? DEFAULT_SESSION_LIST_VIEW.unreadOnly : unreadOnly === 'true',
        compactRows: compactRows === null ? DEFAULT_SESSION_LIST_VIEW.compactRows : compactRows === 'true',
        showPresenceBadge: showPresenceBadge === null ? DEFAULT_SESSION_LIST_VIEW.showPresenceBadge : showPresenceBadge === 'true',
        eagerLoading: eagerLoading === null ? DEFAULT_SESSION_LIST_VIEW.eagerLoading : eagerLoading === 'true',
        baselineMode: baselineMode === null ? DEFAULT_SESSION_LIST_VIEW.baselineMode : baselineMode === 'true'
    }
}

// Snapshots are cached per raw storage value so useSyncExternalStore sees a
// stable object, while any storage change (another tab, a cleared store) is
// still picked up on the next read.
let current: { raw: string; view: SessionListView } | null = null
// Choices made while storage is unavailable still apply for this page.
let unsaved: SessionListView | null = null
const listeners = new Set<() => void>()

function getSnapshot(): SessionListView {
    if (unsaved) return unsaved
    const raw = [SORT_KEY, STATUS_KEY, ACTIVE_FIRST_KEY, UNREAD_ONLY_KEY, COMPACT_ROWS_KEY, SHOW_PRESENCE_BADGE_KEY, EAGER_LOADING_KEY, BASELINE_MODE_KEY, LEGACY_ACTIVE_ONLY_KEY].map(safeGetItem).join('\u0000')
    if (current?.raw !== raw) current = { raw, view: readSessionListView() }
    return current.view
}

function emit(): void {
    for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener)
    const onStorage = (event: StorageEvent) => {
        if (event.key !== null && event.key !== SORT_KEY && event.key !== STATUS_KEY
            && event.key !== ACTIVE_FIRST_KEY && event.key !== UNREAD_ONLY_KEY && event.key !== COMPACT_ROWS_KEY
            && event.key !== SHOW_PRESENCE_BADGE_KEY && event.key !== EAGER_LOADING_KEY && event.key !== BASELINE_MODE_KEY && event.key !== LEGACY_ACTIVE_ONLY_KEY) return
        emit()
    }
    if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)
    return () => {
        listeners.delete(listener)
        if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage)
    }
}

export function updateSessionListView(patch: Partial<SessionListView>): void {
    const next = { ...getSnapshot(), ...patch }
    // Defaults are stored as absent keys, like the other display preferences.
    let saved = true
    if (patch.sort !== undefined) {
        saved = safeSetItem(SORT_KEY, next.sort === DEFAULT_SESSION_LIST_VIEW.sort ? null : next.sort) && saved
    }
    if (patch.status !== undefined) {
        saved = safeSetItem(STATUS_KEY, next.status === DEFAULT_SESSION_LIST_VIEW.status ? null : next.status) && saved
        saved = safeSetItem(LEGACY_ACTIVE_ONLY_KEY, null) && saved
    }
    if (patch.activeFirst !== undefined) {
        saved = safeSetItem(ACTIVE_FIRST_KEY, next.activeFirst === DEFAULT_SESSION_LIST_VIEW.activeFirst ? null : String(next.activeFirst)) && saved
    }
    if (patch.unreadOnly !== undefined) {
        saved = safeSetItem(UNREAD_ONLY_KEY, next.unreadOnly === DEFAULT_SESSION_LIST_VIEW.unreadOnly ? null : String(next.unreadOnly)) && saved
    }
    if (patch.compactRows !== undefined) {
        saved = safeSetItem(COMPACT_ROWS_KEY, next.compactRows === DEFAULT_SESSION_LIST_VIEW.compactRows ? null : String(next.compactRows)) && saved
    }
    if (patch.showPresenceBadge !== undefined) {
        saved = safeSetItem(SHOW_PRESENCE_BADGE_KEY, next.showPresenceBadge === DEFAULT_SESSION_LIST_VIEW.showPresenceBadge ? null : String(next.showPresenceBadge)) && saved
    }
    if (patch.eagerLoading !== undefined) {
        saved = safeSetItem(EAGER_LOADING_KEY, next.eagerLoading === DEFAULT_SESSION_LIST_VIEW.eagerLoading ? null : String(next.eagerLoading)) && saved
    }
    if (patch.baselineMode !== undefined) {
        saved = safeSetItem(BASELINE_MODE_KEY, next.baselineMode === DEFAULT_SESSION_LIST_VIEW.baselineMode ? null : String(next.baselineMode)) && saved
    }
    unsaved = saved ? null : next
    emit()
}

export function isDefaultSessionListView(view: SessionListView): boolean {
    return view.sort === DEFAULT_SESSION_LIST_VIEW.sort
        && view.status === DEFAULT_SESSION_LIST_VIEW.status
        && view.activeFirst === DEFAULT_SESSION_LIST_VIEW.activeFirst
        && view.unreadOnly === DEFAULT_SESSION_LIST_VIEW.unreadOnly
        && view.compactRows === DEFAULT_SESSION_LIST_VIEW.compactRows
        && view.showPresenceBadge === DEFAULT_SESSION_LIST_VIEW.showPresenceBadge
        && view.eagerLoading === DEFAULT_SESSION_LIST_VIEW.eagerLoading
        && view.baselineMode === DEFAULT_SESSION_LIST_VIEW.baselineMode
}

export function useSessionListView(): {
    view: SessionListView
    setView: (patch: Partial<SessionListView>) => void
} {
    const view = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    const setView = useCallback((patch: Partial<SessionListView>) => updateSessionListView(patch), [])
    return { view, setView }
}
