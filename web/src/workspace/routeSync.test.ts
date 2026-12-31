import { beforeEach, describe, expect, it } from 'vitest'
import { encodeBase64 } from '@/lib/utils'
import { __resetWorkspaceStoresForTests, getWorkspaceStore } from './store'
import {
    applyWorkspaceLocationIntent,
    parseWorkspaceLocation,
    projectWorkspaceState,
    workspaceTabRouteKey,
} from './routeSync'
import { LEGACY_FILES_TAB_STORAGE_KEY } from './types'

const S = 'sess-1'

describe('workspace route sync', () => {
    beforeEach(() => {
        __resetWorkspaceStoresForTests()
        localStorage.clear()
        sessionStorage.clear()
    })

    it('parses session subroutes into workspace requests', () => {
        expect(parseWorkspaceLocation(S, `/sessions/${S}`, '')).toEqual({ kind: 'chat', key: 'chat' })
        expect(parseWorkspaceLocation(S, `/sessions/${S}/files`, '?tab=directories&query=abc')).toMatchObject({
            kind: 'apply',
            key: 'files:abc',
            request: { kind: 'files', query: 'abc' },
        })
        expect(parseWorkspaceLocation(S, `/sessions/${S}/files`, '?tab=changes')).toMatchObject({
            kind: 'apply',
            key: 'changes',
            request: { kind: 'changes' },
        })
        expect(parseWorkspaceLocation(S, `/sessions/${S}/terminal`, '')).toMatchObject({
            kind: 'apply',
            key: 'terminal',
            request: { kind: 'terminal' },
        })
    })

    it('maps legacy berry-files-tab preference when /files has no tab param', () => {
        localStorage.setItem(LEGACY_FILES_TAB_STORAGE_KEY, 'directories')
        expect(parseWorkspaceLocation(S, `/sessions/${S}/files`, '')).toMatchObject({
            request: { kind: 'files' },
        })
        expect(localStorage.getItem(LEGACY_FILES_TAB_STORAGE_KEY)).toBeNull()
        // Without the preference the historical default (Changes) applies.
        expect(parseWorkspaceLocation(S, `/sessions/${S}/files`, '')).toMatchObject({
            request: { kind: 'changes' },
        })
    })

    it('parses file deep links preserving path, staged and browse mode', () => {
        const encoded = encodeBase64('src/app.ts')
        const diff = parseWorkspaceLocation(S, `/sessions/${S}/file`, `?path=${encoded}&staged=true`)
        expect(diff).toMatchObject({
            kind: 'apply',
            key: 'file:src/app.ts\0true:diff',
            request: { kind: 'file', path: 'src/app.ts', staged: true, mode: 'diff' },
        })
        const browse = parseWorkspaceLocation(S, `/sessions/${S}/file`, `?path=${encoded}&origin=chat`)
        expect(browse).toMatchObject({
            key: 'file:src/app.ts\0:file',
            request: { kind: 'file', path: 'src/app.ts', mode: 'file', origin: 'chat' },
        })
        expect(parseWorkspaceLocation(S, `/sessions/${S}/file`, '')).toEqual({ kind: 'chat', key: 'chat' })
    })

    it('projects the active tab back to the existing route schema with round-tripping keys', () => {
        const store = getWorkspaceStore(S)
        store.openRequest({ kind: 'files', query: 'readme' })
        let projection = projectWorkspaceState(S, store.getState())
        expect(projection).toMatchObject({
            to: '/sessions/$sessionId/files',
            search: { tab: 'directories', query: 'readme' },
        })
        expect(projection.key).toBe(parseWorkspaceLocation(S, `/sessions/${S}/files`, '?tab=directories&query=readme').key)
        expect(projection.key).toBe(workspaceTabRouteKey(store.getState().tabs[0]!))

        store.openRequest({ kind: 'changes' })
        projection = projectWorkspaceState(S, store.getState())
        expect(projection).toMatchObject({ to: '/sessions/$sessionId/files', search: { tab: 'changes' } })
        expect(projection.key).toBe(parseWorkspaceLocation(S, `/sessions/${S}/files`, '?tab=changes').key)

        store.openRequest({ kind: 'file', path: 'docs/a.md', mode: 'file', origin: 'chat' })
        projection = projectWorkspaceState(S, store.getState())
        expect(projection.to).toBe('/sessions/$sessionId/file')
        expect(projection.search).toMatchObject({ path: encodeBase64('docs/a.md'), origin: 'chat' })
        const searchStr = `?${new URLSearchParams(Object.entries(projection.search as Record<string, string>)).toString()}`
        expect(projection.key).toBe(parseWorkspaceLocation(S, `/sessions/${S}/file`, searchStr).key)

        store.openRequest({ kind: 'terminal' })
        projection = projectWorkspaceState(S, store.getState())
        expect(projection).toMatchObject({ to: '/sessions/$sessionId/terminal', key: 'terminal' })

        store.setCollapsed(true)
        expect(projectWorkspaceState(S, store.getState())).toMatchObject({ key: 'chat', to: '/sessions/$sessionId' })
    })

    it('applies deep links: expands the pane, replaces new-tab, and browser-back to chat collapses', () => {
        const store = getWorkspaceStore(S)
        store.setCollapsed(false) // creates a new-tab
        const intent = parseWorkspaceLocation(S, `/sessions/${S}/file`, `?path=${encodeBase64('a.ts')}`)
        applyWorkspaceLocationIntent(store, intent)
        expect(store.getState().tabs.map((tab) => tab.kind)).toEqual(['file'])
        expect(store.getState().collapsed).toBe(false)
        expect(store.getState().tabs[0]).toMatchObject({ path: 'a.ts', mode: 'diff' })

        applyWorkspaceLocationIntent(store, parseWorkspaceLocation(S, `/sessions/${S}`, ''))
        expect(store.getState().collapsed).toBe(true)
        // Collapsing keeps the tab.
        expect(store.getState().tabs).toHaveLength(1)
    })

    it('reuses an existing terminal tab when /terminal is entered again', () => {
        const store = getWorkspaceStore(S)
        const first = store.openRequest({ kind: 'terminal' })
        store.openRequest({ kind: 'file', path: 'a.ts' })
        applyWorkspaceLocationIntent(store, parseWorkspaceLocation(S, `/sessions/${S}/terminal`, ''))
        expect(store.getState().tabs.filter((tab) => tab.kind === 'terminal')).toHaveLength(1)
        expect(store.getState().activeTabId).toBe(first)
    })
})
