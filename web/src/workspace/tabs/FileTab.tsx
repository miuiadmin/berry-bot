import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { GitCommandResponse } from '@/types/api'
import { FileIcon } from '@/components/FileIcon'
import { CopyIcon, CheckIcon, WrapIcon } from '@/components/icons'
import { useAppContext } from '@/lib/app-context'
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard'
import { formatDiffError, formatReadFileError } from '@/lib/files-i18n'
import { queryKeys } from '@/lib/query-keys'
import { langAlias, useShikiHighlighter } from '@/lib/shiki'
import { useTranslation } from '@/lib/use-translation'
import { decodeBase64 } from '@/lib/utils'
import { ImagePreview } from '@/components/ImagePreview'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { HtmlFilePreview } from '@/components/HtmlFilePreview'
import { isHtmlFile } from '@/lib/file-html-preview'
import { ExpandableErrorMessage } from '@/components/ExpandableErrorMessage'
import { formatFileMetadata } from '@/lib/file-metadata'
import {
    getInitialMarkdownPreviewMode,
    isMarkdownFile,
    persistMarkdownPreviewMode,
    resolveImageMimeType,
    type MarkdownPreviewMode,
} from '@/lib/file-markdown-preview'
import { downloadBase64File } from '@/lib/file-download'
import { useCodeWrap } from '@/hooks/useCodeWrap'
import { useSession } from '@/hooks/queries/useSession'
import { useAnchoredMenu } from '@/hooks/useAnchoredMenu'
import type { WorkspaceFileTab } from '../types'

const MAX_COPYABLE_FILE_BYTES = 1_000_000
const BINARY_SCAN_LIMIT = 8_192
const FILE_SCROLL_KEY_PREFIX = 'berry-file-scroll-'

export function getFileScrollStorageKey(sessionId: string, filePath: string, staged: boolean | undefined): string {
    return `${FILE_SCROLL_KEY_PREFIX}${sessionId}:${encodeURIComponent(filePath)}:${staged === true ? 'staged' : 'unstaged'}`
}

export function getUtf8ByteLength(value: string): number {
    return new TextEncoder().encode(value).length
}

export function isBinaryContent(content: string): boolean {
    if (!content) return false
    const limit = Math.min(content.length, BINARY_SCAN_LIMIT)
    let nonPrintable = 0
    for (let i = 0; i < limit; i++) {
        const code = content.charCodeAt(i)
        if (code === 0) return true
        if (code < 32 && code !== 9 && code !== 10 && code !== 13) {
            nonPrintable += 1
        }
    }
    return nonPrintable / limit > 0.1
}

function extractCommandError(result: GitCommandResponse | undefined): string | null {
    if (!result) return null
    if (result.success) return null
    return result.error ?? result.stderr ?? 'Failed to load diff'
}

function resolveLanguage(path: string): string | undefined {
    const parts = path.split('.')
    if (parts.length <= 1) return undefined
    const ext = parts[parts.length - 1]?.toLowerCase()
    if (!ext) return undefined
    return langAlias[ext] ?? ext
}

function DownloadIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={props.className}>
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
    )
}

function MoreIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="currentColor" className={props.className} aria-hidden="true">
            <circle cx="5" cy="12" r="1.8" />
            <circle cx="12" cy="12" r="1.8" />
            <circle cx="19" cy="12" r="1.8" />
        </svg>
    )
}

function DiffDisplay(props: { diffContent: string }) {
    const lines = props.diffContent.split('\n')
    return (
        <div className="overflow-hidden rounded-md border border-[var(--app-border)] bg-[var(--app-bg)]">
            {lines.map((line, index) => {
                const isAdd = line.startsWith('+') && !line.startsWith('+++')
                const isRemove = line.startsWith('-') && !line.startsWith('---')
                const isHunk = line.startsWith('@@')
                const isHeader = line.startsWith('+++') || line.startsWith('---')
                const className = [
                    'whitespace-pre-wrap px-3 py-0.5 text-xs font-mono',
                    isAdd ? 'bg-[var(--app-diff-added-bg)] text-[var(--app-diff-added-text)]' : '',
                    isRemove ? 'bg-[var(--app-diff-removed-bg)] text-[var(--app-diff-removed-text)]' : '',
                    isHunk ? 'bg-[var(--app-subtle-bg)] text-[var(--app-hint)] font-semibold' : '',
                    isHeader ? 'text-[var(--app-hint)] font-semibold' : '',
                ].filter(Boolean).join(' ')
                const style = isAdd
                    ? { borderLeft: '2px solid var(--app-git-staged-color)' }
                    : isRemove
                        ? { borderLeft: '2px solid var(--app-git-deleted-color)' }
                        : undefined
                return (
                    <div key={`${index}-${line}`} className={className} style={style}>
                        {line || ' '}
                    </div>
                )
            })}
        </div>
    )
}

function FileContentSkeleton(props: { label: string }) {
    const widths = ['w-full', 'w-11/12', 'w-5/6', 'w-3/4', 'w-2/3', 'w-4/5']
    return (
        <div role="status" aria-live="polite">
            <span className="sr-only">{props.label}</span>
            <div className="animate-pulse space-y-2 rounded-md border border-[var(--app-border)] bg-[var(--app-code-bg)] p-3">
                {Array.from({ length: 12 }).map((_, index) => (
                    <div key={`file-skeleton-${index}`} className={`h-3 ${widths[index % widths.length]} rounded bg-[var(--app-subtle-bg)]`} />
                ))}
            </div>
        </div>
    )
}

function FileContentHeader(props: {
    label: string
    copied: boolean
    copyLabel: string
    onCopy?: () => void
    codeWrap?: boolean
    wrapEnableLabel?: string
    wrapDisableLabel?: string
    onToggleWrap?: () => void
}) {
    const showWrapToggle = props.onToggleWrap !== undefined
        && props.wrapEnableLabel !== undefined
        && props.wrapDisableLabel !== undefined
    const wrapLabel = props.codeWrap ? props.wrapDisableLabel : props.wrapEnableLabel
    return (
        <div data-berry-file-content-header="true" className="flex items-center justify-between gap-3 bg-[var(--app-code-header-bg)] px-3 py-2">
            <div className="min-w-0 flex-1 truncate font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--app-code-header-fg)]">
                {props.label}
            </div>
            <div className="flex shrink-0 items-center gap-1">
                {showWrapToggle ? (
                    <button
                        type="button"
                        data-berry-code-wrap-toggle="true"
                        data-berry-wrap-enable-label={props.wrapEnableLabel}
                        data-berry-wrap-disable-label={props.wrapDisableLabel}
                        onClick={props.onToggleWrap}
                        className={`rounded-md p-1 transition-colors hover:bg-[var(--app-code-copy-hover-bg)] hover:text-[var(--app-fg)] ${props.codeWrap ? 'text-[var(--app-fg)]' : 'text-[var(--app-code-header-fg)]'}`}
                        title={wrapLabel}
                        aria-label={wrapLabel}
                        aria-pressed={props.codeWrap}
                    >
                        <WrapIcon className="h-3.5 w-3.5" />
                    </button>
                ) : null}
                {props.onCopy ? (
                    <button
                        type="button"
                        onClick={props.onCopy}
                        className="rounded-md p-1 text-[var(--app-code-header-fg)] transition-colors hover:bg-[var(--app-code-copy-hover-bg)] hover:text-[var(--app-fg)]"
                        title={props.copyLabel}
                        aria-label={props.copyLabel}
                    >
                        {props.copied ? <CheckIcon className="h-3.5 w-3.5" /> : <CopyIcon className="h-3.5 w-3.5" />}
                    </button>
                ) : null}
            </div>
        </div>
    )
}

function basename(path: string): string {
    const parts = path.split(/[/\\]/).filter(Boolean)
    return parts.length ? parts[parts.length - 1]! : path
}

export function FileTab(props: {
    sessionId: string
    workspacePath?: string | null
    tab: WorkspaceFileTab
    active: boolean
}) {
    const { sessionId, tab } = props
    const { api } = useAppContext()
    const { t, locale } = useTranslation()
    const { session } = useSession(api, sessionId)
    const { copied: pathCopied, copy: copyPath } = useCopyToClipboard()
    const { copied: contentCopied, copy: copyContent } = useCopyToClipboard()
    const [moreOpen, setMoreOpen] = useState(false)
    const [moreAnchor, setMoreAnchor] = useState({ x: 0, y: 0 })
    const moreButtonRef = useRef<HTMLButtonElement | null>(null)
    const { menuRef: moreMenuRef, menuStyle: moreMenuStyle } = useAnchoredMenu({
        isOpen: moreOpen,
        onClose: () => setMoreOpen(false),
        anchorPoint: moreAnchor,
        align: 'start',
    })

    const filePath = tab.path
    const staged = tab.staged
    const fileName = basename(filePath) || t('file.page.fallbackName')
    const workspacePath = props.workspacePath ?? session?.metadata?.path ?? null
    const imageMimeType = useMemo(() => resolveImageMimeType(filePath), [filePath])
    const markdownFile = useMemo(() => isMarkdownFile(filePath), [filePath])
    const htmlFile = useMemo(() => isHtmlFile(filePath), [filePath])
    const previewableFile = markdownFile || htmlFile
    const pureBrowseMode = tab.mode === 'file' || tab.origin === 'chat'

    const [displayMode, setDisplayMode] = useState<'diff' | 'file'>(() => (
        imageMimeType || pureBrowseMode ? 'file' : 'diff'
    ))

    const diffQuery = useQuery({
        queryKey: queryKeys.gitFileDiff(sessionId, filePath, staged),
        queryFn: async ({ signal }) => {
            if (!api || !sessionId || !filePath) throw new Error('Missing session or path')
            return await api.getGitDiffFile(sessionId, filePath, staged, { signal })
        },
        enabled: Boolean(api && sessionId && filePath) && !imageMimeType && !pureBrowseMode && displayMode === 'diff',
    })

    const fileQuery = useQuery({
        queryKey: queryKeys.sessionFile(sessionId, filePath),
        queryFn: async ({ signal }) => {
            if (!api || !sessionId || !filePath) throw new Error('Missing session or path')
            return await api.readSessionFile(sessionId, filePath, undefined, { signal })
        },
        enabled: Boolean(api && sessionId && filePath) && displayMode === 'file',
    })

    const diffContent = diffQuery.data?.success ? (diffQuery.data.stdout ?? '') : ''
    const diffError = extractCommandError(diffQuery.data)
    const diffSuccess = diffQuery.data?.success === true
    const diffFailed = diffQuery.data?.success === false

    const fileContentResult = fileQuery.data
    const decodedContentResult = fileContentResult?.success && fileContentResult.content
        ? decodeBase64(fileContentResult.content)
        : { text: '', ok: true }
    const decodedContent = decodedContentResult.text
    const binaryFile = fileContentResult?.success
        ? !decodedContentResult.ok || isBinaryContent(decodedContent)
        : false
    const imagePreviewUrl = fileContentResult?.success && fileContentResult.content && imageMimeType
        ? `data:${imageMimeType};base64,${fileContentResult.content}`
        : null

    const language = useMemo(() => imageMimeType ? undefined : resolveLanguage(filePath), [filePath, imageMimeType])
    const [markdownMode, setMarkdownMode] = useState<MarkdownPreviewMode>(getInitialMarkdownPreviewMode)
    const showMarkdownSource = !previewableFile || markdownMode === 'source'
    const highlighted = useShikiHighlighter(
        imageMimeType || (previewableFile && !showMarkdownSource) ? '' : decodedContent,
        language,
    )
    const contentSizeBytes = useMemo(
        () => (decodedContent ? getUtf8ByteLength(decodedContent) : 0),
        [decodedContent],
    )
    const canCopyContent = fileContentResult?.success === true
        && !binaryFile
        && decodedContent.length > 0
        && contentSizeBytes <= MAX_COPYABLE_FILE_BYTES
    const canDownload = fileContentResult?.success === true && Boolean(fileContentResult.content)

    const { codeWrap, setCodeWrap } = useCodeWrap()
    const fileScrollRef = useRef<HTMLDivElement>(null)
    const restoredScrollKeyRef = useRef<string | null>(null)
    const fileScrollKey = useMemo(
        () => getFileScrollStorageKey(sessionId, filePath, staged),
        [filePath, sessionId, staged],
    )

    const restoreFileScroll = useCallback((element: HTMLDivElement | null = fileScrollRef.current) => {
        if (!element) return
        try {
            const saved = sessionStorage.getItem(fileScrollKey)
            if (saved !== null) element.scrollTop = Number(saved)
        } catch {
            // Ignore unavailable storage.
        }
    }, [fileScrollKey])

    useLayoutEffect(() => {
        restoreFileScroll()
        const frame = typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame(() => restoreFileScroll())
            : undefined
        return () => {
            if (frame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
            const element = fileScrollRef.current
            if (!element) return
            try {
                sessionStorage.setItem(fileScrollKey, String(element.scrollTop))
            } catch {
                // Ignore unavailable storage.
            }
        }
    }, [fileScrollKey, restoreFileScroll])

    useEffect(() => {
        if (diffQuery.isLoading || fileQuery.isLoading) return
        if (restoredScrollKeyRef.current === fileScrollKey) return
        restoreFileScroll()
        restoredScrollKeyRef.current = fileScrollKey
    }, [diffQuery.isLoading, fileQuery.isLoading, fileScrollKey, restoreFileScroll])

    const setMarkdownPreviewMode = (mode: MarkdownPreviewMode) => {
        setMarkdownMode(mode)
        persistMarkdownPreviewMode(mode)
    }

    useEffect(() => {
        if (imageMimeType || pureBrowseMode) {
            setDisplayMode('file')
            return
        }
        if (diffSuccess && !diffContent) {
            setDisplayMode('file')
            return
        }
        if (diffFailed) setDisplayMode('file')
    }, [diffSuccess, diffFailed, diffContent, imageMimeType, pureBrowseMode])

    const loading = displayMode === 'diff' ? diffQuery.isLoading : fileQuery.isLoading
    const fileError = fileContentResult && !fileContentResult.success
        ? (fileContentResult.error ?? 'Failed to read file')
        : null
    const missingPath = !filePath
    const diffErrorMessage = diffError ? formatDiffError(diffError, t) : null
    const fileErrorMessage = fileError ? formatReadFileError(fileError, t) : null
    const fileMetadata = formatFileMetadata(fileContentResult?.size, fileContentResult?.modified, locale)

    const workspaceLabel = useMemo(() => basename(workspacePath ?? '') || sessionId, [workspacePath, sessionId])
    const pathSegments = useMemo(() => filePath.split(/[/\\]/).filter(Boolean), [filePath])

    const menuItemClass = 'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-ui-base text-[var(--app-fg)] hover:bg-[var(--z-hover)] focus-visible:outline-none focus-visible:bg-[var(--z-hover)]'

    return (
        <div className="flex h-full min-h-0 w-full min-w-0 max-w-full flex-col" data-testid="workspace-file-tab">
            <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--app-divider)] px-2 py-1.5">
                <FileIcon fileName={fileName} size={16} />
                <div
                    data-testid="workspace-file-breadcrumb"
                    className="flex min-w-0 flex-1 items-center gap-1 truncate text-ui-sm text-[var(--app-hint)]"
                    title={filePath}
                >
                    <span className="shrink-0">{workspaceLabel}</span>
                    {pathSegments.map((segment, index) => (
                        <span key={`${segment}-${index}`} className="flex min-w-0 items-center gap-1">
                            <span aria-hidden="true" className="shrink-0 text-[var(--app-hint)]">›</span>
                            <span className={`truncate ${index === pathSegments.length - 1 ? 'font-medium text-[var(--app-fg)]' : ''}`}>{segment}</span>
                        </span>
                    ))}
                </div>
                <button
                    type="button"
                    onClick={() => copyPath(filePath)}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                    title={t('file.page.copyPath')}
                    aria-label={t('file.page.copyPath')}
                >
                    {pathCopied ? <CheckIcon className="h-3.5 w-3.5" /> : <CopyIcon className="h-3.5 w-3.5" />}
                </button>
                <button
                    ref={moreButtonRef}
                    type="button"
                    aria-label={t('workspace.file.more')}
                    aria-haspopup="menu"
                    data-testid="workspace-file-more"
                    onClick={() => {
                        const rect = moreButtonRef.current?.getBoundingClientRect()
                        if (rect) setMoreAnchor({ x: rect.left, y: rect.bottom })
                        setMoreOpen((open) => !open)
                    }}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                >
                    <MoreIcon className="h-4 w-4" />
                </button>
            </div>

            {fileMetadata ? (
                <div className="shrink-0 border-b border-[var(--app-divider)] px-3 py-1 text-ui-xs text-[var(--app-hint)]">
                    {fileMetadata}
                </div>
            ) : null}

            {(diffContent || (previewableFile && displayMode === 'file')) ? (
                <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[var(--app-divider)] px-3 py-1.5">
                    {diffContent ? (
                        <>
                            <button
                                type="button"
                                onClick={() => setDisplayMode('diff')}
                                className={`rounded px-2.5 py-0.5 text-ui-sm font-semibold ${displayMode === 'diff' ? 'bg-[var(--app-button)] text-[var(--app-button-text)]' : 'bg-[var(--app-subtle-bg)] text-[var(--app-hint)]'}`}
                            >
                                {t('file.page.tab.diff')}
                            </button>
                            <button
                                type="button"
                                onClick={() => setDisplayMode('file')}
                                className={`rounded px-2.5 py-0.5 text-ui-sm font-semibold ${displayMode === 'file' ? 'bg-[var(--app-button)] text-[var(--app-button-text)]' : 'bg-[var(--app-subtle-bg)] text-[var(--app-hint)]'}`}
                            >
                                {t('file.page.tab.file')}
                            </button>
                        </>
                    ) : null}
                    {previewableFile && displayMode === 'file' ? (
                        <>
                            {diffContent ? <span className="mx-0.5 h-4 w-px bg-[var(--app-divider)]" aria-hidden="true" /> : null}
                            <button
                                type="button"
                                onClick={() => setMarkdownPreviewMode('source')}
                                className={`rounded px-2.5 py-0.5 text-ui-sm font-semibold ${showMarkdownSource ? 'bg-[var(--app-button)] text-[var(--app-button-text)]' : 'bg-[var(--app-subtle-bg)] text-[var(--app-hint)]'}`}
                            >
                                {t('file.page.tab.source')}
                            </button>
                            <button
                                type="button"
                                onClick={() => setMarkdownPreviewMode('preview')}
                                className={`rounded px-2.5 py-0.5 text-ui-sm font-semibold ${!showMarkdownSource ? 'bg-[var(--app-button)] text-[var(--app-button-text)]' : 'bg-[var(--app-subtle-bg)] text-[var(--app-hint)]'}`}
                            >
                                {t('file.page.tab.preview')}
                            </button>
                        </>
                    ) : null}
                </div>
            ) : null}

            <div ref={fileScrollRef} data-berry-file-scroll="true" className="app-scroll-y file-preview-scroll-y flex-1 min-h-0">
                <div className="file-preview-scroll-content mx-auto w-full max-w-content p-4">
                    {diffErrorMessage ? (
                        <ExpandableErrorMessage
                            message={diffErrorMessage}
                            expandLabel={t('file.page.expandError')}
                            collapseLabel={t('file.page.collapseError')}
                            className="mb-3 rounded-md bg-amber-500/10 p-2 text-xs text-[var(--app-hint)]"
                        />
                    ) : null}
                    {missingPath ? (
                        <div className="text-sm text-[var(--app-hint)]">{t('file.page.missingPath')}</div>
                    ) : loading ? (
                        <FileContentSkeleton label={t('loading.file')} />
                    ) : fileErrorMessage ? (
                        <ExpandableErrorMessage
                            message={fileErrorMessage}
                            expandLabel={t('file.page.expandError')}
                            collapseLabel={t('file.page.collapseError')}
                            className="text-sm text-[var(--app-hint)]"
                        />
                    ) : displayMode === 'diff' && diffContent ? (
                        <DiffDisplay diffContent={diffContent} />
                    ) : displayMode === 'diff' && diffError ? null
                    : displayMode === 'file' ? (
                        imagePreviewUrl ? (
                            <ImagePreview
                                src={imagePreviewUrl}
                                fileName={fileName}
                                label={t('file.page.imagePreviewAlt', { name: fileName })}
                                fileSize={fileContentResult?.size}
                            />
                        ) : binaryFile ? (
                            <div className="text-sm text-[var(--app-hint)]">{t('file.page.binary')}</div>
                        ) : decodedContent ? (
                            htmlFile && !showMarkdownSource ? (
                                <HtmlFilePreview sessionId={sessionId} filePath={filePath} html={decodedContent} />
                            ) : markdownFile && !showMarkdownSource ? (
                                <div className="markdown-content">
                                    {canCopyContent ? (
                                        <div className="mb-3 overflow-hidden rounded-md">
                                            <FileContentHeader
                                                label={t('file.page.tab.preview')}
                                                copied={contentCopied}
                                                copyLabel={t('file.page.copyContent')}
                                                onCopy={() => copyContent(decodedContent)}
                                            />
                                        </div>
                                    ) : null}
                                    <MarkdownRenderer
                                        content={decodedContent}
                                        standalone
                                        sessionId={sessionId}
                                        filePath={filePath}
                                        workspacePath={workspacePath}
                                        fileSearch={{ origin: 'chat' }}
                                    />
                                </div>
                            ) : (
                                <div data-berry-file-source-preview="true" className="min-w-0 max-w-full overflow-hidden rounded-md bg-[var(--app-code-bg)]">
                                    <FileContentHeader
                                        label={language ?? 'text'}
                                        copied={contentCopied}
                                        copyLabel={t('file.page.copyContent')}
                                        onCopy={canCopyContent ? () => copyContent(decodedContent) : undefined}
                                        codeWrap={codeWrap}
                                        wrapEnableLabel={t('code.wrap.enable')}
                                        wrapDisableLabel={t('code.wrap.disable')}
                                        onToggleWrap={() => setCodeWrap(!codeWrap)}
                                    />
                                    <pre
                                        className={`shiki m-0 overflow-y-auto bg-[var(--app-code-bg)] p-3 text-xs font-mono ${codeWrap ? 'overflow-x-hidden' : 'overflow-x-auto'}`}
                                        style={{
                                            whiteSpace: codeWrap ? 'pre-wrap' : 'pre',
                                            ...(codeWrap ? { wordBreak: 'break-word' as const } : {}),
                                        }}
                                    >
                                        <code>{highlighted ?? decodedContent}</code>
                                    </pre>
                                </div>
                            )
                        ) : (
                            <div className="text-sm text-[var(--app-hint)]">{t('file.page.empty')}</div>
                        )
                    ) : (
                        <div className="text-sm text-[var(--app-hint)]">{t('file.page.noChanges')}</div>
                    )}
                </div>
            </div>

            {moreOpen ? (
                <div
                    ref={moreMenuRef}
                    role="menu"
                    className="fixed z-50 w-48 rounded-lg border border-[var(--z-border)] bg-[var(--z-menu)] p-1 shadow-lg"
                    style={moreMenuStyle}
                >
                    {canCopyContent ? (
                        <button type="button" role="menuitem" className={menuItemClass} onClick={() => { setMoreOpen(false); void copyContent(decodedContent) }}>
                            {t('file.page.copyContent')}
                        </button>
                    ) : null}
                    {canDownload ? (
                        <button type="button" role="menuitem" className={menuItemClass} onClick={() => { setMoreOpen(false); downloadBase64File(fileName, fileContentResult!.content!, imageMimeType) }}>
                            <DownloadIcon className="h-3.5 w-3.5" />
                            {t('file.page.download')}
                        </button>
                    ) : null}
                    {previewableFile ? (
                        <button type="button" role="menuitem" className={menuItemClass} onClick={() => { setMoreOpen(false); setDisplayMode('file'); setMarkdownPreviewMode(showMarkdownSource ? 'preview' : 'source') }}>
                            {showMarkdownSource ? t('file.page.tab.preview') : t('file.page.tab.source')}
                        </button>
                    ) : null}
                    <button type="button" role="menuitemcheckbox" aria-checked={codeWrap} className={menuItemClass} onClick={() => { setCodeWrap(!codeWrap) }}>
                        <span className="flex h-4 w-4 items-center justify-center">{codeWrap ? <CheckIcon className="h-3.5 w-3.5" /> : null}</span>
                        {codeWrap ? t('code.wrap.disable') : t('code.wrap.enable')}
                    </button>
                </div>
            ) : null}
        </div>
    )
}
