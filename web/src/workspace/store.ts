import { useMemo, useSyncExternalStore } from 'react'
import { randomId } from '@/lib/randomId'
import {
    FILES_PANEL_WIDTH_STORAGE_KEY,
    LEGACY_FILES_TAB_STORAGE_KEY,
    MAX_RECENT_CLOSED,
    WORKSPACE_PANEL_DEFAULT_WIDTH,
    WORKSPACE_PANEL_MAX_WIDTH,
    WORKSPACE_PANEL_MIN_WIDTH,
    WORKSPACE_TABS_STORAGE_PREFIX,
    WORKSPACE_TABS_VERSION,
    type ChangesSource,
    type PersistedWorkspaceState,
    type PersistedWorkspaceTab,
    type WorkspaceClosableTab,
    type WorkspaceClosedTab,
    type WorkspaceFilesTab,
    type WorkspaceChangesTab,
    type WorkspaceFileTab,
    type WorkspaceRequest,
    type WorkspaceState,
    type WorkspaceTab,
} from './types'

/** Key identifying a file tab for reuse: `path\0staged`. */
export function workspaceFileKey(path: string, staged?: boolean): string {
    return `${path}\0${staged === undefined ? '' : String(staged)}`
}

function normalizeStaged(value: unknown): boolean | undefined {
    return value === true ? true : value === false ? false : undefined
}

/** Relative, non-escaping workspace paths only (used when validating persisted tabs). */
export function isValidWorkspacePath(path: unknown): path is string {
    if (typeof path !== 'string') return false
    const trimmed = path.trim()
    if (!trimmed || trimmed.length > 4096) return false
    if (trimmed.includes('\0')) return false
    if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return false
    if (/^[A-Za-z]:[\\/]/.test(trimmed)) return false
    const segments = trimmed.split(/[/\\]+/)
    if (segments.some((segment) => segment === '..')) return false
    return true
}

function isValidChangesSource(value: unknown): value is ChangesSource {
    return value === 'unstaged' || value === 'staged' || value === 'all'
}

export function basenameOfPath(path: string | null | undefined): string {
    if (!path) return ''
    const normalized = path.replace(/[\\/]+$/, '')
    const parts = normalized.split(/[/\\]/).filter(Boolean)
    return parts.length ? parts[parts.length - 1]! : normalized
}

export function workspaceTerminalBaseName(workspacePath: string | null | undefined): string {
    return basenameOfPath(workspacePath) || 'Terminal'
}

/** Title = workspace basename, duplicates take the smallest free sequence: `name 2`, `name 3`. */
export function nextTerminalTitle(
    workspacePath: string | null | undefined,
    existingTabs: ReadonlyArray<WorkspaceTab>,
): string {
    const base = workspaceTerminalBaseName(workspacePath)
    const used = new Set(
        existingTabs
            .filter((tab): tab is Extract<WorkspaceTab, { kind: 'terminal' }> => tab.kind === 'terminal')
            .map((tab) => tab.title)
    )
    if (!used.has(base)) return base
    let n = 2
    while (used.has(`${base} ${n}`)) n += 1
    return `${base} ${n}`
}

export function workspaceTabTitle(
    tab: WorkspaceTab,
    t: (key: string, params?: Record<string, string | number>) => string,
): string {
    switch (tab.kind) {
        case 'new-tab':
            return t('workspace.tab.newTab')
        case 'files':
            return t('workspace.tab.files')
        case 'changes':
            return t('workspace.tab.changes')
        case 'file':
            return tab.title || basenameOfPath(tab.path) || t('workspace.tab.file')
        case 'terminal':
            return tab.title || t('workspace.tab.terminal')
    }
}

export function workspaceTabTypeHint(
    tab: WorkspaceTab,
    t: (key: string, params?: Record<string, string | number>) => string,
): string {
    switch (tab.kind) {
        case 'new-tab':
            return t('workspace.tabType.newTab')
        case 'files':
            return t('workspace.tabType.files')
        case 'changes':
            return t('workspace.tabType.changes')
        case 'file':
            return t('workspace.tabType.file')
        case 'terminal':
            return t('workspace.tabType.terminal')
    }
}

function isClosableTab(tab: WorkspaceTab): tab is WorkspaceClosableTab {
    return tab.kind === 'files' || tab.kind === 'changes' || tab.kind === 'file'
}

function clampWidth(value: number): number {
    if (!Number.isFinite(value)) return WORKSPACE_PANEL_DEFAULT_WIDTH
    return Math.round(Math.min(WORKSPACE_PANEL_MAX_WIDTH, Math.max(WORKSPACE_PANEL_MIN_WIDTH, value)))
}

function readStoredWidth(): number {
    try {
        if (typeof localStorage === 'undefined') return WORKSPACE_PANEL_DEFAULT_WIDTH
        const stored = localStorage.getItem(FILES_PANEL_WIDTH_STORAGE_KEY)
        if (stored) {
            const parsed = Number(stored)
            if (Number.isFinite(parsed)) return clampWidth(parsed)
        }
    } catch {
        // Storage unavailable: fall through to the default width.
    }
    return WORKSPACE_PANEL_DEFAULT_WIDTH
}

function writeStoredWidth(width: number): void {
    try {
        if (typeof localStorage === 'undefined') return
        localStorage.setItem(FILES_PANEL_WIDTH_STORAGE_KEY, String(width))
    } catch {
        // Width still applies for this page.
    }
}

/** Legacy `berry-files-tab` preference: `directories` -> Files tab, otherwise Changes. */
export function readLegacyFilesTabPreference(clear = true): 'files' | 'changes' {
    try {
        if (typeof localStorage === 'undefined') return 'changes'
        const value = localStorage.getItem(LEGACY_FILES_TAB_STORAGE_KEY)
        if (clear) localStorage.removeItem(LEGACY_FILES_TAB_STORAGE_KEY)
        return value === 'directories' ? 'files' : 'changes'
    } catch {
        return 'changes'
    }
}

export function storageKeyForSession(sessionId: string): string {
    return `${WORKSPACE_TABS_STORAGE_PREFIX}${sessionId}`
}

function sanitizePersistedTab(raw: unknown): PersistedWorkspaceTab | null {
    if (!raw || typeof raw !== 'object') return null
    const value = raw as Record<string, unknown>
    if (typeof value.id !== 'string' || value.id.length === 0 || value.id.length > 200) return null
    if (typeof value.sessionId !== 'string') return null
    if (typeof value.openedAt !== 'number' || !Number.isFinite(value.openedAt)) return null
    const title = typeof value.title === 'string' ? value.title.slice(0, 400) : ''
    switch (value.kind) {
        case 'new-tab':
            return { kind: 'new-tab', id: value.id, title, openedAt: value.openedAt, sessionId: value.sessionId }
        case 'files': {
            const query = typeof value.query === 'string' ? value.query.slice(0, 1000) : undefined
            return {
                kind: 'files',
                id: value.id,
                title,
                openedAt: value.openedAt,
                sessionId: value.sessionId,
                ...(query !== undefined ? { query } : {}),
            }
        }
        case 'changes': {
            const source = isValidChangesSource(value.source) ? value.source : undefined
            return {
                kind: 'changes',
                id: value.id,
                title,
                openedAt: value.openedAt,
                sessionId: value.sessionId,
                ...(source !== undefined ? { source } : {}),
            }
        }
        case 'file': {
            if (!isValidWorkspacePath(value.path)) return null
            const staged = normalizeStaged(value.staged)
            return {
                kind: 'file',
                id: value.id,
                title,
                openedAt: value.openedAt,
                sessionId: value.sessionId,
                path: value.path,
                ...(staged !== undefined ? { staged } : {}),
                ...(value.mode === 'file' || value.mode === 'diff' ? { mode: value.mode } : {}),
                ...(value.origin === 'chat' ? { origin: 'chat' as const } : {}),
            }
        }
        // Terminal tabs are never restored: their PTY does not survive a reload.
        default:
            return null
    }
}

export function parsePersistedWorkspace(raw: unknown): {
    tabs: WorkspaceTab[]
    activeTabId: string | null
    collapsed: boolean
} | null {
    let value: unknown = raw
    if (typeof raw === 'string') {
        try {
            value = JSON.parse(raw)
        } catch {
            return null
        }
    }
    if (!value || typeof value !== 'object') return null
    const data = value as Record<string, unknown>
    if (data.version !== WORKSPACE_TABS_VERSION) return null
    if (!Array.isArray(data.tabs)) return null

    const tabs: WorkspaceTab[] = []
    const seenIds = new Set<string>()
    for (const entry of data.tabs) {
        const tab = sanitizePersistedTab(entry)
        if (!tab) continue
        if (seenIds.has(tab.id)) continue
        if (tab.kind === 'file' && tabs.some((existing) => existing.kind === 'file' && existing.path === tab.path && normalizeStaged(existing.staged) === normalizeStaged(tab.staged))) {
            continue
        }
        seenIds.add(tab.id)
        tabs.push(tab)
    }
    if (tabs.length === 0) return null
    const activeTabId = typeof data.activeTabId === 'string' && seenIds.has(data.activeTabId)
        ? data.activeTabId
        : tabs[0]!.id
    const collapsed = data.collapsed === true
    return { tabs, activeTabId, collapsed }
}

function toPersistedTab(tab: WorkspaceTab): PersistedWorkspaceTab | null {
    if (tab.kind === 'terminal') return null
    const { ...rest } = tab
    return rest as PersistedWorkspaceTab
}

// ---------------------------------------------------------------------------
// Session workspace paths (for terminal naming and tab titles).
// ---------------------------------------------------------------------------

const sessionWorkspacePaths = new Map<string, string>()

export function registerSessionWorkspacePath(sessionId: string, workspacePath: string | null | undefined): void {
    if (!sessionId) return
    if (typeof workspacePath === 'string' && workspacePath.trim()) {
        sessionWorkspacePaths.set(sessionId, workspacePath.trim())
    }
}

export function getSessionWorkspacePath(sessionId: string): string | null {
    return sessionWorkspacePaths.get(sessionId) ?? null
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

type Listener = () => void

export class WorkspaceStore {
    readonly sessionId: string
    private state: WorkspaceState
    private listeners = new Set<Listener>()

    constructor(sessionId: string) {
        this.sessionId = sessionId
        this.state = this.loadInitialState()
    }

    getState = (): WorkspaceState => this.state

    subscribe = (listener: Listener): (() => void) => {
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
        }
    }

    private loadInitialState(): WorkspaceState {
        const width = readStoredWidth()
        const empty: WorkspaceState = {
            tabs: [],
            activeTabId: null,
            collapsed: true,
            width,
            recentClosed: [],
        }
        let raw: string | null = null
        try {
            if (typeof sessionStorage !== 'undefined') {
                raw = sessionStorage.getItem(storageKeyForSession(this.sessionId))
            }
        } catch {
            raw = null
        }
        if (!raw) return empty
        const parsed = parsePersistedWorkspace(raw)
        if (!parsed) return empty
        return {
            tabs: parsed.tabs,
            activeTabId: parsed.activeTabId,
            collapsed: parsed.collapsed,
            width,
            recentClosed: [],
        }
    }

    private notify(): void {
        for (const listener of [...this.listeners]) listener()
    }

    private persistState(state: WorkspaceState): void {
        try {
            if (typeof sessionStorage === 'undefined') return
            const tabs = state.tabs
                .map(toPersistedTab)
                .filter((tab): tab is PersistedWorkspaceTab => tab !== null)
            if (tabs.length === 0) {
                sessionStorage.removeItem(storageKeyForSession(this.sessionId))
                return
            }
            const activeStillPresent = tabs.some((tab) => tab.id === state.activeTabId)
            const payload: PersistedWorkspaceState = {
                version: WORKSPACE_TABS_VERSION,
                tabs,
                activeTabId: activeStillPresent ? state.activeTabId : (tabs[0]?.id ?? null),
                collapsed: state.collapsed,
            }
            sessionStorage.setItem(storageKeyForSession(this.sessionId), JSON.stringify(payload))
        } catch {
            // Persistence is best effort; the in-memory store keeps working.
        }
    }

    private setState(next: WorkspaceState, options?: { persist?: boolean }): void {
        this.state = next
        if (options?.persist !== false) this.persistState(next)
        this.notify()
    }

    private makeTab(
        request: Exclude<WorkspaceRequest, { kind: 'new-tab' }> | { kind: 'new-tab' },
        existingTabs: ReadonlyArray<WorkspaceTab>,
    ): WorkspaceTab {
        const id = `tab-${randomId()}`
        const openedAt = Date.now()
        const sessionId = this.sessionId
        switch (request.kind) {
            case 'new-tab':
                return { kind: 'new-tab', id, title: '', openedAt, sessionId }
            case 'files':
                return {
                    kind: 'files',
                    id,
                    title: '',
                    openedAt,
                    sessionId,
                    ...(request.query ? { query: request.query } : {}),
                }
            case 'changes':
                return {
                    kind: 'changes',
                    id,
                    title: '',
                    openedAt,
                    sessionId,
                    ...(request.source ? { source: request.source } : {}),
                }
            case 'file':
                return {
                    kind: 'file',
                    id,
                    title: basenameOfPath(request.path),
                    openedAt,
                    sessionId,
                    path: request.path,
                    ...(request.staged !== undefined ? { staged: request.staged } : {}),
                    ...(request.mode ? { mode: request.mode } : {}),
                    ...(request.origin ? { origin: request.origin } : {}),
                }
            case 'terminal':
                return {
                    kind: 'terminal',
                    id,
                    title: nextTerminalTitle(getSessionWorkspacePath(sessionId), existingTabs),
                    openedAt,
                    sessionId,
                    terminalId: `term-${sessionId}-${randomId()}`,
                }
        }
    }

    private findSingletonTab(
        request: Exclude<WorkspaceRequest, { kind: 'new-tab' | 'terminal' }>,
        tabs: ReadonlyArray<WorkspaceTab>,
    ): WorkspaceClosableTab | undefined {
        switch (request.kind) {
            case 'files':
                return tabs.find((tab): tab is WorkspaceFilesTab => tab.kind === 'files')
            case 'changes':
                return tabs.find((tab): tab is WorkspaceChangesTab => tab.kind === 'changes')
            case 'file': {
                const staged = normalizeStaged(request.staged)
                return tabs.find((tab): tab is WorkspaceFileTab => (
                    tab.kind === 'file' && tab.path === request.path && normalizeStaged(tab.staged) === staged
                ))
            }
        }
    }

    private mergeSingletonRequest<T extends WorkspaceTab>(
        tab: T,
        request: WorkspaceRequest,
    ): T {
        if (tab.kind === 'files' && request.kind === 'files' && request.query !== undefined && request.query !== tab.query) {
            return { ...tab, query: request.query } as T
        }
        if (tab.kind === 'changes' && request.kind === 'changes' && request.source !== undefined && request.source !== tab.source) {
            return { ...tab, source: request.source } as T
        }
        return tab
    }

    /** Open (or focus) a tab; an active new-tab is replaced in place for real targets. */
    openRequest = (request: WorkspaceRequest): string => {
        const current = this.state

        if (request.kind === 'new-tab') {
            const tab = this.makeTab(request, current.tabs)
            this.setState({
                ...current,
                tabs: [...current.tabs, tab],
                activeTabId: tab.id,
                collapsed: false,
            })
            return tab.id
        }

        const activeIndex = current.tabs.findIndex((tab) => tab.id === current.activeTabId)
        const activeTab = activeIndex >= 0 ? current.tabs[activeIndex] : undefined
        const activeIsNewTab = activeTab?.kind === 'new-tab'

        if (request.kind !== 'terminal') {
            const existing = this.findSingletonTab(request, current.tabs)
            if (existing) {
                let tabs: WorkspaceTab[]
                if (activeIsNewTab) {
                    tabs = current.tabs.filter((tab) => tab.id !== activeTab!.id)
                } else {
                    tabs = current.tabs
                }
                tabs = tabs.map((tab) => (tab.id === existing.id ? this.mergeSingletonRequest(tab, request) : tab))
                this.setState({
                    ...current,
                    tabs,
                    activeTabId: existing.id,
                    collapsed: false,
                })
                return existing.id
            }
        }

        const target = this.makeTab(request, current.tabs)
        let tabs: WorkspaceTab[]
        if (activeIsNewTab) {
            tabs = current.tabs.map((tab) => (tab.id === activeTab!.id ? target : tab))
        } else {
            tabs = [...current.tabs, target]
        }
        this.setState({
            ...current,
            tabs,
            activeTabId: target.id,
            collapsed: false,
        })
        return target.id
    }

    openNewTab = (): string => this.openRequest({ kind: 'new-tab' })

    replaceNewTabWith = (newTabId: string, request: Exclude<WorkspaceRequest, { kind: 'new-tab' }>): string => {
        const current = this.state
        const newTabIndex = current.tabs.findIndex((tab) => tab.id === newTabId && tab.kind === 'new-tab')
        if (newTabIndex === -1) return this.openRequest(request)

        if (request.kind !== 'terminal') {
            const existing = this.findSingletonTab(request, current.tabs)
            if (existing) {
                const tabs = current.tabs.filter((tab) => tab.id !== newTabId)
                this.setState({ ...current, tabs, activeTabId: existing.id, collapsed: false })
                return existing.id
            }
        }
        const target = this.makeTab(request, current.tabs)
        const tabs = current.tabs.map((tab, index) => (index === newTabIndex ? target : tab))
        this.setState({ ...current, tabs, activeTabId: target.id, collapsed: false })
        return target.id
    }

    activateTab = (id: string): void => {
        const current = this.state
        if (!current.tabs.some((tab) => tab.id === id)) return
        if (current.activeTabId === id && !current.collapsed) return
        this.setState({ ...current, activeTabId: id, collapsed: false })
    }

    private pushClosed(recentClosed: WorkspaceClosedTab[], closed: WorkspaceTab[]): WorkspaceClosedTab[] {
        const additions: WorkspaceClosedTab[] = closed
            .filter(isClosableTab)
            .map((tab) => ({ ...tab, closedAt: Date.now() }))
        if (additions.length === 0) return recentClosed
        return [...additions.reverse(), ...recentClosed].slice(0, MAX_RECENT_CLOSED)
    }

    closeTab = (id: string): void => {
        const current = this.state
        const index = current.tabs.findIndex((tab) => tab.id === id)
        if (index === -1) return
        const closing = current.tabs[index]!
        const tabs = current.tabs.filter((tab) => tab.id !== id)
        const recentClosed = this.pushClosed(current.recentClosed, [closing])
        if (tabs.length === 0) {
            this.setState({ ...current, tabs: [], activeTabId: null, collapsed: true, recentClosed })
            return
        }
        let activeTabId = current.activeTabId
        if (current.activeTabId === id) {
            const neighbor = tabs[index] ?? tabs[index - 1] ?? tabs[0]!
            activeTabId = neighbor.id
        }
        this.setState({ ...current, tabs, activeTabId, recentClosed })
    }

    closeOtherTabs = (id: string): void => {
        const current = this.state
        const kept = current.tabs.find((tab) => tab.id === id)
        if (!kept) return
        const closed = current.tabs.filter((tab) => tab.id !== id)
        const recentClosed = this.pushClosed(current.recentClosed, closed)
        this.setState({
            ...current,
            tabs: [kept],
            activeTabId: kept.id,
            recentClosed,
        })
    }

    closeAllTabs = (): void => {
        const current = this.state
        if (current.tabs.length === 0) return
        const recentClosed = this.pushClosed(current.recentClosed, current.tabs)
        this.setState({
            ...current,
            tabs: [],
            activeTabId: null,
            collapsed: true,
            recentClosed,
        })
    }

    reorderTab = (id: string, toIndex: number): void => {
        const current = this.state
        const fromIndex = current.tabs.findIndex((tab) => tab.id === id)
        if (fromIndex === -1) return
        const clamped = Math.max(0, Math.min(current.tabs.length - 1, toIndex))
        if (clamped === fromIndex) return
        const tabs = [...current.tabs]
        const [moved] = tabs.splice(fromIndex, 1)
        if (!moved) return
        tabs.splice(clamped, 0, moved)
        this.setState({ ...current, tabs })
    }

    reopenClosed = (closedId: string): string | null => {
        const current = this.state
        const index = current.recentClosed.findIndex((tab) => tab.id === closedId)
        if (index === -1) return null
        const closed = current.recentClosed[index]!
        const { closedAt: _closedAt, ...descriptor } = closed
        const reopened: WorkspaceClosableTab = {
            ...descriptor,
            id: `tab-${randomId()}`,
            openedAt: Date.now(),
            sessionId: this.sessionId,
        }
        const recentClosed = current.recentClosed.filter((tab) => tab.id !== closedId)
        this.setState({
            ...current,
            tabs: [...current.tabs, reopened],
            activeTabId: reopened.id,
            collapsed: false,
            recentClosed,
        })
        return reopened.id
    }

    setCollapsed = (collapsed: boolean): void => {
        const current = this.state
        if (!collapsed && current.tabs.length === 0) {
            const tab = this.makeTab({ kind: 'new-tab' }, current.tabs)
            this.setState({ ...current, tabs: [tab], activeTabId: tab.id, collapsed: false })
            return
        }
        if (current.collapsed === collapsed) return
        this.setState({ ...current, collapsed })
    }

    setWidth = (width: number): void => {
        const next = clampWidth(width)
        if (next === this.state.width) return
        writeStoredWidth(next)
        this.setState({ ...this.state, width: next }, { persist: false })
    }

    collapsePanel = (): void => {
        if (this.state.collapsed) return
        this.setState({ ...this.state, collapsed: true })
    }
}

const stores = new Map<string, WorkspaceStore>()
const MAX_WORKSPACE_STORES = 50

export function getWorkspaceStore(sessionId: string): WorkspaceStore {
    const existing = stores.get(sessionId)
    if (existing) {
        // Refresh LRU order.
        stores.delete(sessionId)
        stores.set(sessionId, existing)
        return existing
    }
    const store = new WorkspaceStore(sessionId)
    stores.set(sessionId, store)
    while (stores.size > MAX_WORKSPACE_STORES) {
        const oldestKey = stores.keys().next().value
        if (!oldestKey || oldestKey === sessionId) break
        stores.delete(oldestKey)
    }
    return store
}

export function disposeWorkspaceStore(sessionId: string): void {
    stores.delete(sessionId)
}

/** Test helper: forget every cached store so each test starts clean. */
export function __resetWorkspaceStoresForTests(): void {
    stores.clear()
    sessionWorkspacePaths.clear()
}

export type WorkspaceStoreHook = WorkspaceState & {
    openNewTab: () => string
    replaceNewTabWith: (newTabId: string, request: Exclude<WorkspaceRequest, { kind: 'new-tab' }>) => string
    openRequest: (request: WorkspaceRequest) => string
    activateTab: (id: string) => void
    closeTab: (id: string) => void
    closeOtherTabs: (id: string) => void
    closeAllTabs: () => void
    reorderTab: (id: string, toIndex: number) => void
    reopenClosed: (closedId: string) => string | null
    setCollapsed: (collapsed: boolean) => void
    setWidth: (width: number) => void
}

export function useSessionWorkspaceStore(sessionId: string): WorkspaceStoreHook {
    const store = useMemo(() => getWorkspaceStore(sessionId), [sessionId])
    const state = useSyncExternalStore(store.subscribe, store.getState, store.getState)
    return useMemo(() => ({
        ...state,
        openNewTab: store.openNewTab,
        replaceNewTabWith: store.replaceNewTabWith,
        openRequest: store.openRequest,
        activateTab: store.activateTab,
        closeTab: store.closeTab,
        closeOtherTabs: store.closeOtherTabs,
        closeAllTabs: store.closeAllTabs,
        reorderTab: store.reorderTab,
        reopenClosed: store.reopenClosed,
        setCollapsed: store.setCollapsed,
        setWidth: store.setWidth,
    }), [state, store])
}

/** Shared opener used by chat links, menus, files rows and the new-tab page. */
export function openWorkspaceTab(
    sessionId: string,
    request: WorkspaceRequest,
    options?: { workspacePath?: string | null; registerPath?: boolean },
): string {
    if (options?.workspacePath !== undefined) {
        registerSessionWorkspacePath(sessionId, options.workspacePath)
    }
    return getWorkspaceStore(sessionId).openRequest(request)
}

export function toggleWorkspacePanel(sessionId: string): void {
    const store = getWorkspaceStore(sessionId)
    store.setCollapsed(!store.getState().collapsed)
}
