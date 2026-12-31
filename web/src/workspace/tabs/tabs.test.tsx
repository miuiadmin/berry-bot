import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { encodeBase64 } from '@/lib/utils'
import type { GitStatusFiles } from '@/types/api'
import type { WorkspaceChangesTab, WorkspaceFileTab } from '../types'

const gitState = vi.hoisted(() => ({
    status: null as GitStatusFiles | null,
    error: null as string | null,
    isLoading: false,
    refetch: vi.fn(),
}))

const readFileMock = vi.hoisted(() => vi.fn())
const getDiffMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({
        api: {
            readSessionFile: readFileMock,
            getGitDiffFile: getDiffMock,
            listSessionDirectory: async () => ({ success: true, entries: [] }),
        },
    }),
}))

vi.mock('@/hooks/queries/useSession', () => ({
    useSession: () => ({
        session: { id: 's1', active: true, metadata: { path: '/work/project' } },
    }),
}))

vi.mock('@/hooks/queries/useGitStatusFiles', () => ({
    useGitStatusFiles: () => gitState,
}))

vi.mock('@/lib/shiki', () => ({
    langAlias: {},
    useShikiHighlighter: (content: string) => content,
}))

vi.mock('@/components/MarkdownRenderer', () => ({
    MarkdownRenderer: (props: { content: string }) => <div data-testid="markdown-preview">{props.content}</div>,
}))

import { __resetWorkspaceStoresForTests, getWorkspaceStore, registerSessionWorkspacePath } from '../store'
import { ChangesTab } from './ChangesTab'
import { FileTab } from './FileTab'
import { FilesTab } from './FilesTab'

function renderWithQuery(ui: React.ReactNode) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider><ToastProvider>{ui}</ToastProvider></I18nProvider>
        </QueryClientProvider>,
    )
}

const changesTab: WorkspaceChangesTab = {
    kind: 'changes',
    id: 'tab-changes',
    title: '',
    openedAt: 1,
    sessionId: 's1',
}

beforeEach(() => {
    cleanup()
    __resetWorkspaceStoresForTests()
    registerSessionWorkspacePath('s1', '/work/project')
    localStorage.clear()
    sessionStorage.clear()
    gitState.status = null
    gitState.error = null
    gitState.isLoading = false
    gitState.refetch = vi.fn()
    readFileMock.mockReset()
    getDiffMock.mockReset()
})

describe('ChangesTab', () => {
    it('filters by source (all / staged / unstaged) and opens a diff file tab on row click', () => {
        const store = getWorkspaceStore('s1')
        store.openRequest({ kind: 'changes' })
        gitState.status = {
            stagedFiles: [{ fileName: 'a.ts', filePath: 'src', fullPath: 'src/a.ts', status: 'modified', isStaged: true, linesAdded: 2, linesRemoved: 1 }],
            unstagedFiles: [{ fileName: 'b.ts', filePath: 'src', fullPath: 'src/b.ts', status: 'modified', isStaged: false, linesAdded: 1, linesRemoved: 0 }],
            branch: 'main',
            totalStaged: 1,
            totalUnstaged: 1,
        }
        renderWithQuery(<ChangesTab sessionId="s1" workspacePath="/work/project" tab={changesTab} active />)
        expect(screen.getAllByTestId('workspace-changes-row')).toHaveLength(2)

        const select = screen.getByTestId('workspace-changes-source')
        fireEvent.change(select, { target: { value: 'staged' } })
        let rows = screen.getAllByTestId('workspace-changes-row')
        expect(rows).toHaveLength(1)
        expect(rows[0]).toHaveTextContent('a.ts')

        fireEvent.change(select, { target: { value: 'unstaged' } })
        rows = screen.getAllByTestId('workspace-changes-row')
        expect(rows).toHaveLength(1)
        expect(rows[0]).toHaveTextContent('b.ts')

        fireEvent.click(rows[0]!)
        const state = store.getState()
        const fileTabs = state.tabs.filter((tab) => tab.kind === 'file')
        expect(fileTabs).toHaveLength(1)
        expect(state.activeTabId).toBe(fileTabs[0]!.id)
        expect(fileTabs[0]).toMatchObject({ kind: 'file', path: 'src/b.ts', staged: false, mode: 'diff' })
    })

    it('shows the non-repo empty state when Git reports it is not a repository', () => {
        gitState.error = 'fatal: not a git repository (or any of the parent directories): .git'
        renderWithQuery(<ChangesTab sessionId="s1" workspacePath="/work/project" tab={changesTab} active />)
        expect(screen.getByTestId('workspace-changes-not-repo')).toBeTruthy()
        expect(screen.queryByTestId('workspace-changes-row')).toBeNull()
    })

    it('shows the generic error banner for non-repo failures', () => {
        gitState.error = 'git status failed: permission denied'
        gitState.status = {
            stagedFiles: [],
            unstagedFiles: [],
            branch: 'main',
            totalStaged: 0,
            totalUnstaged: 0,
        }
        renderWithQuery(<ChangesTab sessionId="s1" workspacePath="/work/project" tab={changesTab} active />)
        expect(screen.getByRole('alert')).toHaveTextContent(/permission denied/)
    })

    it('shows the branch-failure / no-changes empty state when the branch is missing and nothing changed', () => {
        gitState.status = {
            stagedFiles: [],
            unstagedFiles: [],
            branch: null,
            totalStaged: 0,
            totalUnstaged: 0,
        }
        renderWithQuery(<ChangesTab sessionId="s1" workspacePath="/work/project" tab={changesTab} active />)
        expect(screen.getByTestId('workspace-changes-empty')).toBeTruthy()
    })

    it('shows loading skeleton before data arrives', () => {
        gitState.isLoading = true
        renderWithQuery(<ChangesTab sessionId="s1" workspacePath="/work/project" tab={changesTab} active />)
        expect(screen.getByRole('status')).toBeTruthy()
        expect(screen.queryByTestId('workspace-changes-empty')).toBeNull()
    })
})

const fileTab: WorkspaceFileTab = {
    kind: 'file',
    id: 'tab-file',
    title: 'hello.ts',
    openedAt: 1,
    sessionId: 's1',
    path: 'src/hello.ts',
    mode: 'file',
}

describe('FileTab', () => {
    it('renders a compact breadcrumb and the file content without a full-page Back header', async () => {
        readFileMock.mockResolvedValue({ success: true, content: encodeBase64('export const hello = 1\n'), size: 24 })
        renderWithQuery(<FileTab sessionId="s1" workspacePath="/work/project" tab={fileTab} active />)

        await waitFor(() => {
            expect(screen.getByRole('code')).toHaveTextContent('export const hello = 1')
        })
        const breadcrumb = screen.getByTestId('workspace-file-breadcrumb')
        expect(breadcrumb).toHaveTextContent('project')
        expect(breadcrumb).toHaveTextContent('src')
        expect(breadcrumb).toHaveTextContent('hello.ts')
        expect(screen.queryByRole('button', { name: /Back/ })).toBeNull()
    })

    it('opens the compact more menu with copy / wrap actions', async () => {
        readFileMock.mockResolvedValue({ success: true, content: encodeBase64('data'), size: 4 })
        renderWithQuery(<FileTab sessionId="s1" workspacePath="/work/project" tab={fileTab} active />)
        await waitFor(() => expect(screen.getByRole('code')).toHaveTextContent('data'))
        fireEvent.click(screen.getByTestId('workspace-file-more'))
        expect(screen.getByRole('menu')).toBeTruthy()
        const wrapItem = screen.getByRole('menuitemcheckbox')
        expect(wrapItem).toHaveAttribute('aria-checked', 'false')
        fireEvent.click(wrapItem)
        expect(screen.getByRole('menuitemcheckbox')).toHaveAttribute('aria-checked', 'true')
    })

    it('asks for a diff first in diff mode unless the file is an image or chat preview', async () => {
        getDiffMock.mockResolvedValue({ success: true, stdout: '@@ -1 +1 @@\n-old\n+new' })
        readFileMock.mockResolvedValue({ success: true, content: encodeBase64('new') })
        renderWithQuery(
            <FileTab
                sessionId="s1"
                workspacePath="/work/project"
                tab={{ ...fileTab, mode: 'diff' }}
                active
            />,
        )
        await waitFor(() => expect(getDiffMock).toHaveBeenCalled())
        await waitFor(() => expect(screen.getByText('+new')).toBeTruthy())
    })
})

describe('FilesTab git filter', () => {
    it('toggles changed-only view and reports when the working tree has no changes', () => {
        gitState.status = { stagedFiles: [], unstagedFiles: [], branch: 'main', totalStaged: 0, totalUnstaged: 0 }
        const tab = { kind: 'files' as const, id: 'tab-files', title: '', openedAt: 1, sessionId: 's1' }
        renderWithQuery(<FilesTab sessionId="s1" tab={tab} active />)
        const toggle = screen.getByTestId('workspace-files-toggle-changed')
        expect(toggle).toHaveAttribute('aria-pressed', 'false')
        fireEvent.click(toggle)
        expect(toggle).toHaveAttribute('aria-pressed', 'true')
        expect(screen.getByTestId('workspace-files-no-changed')).toBeInTheDocument()
    })
})
