import { decodeBase64, encodeBase64 } from '@/lib/utils'
import {
    readLegacyFilesTabPreference,
    workspaceFileKey,
    type WorkspaceStore,
} from './store'
import type { WorkspaceState, WorkspaceTab } from './types'

export type WorkspaceLocationIntent =
    | { kind: 'chat'; key: 'chat' }
    | { kind: 'apply'; key: string; request: Parameters<WorkspaceStore['openRequest']>[0] }

export type WorkspaceProjection = {
    key: string
    to: '/sessions/$sessionId' | '/sessions/$sessionId/files' | '/sessions/$sessionId/file' | '/sessions/$sessionId/terminal'
    params: { sessionId: string }
    search: Record<string, unknown>
}

export function workspaceTabRouteKey(tab: WorkspaceTab): string {
    switch (tab.kind) {
        case 'new-tab':
            return 'chat'
        case 'files':
            return `files:${tab.query ?? ''}`
        case 'changes':
            return 'changes'
        case 'file':
            return `file:${workspaceFileKey(tab.path, tab.staged)}:${tab.mode === 'file' ? 'file' : 'diff'}`
        case 'terminal':
            return 'terminal'
    }
}

export function parseWorkspaceLocation(
    sessionId: string,
    pathname: string,
    searchStr: string,
    options?: { consumeLegacyPreference?: boolean },
): WorkspaceLocationIntent {
    const base = `/sessions/${sessionId}`
    const path = pathname.replace(/\/+$/, '')
    const params = new URLSearchParams(searchStr.startsWith('?') ? searchStr.slice(1) : searchStr)

    if (path === base) {
        return { kind: 'chat', key: 'chat' }
    }

    if (path === `${base}/files`) {
        const query = params.get('query') ?? ''
        const tab = params.get('tab')
        const useChanges = tab === 'changes'
            || (tab !== 'directories' && tab !== 'files'
                && readLegacyFilesTabPreference(options?.consumeLegacyPreference ?? true) === 'changes')
        if (useChanges) {
            return {
                kind: 'apply',
                key: 'changes',
                request: { kind: 'changes' },
            }
        }
        return {
            kind: 'apply',
            key: `files:${query}`,
            request: { kind: 'files', ...(query ? { query } : {}) },
        }
    }

    if (path === `${base}/file`) {
        const rawPath = params.get('path') ?? ''
        const decoded = rawPath ? decodeBase64(rawPath) : { text: '', ok: false }
        const filePath = decoded.ok ? decoded.text : rawPath
        if (!filePath) {
            return { kind: 'chat', key: 'chat' }
        }
        const stagedParam = params.get('staged')
        const staged = stagedParam === 'true' ? true : stagedParam === 'false' ? false : undefined
        const origin = params.get('origin') === 'chat' ? 'chat' as const : undefined
        const browse = origin !== undefined || params.get('tab') === 'directories' || Boolean(params.get('query'))
        const mode: 'diff' | 'file' = browse ? 'file' : 'diff'
        const request: Parameters<WorkspaceStore['openRequest']>[0] = {
            kind: 'file',
            path: filePath,
            ...(staged !== undefined ? { staged } : {}),
            mode,
            ...(origin ? { origin } : {}),
        }
        return {
            kind: 'apply',
            key: `file:${workspaceFileKey(filePath, staged)}:${mode}`,
            request,
        }
    }

    if (path === `${base}/terminal`) {
        return { kind: 'apply', key: 'terminal', request: { kind: 'terminal' } }
    }

    return { kind: 'chat', key: 'chat' }
}

export function projectWorkspaceState(sessionId: string, state: WorkspaceState): WorkspaceProjection {
    const active = state.tabs.find((tab) => tab.id === state.activeTabId)
    if (!active || active.kind === 'new-tab') {
        return {
            key: 'chat',
            to: '/sessions/$sessionId',
            params: { sessionId },
            search: {},
        }
    }
    if (state.collapsed) {
        return {
            key: 'chat',
            to: '/sessions/$sessionId',
            params: { sessionId },
            search: {},
        }
    }
    switch (active.kind) {
        case 'files':
            return {
                key: workspaceTabRouteKey(active),
                to: '/sessions/$sessionId/files',
                params: { sessionId },
                search: {
                    tab: 'directories',
                    ...(active.query ? { query: active.query } : {}),
                },
            }
        case 'changes':
            return {
                key: workspaceTabRouteKey(active),
                to: '/sessions/$sessionId/files',
                params: { sessionId },
                search: {
                    tab: 'changes',
                },
            }
        case 'file':
            return {
                key: workspaceTabRouteKey(active),
                to: '/sessions/$sessionId/file',
                params: { sessionId },
                search: {
                    path: encodeBase64(active.path),
                    ...(active.staged !== undefined ? { staged: active.staged } : {}),
                    ...(active.mode === 'file' || active.origin === 'chat' ? { origin: 'chat' } : {}),
                },
            }
        case 'terminal':
            return {
                key: 'terminal',
                to: '/sessions/$sessionId/terminal',
                params: { sessionId },
                search: {},
            }
    }
}

/** Apply an externally driven location (deep link, browser back) to the store. */
export function applyWorkspaceLocationIntent(store: WorkspaceStore, intent: WorkspaceLocationIntent): void {
    if (intent.kind === 'chat') {
        store.collapsePanel()
        return
    }
    if (intent.request.kind === 'terminal') {
        const existing = [...store.getState().tabs].reverse().find((tab) => tab.kind === 'terminal')
        if (existing) {
            store.activateTab(existing.id)
            return
        }
    }
    store.openRequest(intent.request)
}

