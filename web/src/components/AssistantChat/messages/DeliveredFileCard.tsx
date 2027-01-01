import { useCallback, useState } from 'react'
import { ApiError } from '@/api/client'
import type { DeliveredFileBlock } from '@/chat/types'
import { useHappyChatContext } from '@/components/AssistantChat/context'

function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes < 100 * 1024 * 1024 ? 1 : 0)} MB`
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function fileBadge(fileName: string, mimeType: string): { label: string; tone: string } {
    const ext = fileName.includes('.') ? fileName.split('.').pop()!.toLowerCase() : ''
    const mime = mimeType.toLowerCase()
    if (ext === 'pdf' || mime === 'application/pdf') {
        return { label: 'PDF', tone: 'bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/25' }
    }
    if (ext === 'xlsx' || ext === 'xls' || ext === 'csv' || mime.includes('spreadsheet') || mime === 'text/csv') {
        return { label: ext.toUpperCase() || 'XLS', tone: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/25' }
    }
    if (ext === 'zip' || ext === 'tar' || ext === 'gz' || ext === 'zst' || ext === '7z' || mime.includes('zip')) {
        return { label: ext.toUpperCase() || 'ZIP', tone: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/25' }
    }
    if (mime.startsWith('image/')) {
        return { label: ext.toUpperCase() || 'IMG', tone: 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/25' }
    }
    if (ext === 'apk' || ext === 'ipa' || ext === 'dmg') {
        return { label: ext.toUpperCase(), tone: 'bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/25' }
    }
    return {
        label: ext ? ext.slice(0, 4).toUpperCase() : 'FILE',
        tone: 'bg-[var(--app-subtle-bg)] text-[var(--app-fg)] border-[var(--app-border)]',
    }
}

function isPreviewable(mimeType: string, fileName: string): boolean {
    const mime = mimeType.toLowerCase()
    const ext = fileName.includes('.') ? fileName.split('.').pop()!.toLowerCase() : ''
    return mime === 'application/pdf'
        || mime.startsWith('image/')
        || mime.startsWith('text/')
        || mime === 'application/json'
        || ext === 'pdf'
        || ext === 'txt'
        || ext === 'md'
}

function formatExpiry(expiresAt: number | null, pinned: boolean): string | null {
    if (pinned) return '已永久保留'
    if (!expiresAt) return null
    const remainingMs = expiresAt - Date.now()
    if (remainingMs <= 0) return '已过期'
    const days = Math.ceil(remainingMs / (24 * 60 * 60 * 1000))
    if (days >= 1) return `${days} 天后自动清理`
    const hours = Math.max(1, Math.ceil(remainingMs / (60 * 60 * 1000)))
    return `${hours} 小时后自动清理`
}

export function DeliveredFileCard(props: { block: DeliveredFileBlock }) {
    const ctx = useHappyChatContext()
    const { block } = props
    const [busy, setBusy] = useState<'download' | 'preview' | 'pin' | null>(null)
    const [pinned, setPinned] = useState<boolean>(block.expiresAt === null)
    const [expired, setExpired] = useState<boolean>(
        block.expiresAt !== null && block.expiresAt <= Date.now()
    )
    const [errorText, setErrorText] = useState<string | null>(null)

    const badge = fileBadge(block.fileName, block.mimeType)
    const canPreview = isPreviewable(block.mimeType, block.fileName)
    const expiryLabel = formatExpiry(block.expiresAt, pinned)

    const handleDownload = useCallback(async (mode: 'download' | 'preview') => {
        if (busy) return
        setBusy(mode)
        setErrorText(null)
        try {
            const ticket = await ctx.api.createFileDownloadTicket(block.fileId)
            if (mode === 'preview') {
                window.open(ticket.inlineUrl, '_blank', 'noopener,noreferrer')
            } else {
                const a = document.createElement('a')
                a.href = ticket.downloadUrl
                a.download = block.fileName
                a.rel = 'noopener noreferrer'
                document.body.appendChild(a)
                a.click()
                a.remove()
            }
        } catch (err) {
            if (err instanceof ApiError && err.status === 404) {
                setExpired(true)
                setErrorText('文件已过期或已被清理')
            } else {
                setErrorText(err instanceof Error ? err.message : '下载失败，请重试')
            }
        } finally {
            setBusy(null)
        }
    }, [busy, ctx.api, block.fileId, block.fileName])

    const handleTogglePin = useCallback(async () => {
        if (busy || expired) return
        setBusy('pin')
        setErrorText(null)
        const nextPinned = !pinned
        try {
            await ctx.api.patchFile(block.fileId, { pinned: nextPinned })
            setPinned(nextPinned)
        } catch (err) {
            if (err instanceof ApiError && err.status === 404) {
                setExpired(true)
                setErrorText('文件已过期或已被清理')
            } else {
                setErrorText(err instanceof Error ? err.message : '更新保留状态失败')
            }
        } finally {
            setBusy(null)
        }
    }, [busy, expired, pinned, ctx.api, block.fileId])

    return (
        <div
            data-testid={`delivered-file-card-${block.fileId}`}
            className="my-1 max-w-full rounded-xl border border-[var(--app-border)] bg-[var(--app-surface)] px-3 py-2.5 shadow-xs"
        >
            <div className="flex items-start gap-2.5 min-w-0">
                <div
                    className={`shrink-0 flex h-10 w-10 items-center justify-center rounded-lg border text-[11px] font-bold tracking-tight ${badge.tone}`}
                >
                    {badge.label}
                </div>
                <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-[var(--app-fg)]" title={block.title ?? block.fileName}>
                        {block.title ?? block.fileName}
                    </div>
                    {block.title && block.title !== block.fileName ? (
                        <div className="truncate text-xs text-[var(--app-hint)]" title={block.fileName}>
                            {block.fileName}
                        </div>
                    ) : null}
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[var(--app-hint)]">
                        <span>{formatBytes(block.size)}</span>
                        {expiryLabel ? <span>· {expiryLabel}</span> : null}
                    </div>
                    {block.caption ? (
                        <div className="mt-1 text-xs text-[var(--app-fg)]/80 break-words">
                            {block.caption}
                        </div>
                    ) : null}
                </div>
            </div>

            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                <button
                    type="button"
                    disabled={expired || busy !== null}
                    onClick={() => void handleDownload('download')}
                    className="inline-flex items-center justify-center rounded-lg bg-[var(--app-button)] px-3 py-1.5 text-xs font-medium text-[var(--app-button-text)] transition-opacity hover:opacity-90 disabled:opacity-45"
                >
                    {busy === 'download' ? '准备中…' : (expired ? '已失效' : '下载文件')}
                </button>
                {canPreview && !expired ? (
                    <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void handleDownload('preview')}
                        className="inline-flex items-center justify-center rounded-lg border border-[var(--app-border)] bg-transparent px-2.5 py-1.5 text-xs font-medium text-[var(--app-fg)] transition-colors hover:bg-[var(--app-subtle-bg)] disabled:opacity-45"
                    >
                        {busy === 'preview' ? '打开中…' : '预览'}
                    </button>
                ) : null}
                {!expired ? (
                    <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void handleTogglePin()}
                        className="inline-flex items-center justify-center rounded-lg border border-[var(--app-border)] bg-transparent px-2.5 py-1.5 text-xs text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] disabled:opacity-45"
                    >
                        {busy === 'pin' ? '保存中…' : (pinned ? '已钉住' : '永久保留')}
                    </button>
                ) : null}
            </div>

            {errorText ? (
                <div className="mt-1.5 text-xs text-red-600 dark:text-red-400">
                    {errorText}
                </div>
            ) : null}
        </div>
    )
}
