/**
 * Side-pane workspace tab model (plan §1.5 / §5H).
 *
 * The Berry subset of the ZCode side pane: five tab kinds sharing one store,
 * a tab bar, an overview popover and per-kind bodies.
 */
export type WorkspaceTabKind = 'new-tab' | 'files' | 'changes' | 'file' | 'terminal'

export type ChangesSource = 'unstaged' | 'staged' | 'all'

type WorkspaceTabBase = {
    id: string
    title: string
    openedAt: number
    sessionId: string
}

export type WorkspaceNewTab = WorkspaceTabBase & { kind: 'new-tab' }

export type WorkspaceFilesTab = WorkspaceTabBase & {
    kind: 'files'
    query?: string
}

export type WorkspaceChangesTab = WorkspaceTabBase & {
    kind: 'changes'
    source?: ChangesSource
}

export type WorkspaceFileTab = WorkspaceTabBase & {
    kind: 'file'
    path: string
    staged?: boolean
    /** `file` opens the content preview, `diff` (default) opens the diff when one exists. */
    mode?: 'diff' | 'file'
    origin?: 'chat'
}

export type WorkspaceTerminalTab = WorkspaceTabBase & {
    kind: 'terminal'
    terminalId: string
}

export type WorkspaceTab =
    | WorkspaceNewTab
    | WorkspaceFilesTab
    | WorkspaceChangesTab
    | WorkspaceFileTab
    | WorkspaceTerminalTab

/** Tabs that may be reopened after being closed (new-tab/terminal are excluded). */
export type WorkspaceClosableTab =
    | WorkspaceFilesTab
    | WorkspaceChangesTab
    | WorkspaceFileTab

export type WorkspaceClosedTab = WorkspaceClosableTab & { closedAt: number }

export type WorkspaceState = {
    tabs: WorkspaceTab[]
    activeTabId: string | null
    collapsed: boolean
    width: number
    recentClosed: WorkspaceClosedTab[]
}

/** High-level tab request understood by `openWorkspaceTab` / the store. */
export type WorkspaceRequest =
    | { kind: 'new-tab' }
    | { kind: 'files'; query?: string }
    | { kind: 'changes'; source?: ChangesSource }
    | { kind: 'file'; path: string; staged?: boolean; mode?: 'diff' | 'file'; origin?: 'chat' }
    | { kind: 'terminal' }

export type PersistedWorkspaceTab =
    | WorkspaceFilesTab
    | WorkspaceChangesTab
    | WorkspaceFileTab
    | WorkspaceNewTab

export type PersistedWorkspaceState = {
    version: 1
    tabs: PersistedWorkspaceTab[]
    activeTabId: string | null
    collapsed: boolean
}

export const WORKSPACE_TABS_VERSION = 1 as const
export const MAX_RECENT_CLOSED = 8
export const WORKSPACE_TABS_STORAGE_PREFIX = 'berry-workspace-tabs.v1:'
export const FILES_PANEL_WIDTH_STORAGE_KEY = 'berry-files-panel-width'
export const LEGACY_FILES_TAB_STORAGE_KEY = 'berry-files-tab'
export const WORKSPACE_PANEL_MIN_WIDTH = 320
export const WORKSPACE_PANEL_MAX_WIDTH = 900
export const WORKSPACE_PANEL_DEFAULT_WIDTH = 480
