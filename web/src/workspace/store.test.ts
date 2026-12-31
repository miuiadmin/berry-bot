import { beforeEach, describe, expect, it } from 'vitest'
import {
    __resetWorkspaceStoresForTests,
    getWorkspaceStore,
    openWorkspaceTab,
    parsePersistedWorkspace,
    readLegacyFilesTabPreference,
    registerSessionWorkspacePath,
    storageKeyForSession,
    useSessionWorkspaceStore,
    workspaceFileKey,
    workspaceTabTitle,
} from './store'
import { FILES_PANEL_WIDTH_STORAGE_KEY, LEGACY_FILES_TAB_STORAGE_KEY, WORKSPACE_TABS_STORAGE_PREFIX } from './types'

const SESSION = 'session-1'

describe('workspace store', () => {
    beforeEach(() => {
        __resetWorkspaceStoresForTests()
        localStorage.clear()
        sessionStorage.clear()
        registerSessionWorkspacePath(SESSION, '/work/project')
    })

    it('starts collapsed with no tabs and adds a new-tab when expanded', () => {
        const store = getWorkspaceStore(SESSION)
        expect(store.getState()).toMatchObject({ tabs: [], activeTabId: null, collapsed: true, recentClosed: [] })
        store.setCollapsed(false)
        const state = store.getState()
        expect(state.collapsed).toBe(false)
        expect(state.tabs).toHaveLength(1)
        expect(state.tabs[0]?.kind).toBe('new-tab')
        expect(state.activeTabId).toBe(state.tabs[0]?.id)
    })

    it('replaces the active new-tab in place instead of stacking tabs', () => {
        const store = getWorkspaceStore(SESSION)
        store.setCollapsed(false)
        const newTab = store.getState().tabs[0]!
        store.openRequest({ kind: 'file', path: 'src/a.ts', mode: 'file' })
        const state = store.getState()
        expect(state.tabs).toHaveLength(1)
        expect(state.tabs[0]).toMatchObject({ kind: 'file', path: 'src/a.ts' })
        expect(state.tabs[0]!.id).not.toBe(newTab.id)
        expect(state.activeTabId).toBe(state.tabs[0]!.id)
        expect(state.collapsed).toBe(false)
    })

    it('reuses singleton tabs and drops the new-tab when the singleton already exists', () => {
        const store = getWorkspaceStore(SESSION)
        store.openRequest({ kind: 'files' })
        store.openNewTab()
        expect(store.getState().tabs.map((tab) => tab.kind)).toEqual(['files', 'new-tab'])
        const filesId = store.getState().tabs[0]!.id
        store.openRequest({ kind: 'files' })
        expect(store.getState().tabs.map((tab) => tab.kind)).toEqual(['files'])
        expect(store.getState().activeTabId).toBe(filesId)

        // Same file path + staged reuses the existing file tab.
        store.openRequest({ kind: 'file', path: 'src/a.ts', staged: false })
        const firstFileId = store.getState().activeTabId
        store.openNewTab()
        store.openRequest({ kind: 'file', path: 'src/a.ts', staged: false })
        expect(store.getState().tabs.filter((tab) => tab.kind === 'file')).toHaveLength(1)
        expect(store.getState().activeTabId).toBe(firstFileId)
        // Different staged flag is a different key.
        store.openRequest({ kind: 'file', path: 'src/a.ts', staged: true })
        expect(store.getState().tabs.filter((tab) => tab.kind === 'file')).toHaveLength(2)
    })

    it('names terminal tabs from the workspace basename with the smallest free sequence', () => {
        const store = getWorkspaceStore(SESSION)
        const t1 = store.openRequest({ kind: 'terminal' })
        const t2 = store.openRequest({ kind: 'terminal' })
        const t3 = store.openRequest({ kind: 'terminal' })
        const titles = store.getState().tabs.map((tab) => (tab.kind === 'terminal' ? tab.title : ''))
        expect(titles).toEqual(['project', 'project 2', 'project 3'])
        const terminalIds = store.getState().tabs.map((tab) => (tab.kind === 'terminal' ? tab.terminalId : ''))
        expect(new Set(terminalIds).size).toBe(3)
        expect(terminalIds.every((id) => id.startsWith(`term-${SESSION}-`))).toBe(true)
        // Closing the middle tab frees `project 2` for the next terminal.
        store.closeTab(t2)
        const t4 = store.openRequest({ kind: 'terminal' })
        const titlesAfter = store.getState().tabs.map((tab) => (tab.kind === 'terminal' ? tab.title : ''))
        expect(titlesAfter).toEqual(['project', 'project 3', 'project 2'])
        expect([t1, t3, t4].every((id) => typeof id === 'string')).toBe(true)
    })

    it('closes last tab by collapsing and never creates a replacement', () => {
        const store = getWorkspaceStore(SESSION)
        const id = store.openRequest({ kind: 'files' })
        store.closeTab(id)
        expect(store.getState()).toMatchObject({ tabs: [], activeTabId: null, collapsed: true })
        expect(store.getState().recentClosed.map((tab) => tab.kind)).toEqual(['files'])
    })

    it('recent closed excludes new-tab and terminal, caps at 8, and reopen activates', () => {
        const store = getWorkspaceStore(SESSION)
        store.openNewTab()
        const terminalId = store.openRequest({ kind: 'terminal' })
        store.closeTab(terminalId)
        for (let i = 0; i < 10; i += 1) {
            const id = store.openRequest({ kind: 'file', path: `src/f${i}.ts` })
            store.closeTab(id)
        }
        const state = store.getState()
        expect(state.recentClosed).toHaveLength(8)
        expect(state.recentClosed.every((tab) => tab.kind === 'file')).toBe(true)
        // Newest first: f9 .. f2.
        expect(state.recentClosed.map((tab) => (tab.kind === 'file' ? tab.path : ''))).toEqual([
            'src/f9.ts', 'src/f8.ts', 'src/f7.ts', 'src/f6.ts',
            'src/f5.ts', 'src/f4.ts', 'src/f3.ts', 'src/f2.ts',
        ])
        const reopened = store.reopenClosed(state.recentClosed[0]!.id)
        expect(reopened).toBeTruthy()
        const after = store.getState()
        expect(after.activeTabId).toBe(reopened)
        expect(after.tabs.some((tab) => tab.kind === 'file' && tab.path === 'src/f9.ts')).toBe(true)
        expect(after.recentClosed).toHaveLength(7)
    })

    it('closeOtherTabs and closeAllTabs keep/collapse correctly', () => {
        const store = getWorkspaceStore(SESSION)
        const files = store.openRequest({ kind: 'files' })
        const changes = store.openRequest({ kind: 'changes' })
        const file = store.openRequest({ kind: 'file', path: 'a.ts' })
        store.closeOtherTabs(changes)
        expect(store.getState().tabs.map((tab) => tab.id)).toEqual([changes])
        expect(store.getState().activeTabId).toBe(changes)
        expect(store.getState().recentClosed.map((tab) => tab.kind).sort()).toEqual(['file', 'files'])
        expect([files, file].every(Boolean)).toBe(true)
        store.closeAllTabs()
        expect(store.getState()).toMatchObject({ tabs: [], activeTabId: null, collapsed: true })
    })

    it('reorderTab keeps the active tab unchanged', () => {
        const store = getWorkspaceStore(SESSION)
        const a = store.openRequest({ kind: 'files' })
        const b = store.openRequest({ kind: 'changes' })
        const c = store.openRequest({ kind: 'file', path: 'x.ts' })
        store.reorderTab(c, 0)
        expect(store.getState().tabs.map((tab) => tab.id)).toEqual([c, a, b])
        expect(store.getState().activeTabId).toBe(c)
    })

    it('persists tabs into sessionStorage without terminals, validates paths, and restores active', () => {
        const store = getWorkspaceStore(SESSION)
        store.openRequest({ kind: 'file', path: 'src/keep.ts', mode: 'file', origin: 'chat' })
        store.openRequest({ kind: 'terminal' })
        expect(store.getState().tabs).toHaveLength(2)
        const raw = sessionStorage.getItem(storageKeyForSession(SESSION))
        expect(raw).toBeTruthy()
        const parsed = JSON.parse(raw!) as { version: number; tabs: Array<{ kind: string }>; activeTabId: string }
        expect(parsed.version).toBe(1)
        expect(parsed.tabs.map((tab) => tab.kind)).toEqual(['file'])
        expect(parsed.activeTabId).toBe(store.getState().tabs[0]!.id)

        // Fresh store for the same session restores the file tab expanded (collapsed stayed false).
        __resetWorkspaceStoresForTests()
        const restored = getWorkspaceStore(SESSION)
        expect(restored.getState().tabs).toHaveLength(1)
        expect(restored.getState().tabs[0]).toMatchObject({ kind: 'file', path: 'src/keep.ts', mode: 'file', origin: 'chat' })
        expect(restored.getState().collapsed).toBe(false)
    })

    it('rejects wrong version and invalid paths in persisted state', () => {
        expect(parsePersistedWorkspace({ version: 2, tabs: [{ kind: 'files', id: 'a', title: '', openedAt: 1, sessionId: SESSION }] })).toBeNull()
        expect(parsePersistedWorkspace('not json')).toBeNull()
        expect(parsePersistedWorkspace({ version: 1, tabs: [{ kind: 'terminal', id: 't', title: 'x', openedAt: 1, sessionId: SESSION, terminalId: 'term-x' }] })).toBeNull()
        expect(parsePersistedWorkspace({
            version: 1,
            tabs: [
                { kind: 'file', id: 'a', title: '', openedAt: 1, sessionId: SESSION, path: '../escape.ts' },
                { kind: 'file', id: 'b', title: '', openedAt: 1, sessionId: SESSION, path: '/abs.ts' },
                { kind: 'file', id: 'c', title: '', openedAt: 1, sessionId: SESSION, path: 'C:\\abs.ts' },
                { kind: 'file', id: 'd', title: '', openedAt: 1, sessionId: SESSION, path: 'src/ok.ts' },
            ],
        })).toEqual({
            tabs: [{ kind: 'file', id: 'd', title: '', openedAt: 1, sessionId: SESSION, path: 'src/ok.ts' }],
            activeTabId: 'd',
            collapsed: false,
        })
    })

    it('persists width through localStorage berry-files-panel-width with clamping', () => {
        const store = getWorkspaceStore(SESSION)
        store.setWidth(1234)
        expect(localStorage.getItem(FILES_PANEL_WIDTH_STORAGE_KEY)).toBe('900')
        store.setWidth(100)
        expect(localStorage.getItem(FILES_PANEL_WIDTH_STORAGE_KEY)).toBe('320')
        store.setWidth(520)
        expect(store.getState().width).toBe(520)
        __resetWorkspaceStoresForTests()
        expect(getWorkspaceStore(SESSION).getState().width).toBe(520)
    })

    it('reads the legacy berry-files-tab preference once and maps it to a tab type', () => {
        localStorage.setItem(LEGACY_FILES_TAB_STORAGE_KEY, 'directories')
        expect(readLegacyFilesTabPreference()).toBe('files')
        expect(localStorage.getItem(LEGACY_FILES_TAB_STORAGE_KEY)).toBeNull()
        localStorage.setItem(LEGACY_FILES_TAB_STORAGE_KEY, 'changes')
        expect(readLegacyFilesTabPreference()).toBe('changes')
        expect(readLegacyFilesTabPreference()).toBe('changes')
    })

    it('openWorkspaceTab registers workspace paths and file keys use path+staged', () => {
        __resetWorkspaceStoresForTests()
        expect(workspaceFileKey('a.ts', undefined)).toBe('a.ts\0')
        expect(workspaceFileKey('a.ts', true)).toBe('a.ts\0true')
        openWorkspaceTab('s2', { kind: 'terminal' }, { workspacePath: '/repo/berry' })
        const state = getWorkspaceStore('s2').getState()
        expect(state.tabs[0]).toMatchObject({ kind: 'terminal', title: 'berry' })
        const t = ((key: string) => key) as (key: string, params?: Record<string, string | number>) => string
        expect(workspaceTabTitle(state.tabs[0]!, t)).toBe('berry')
        expect(storageKeyForSession('s2').startsWith(WORKSPACE_TABS_STORAGE_PREFIX)).toBe(true)
    })

    it('useSessionWorkspaceStore is exported for React consumers', () => {
        expect(typeof useSessionWorkspaceStore).toBe('function')
    })
})
