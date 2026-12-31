import { useCallback, useEffect } from 'react'
import {
    openWorkspaceTab,
    registerSessionWorkspacePath,
    toggleWorkspacePanel,
    useSessionWorkspaceStore,
} from './store'
import type { WorkspaceRequest } from './types'

/**
 * Chat-side controller for the side pane: whether it is showing, how to
 * toggle it, and typed openers that share the store with the pane host.
 */
export function useSessionWorkspacePanel(sessionId: string, workspacePath?: string | null) {
    const store = useSessionWorkspaceStore(sessionId)
    useEffect(() => {
        registerSessionWorkspacePath(sessionId, workspacePath)
    }, [sessionId, workspacePath])
    const toggle = useCallback(() => {
        toggleWorkspacePanel(sessionId)
    }, [sessionId])
    const open = useCallback((request: WorkspaceRequest) => {
        return openWorkspaceTab(sessionId, request)
    }, [sessionId])
    const active = !store.collapsed && store.tabs.length > 0
    return { active, toggle, open, state: store }
}
