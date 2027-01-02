import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError } from '@/api/client'
import type { DeliveredFileBlock } from '@/chat/types'
import { useHappyChatContext } from '@/components/AssistantChat/context'
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard'

type MediaKind = 'video' | 'image' | 'audio' | 'file'

function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes < 100 * 1024 * 1024 ? 1 : 0)} MB`
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function formatDuration(durationMs: number | null | undefined): string | null {
    if (!durationMs || !Number.isFinite(durationMs) || durationMs <= 0) return null
    const totalSec = Math.max(1, Math.round(durationMs / 1000))
    const mins = Math.floor(totalSec / 60)
    const secs = totalSec % 60
    return `${mins}:${secs.toString().padStart(2, '0')}`
}

function resolveMediaKind(block: DeliveredFileBlock): MediaKind {
    if (block.displayMode === 'card') return 'file'
    const mime = block.mimeType.toLowerCase()
    const ext = block.fileName.includes('.') ? block.fileName.split('.').pop()!.toLowerCase() : ''
    if (mime.startsWith('video/') || ['mp4', 'webm', 'mov', 'm4v', 'mkv'].includes(ext)) {
        return 'video'
    }
    if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp'].includes(ext)) {
        return 'image'
    }
    if (mime.startsWith('audio/') || ['mp3', 'm4a', 'wav', 'ogg', 'opus'].includes(ext)) {
        return 'audio'
    }
    return 'file'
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
    if (mime.startsWith('video/')) {
        return { label: ext.toUpperCase() || 'VID', tone: 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-500/25' }
    }
    if (mime.startsWith('audio/')) {
        return { label: ext.toUpperCase() || 'AUD', tone: 'bg-fuchsia-500/15 text-fuchsia-700 dark:text-fuchsia-300 border-fuchsia-500/25' }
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
        || mime.startsWith('video/')
        || mime.startsWith('audio/')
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
    const [busy, setBusy] = useState<'download' | 'preview' | 'pin' | 'share' | 'revoke' | null>(null)
    const [pinned, setPinned] = useState<boolean>(block.expiresAt === null)
    const [expired, setExpired] = useState<boolean>(
        block.expiresAt !== null && block.expiresAt <= Date.now()
    )
    const [errorText, setErrorText] = useState<string | null>(null)
    const [inlineUrl, setInlineUrl] = useState<string | null>(null)
    const [posterUrl, setPosterUrl] = useState<string | null>(null)
    const [mediaLoading, setMediaLoading] = useState<boolean>(false)
    const [lightboxOpen, setLightboxOpen] = useState<boolean>(false)
    const mediaRetryRef = useRef<number>(0)
    const apiRef = useRef(ctx.api)
    apiRef.current = ctx.api
    const [share, setShare] = useState<{ id: string; url: string; expiresAt: number } | null>(null)
    const { copied: linkCopied, copy: copyLink } = useCopyToClipboard()

    const mediaKind = resolveMediaKind(block)
    const isInlineMedia = mediaKind !== 'file'
    const badge = fileBadge(block.fileName, block.mimeType)
    const canPreview = isPreviewable(block.mimeType, block.fileName)
    const expiryLabel = formatExpiry(block.expiresAt, pinned)
    const durationLabel = formatDuration(block.durationMs)
    const dimensionsLabel = block.width && block.height ? `${block.width}×${block.height}` : null

    const loadInlineMedia = useCallback(async () => {
        if (!isInlineMedia || expired) return
        if (typeof apiRef.current?.createFileDownloadTicket !== 'function') return
        setMediaLoading(true)
        setErrorText(null)
        try {
            const ticket = await apiRef.current.createFileDownloadTicket(block.fileId)
            setInlineUrl(ticket.inlineUrl)
            if (block.posterFileId) {
                apiRef.current.createFileDownloadTicket(block.posterFileId)
                    .then((pt) => setPosterUrl(pt.inlineUrl))
                    .catch(() => { /* best-effort poster */ })
            }
        } catch (err) {
            if (err instanceof ApiError && err.status === 404) {
                setExpired(true)
                setErrorText('文件已过期或已被清理')
            } else {
                setErrorText(err instanceof Error ? err.message : '媒体加载失败，可点击重试或直接下载')
            }
        } finally {
            setMediaLoading(false)
        }
    }, [isInlineMedia, expired, block.fileId, block.posterFileId])

    useEffect(() => {
        if (!isInlineMedia || expired) return
        if (typeof apiRef.current?.createFileDownloadTicket !== 'function') return
        mediaRetryRef.current = 0
        setInlineUrl(null)
        setPosterUrl(null)
        let cancelled = false
        setMediaLoading(true)
        void apiRef.current.createFileDownloadTicket(block.fileId).then((ticket) => {
            if (cancelled) return
            setInlineUrl(ticket.inlineUrl)
            setMediaLoading(false)
        }).catch((err) => {
            if (cancelled) return
            setMediaLoading(false)
            if (err instanceof ApiError && err.status === 404) {
                setExpired(true)
                setErrorText('文件已过期或已被清理')
            } else {
                setErrorText(err instanceof Error ? err.message : '媒体加载失败，可点击重试或直接下载')
            }
        })
        if (block.posterFileId) {
            void apiRef.current.createFileDownloadTicket(block.posterFileId).then((pt) => {
                if (!cancelled) setPosterUrl(pt.inlineUrl)
            }).catch(() => { /* optional poster */ })
        }
        return () => { cancelled = true }
    }, [isInlineMedia, expired, block.fileId, block.posterFileId])

    const handleMediaError = useCallback(() => {
        if (mediaRetryRef.current < 1 && !expired) {
            mediaRetryRef.current += 1
            void loadInlineMedia()
        } else {
            setErrorText('媒体播放失败，请点击下方「下载」保存后播放')
        }
    }, [expired, loadInlineMedia])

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

    const handleCreateShare = useCallback(async () => {
        if (busy || expired) return
        setBusy('share')
        setErrorText(null)
        try {
            const created = await ctx.api.createFileShare(block.fileId)
            setShare({ id: created.share.id, url: created.url, expiresAt: created.share.expiresAt })
            const copiedUrl = await copyLink(created.url)
            if (!copiedUrl) {
                setErrorText('已生成限时链接，请手动复制')
            }
        } catch (err) {
            if (err instanceof ApiError && err.status === 404) {
                setExpired(true)
                setErrorText('文件已过期或已被清理')
            } else {
                setErrorText(err instanceof Error ? err.message : '生成限时链接失败')
            }
        } finally {
            setBusy(null)
        }
    }, [busy, expired, ctx.api, block.fileId, copyLink])

    const handleRevokeShare = useCallback(async () => {
        if (!share || busy) return
        setBusy('revoke')
        setErrorText(null)
        try {
            await ctx.api.revokeFileShare(block.fileId, share.id)
            setShare(null)
        } catch (err) {
            setErrorText(err instanceof Error ? err.message : '撤销限时链接失败')
        } finally {
            setBusy(null)
        }
    }, [busy, share, ctx.api, block.fileId])

    return (
        <div
            data-testid={`delivered-file-card-${block.fileId}`}
            data-media-kind={mediaKind}
            className="my-1 max-w-full rounded-xl border border-[var(--app-border)] bg-[var(--app-surface)] px-3 py-2.5 shadow-xs"
        >
            {isInlineMedia && !expired ? (
                <div className="mb-2.5 overflow-hidden rounded-lg bg-black/5 dark:bg-black/30">
                    {mediaKind === 'video' ? (
                        inlineUrl ? (
                            <video
                                data-testid={`delivered-video-${block.fileId}`}
                                src={inlineUrl}
                                poster={posterUrl ?? undefined}
                                controls
                                playsInline
                                preload="metadata"
                                onError={handleMediaError}
                                className="mx-auto block max-h-[460px] w-full rounded-lg bg-black object-contain"
                            />
                        ) : (
                            <div className="flex h-40 items-center justify-center text-xs text-[var(--app-hint)]">
                                {mediaLoading ? '正在加载视频…' : '视频暂不可用'}
                            </div>
                        )
                    ) : mediaKind === 'image' ? (
                        inlineUrl ? (
                            <button
                                type="button"
                                onClick={() => setLightboxOpen(true)}
                                className="block w-full cursor-zoom-in border-0 bg-transparent p-0 text-left"
                                title="点击放大查看"
                            >
                                <img
                                    data-testid={`delivered-image-${block.fileId}`}
                                    src={inlineUrl}
                                    alt={block.title ?? block.fileName}
                                    loading="lazy"
                                    onError={handleMediaError}
                                    className="mx-auto block max-h-[440px] max-w-full rounded-lg object-contain"
                                />
                            </button>
                        ) : (
                            <div className="flex h-32 items-center justify-center text-xs text-[var(--app-hint)]">
                                {mediaLoading ? '正在加载图片…' : '图片暂不可用'}
                            </div>
                        )
                    ) : mediaKind === 'audio' ? (
                        inlineUrl ? (
                            <div className="p-2">
                                <audio
                                    data-testid={`delivered-audio-${block.fileId}`}
                                    src={inlineUrl}
                                    controls
                                    preload="metadata"
                                    onError={handleMediaError}
                                    className="w-full"
                                />
                            </div>
                        ) : (
                            <div className="flex h-12 items-center justify-center text-xs text-[var(--app-hint)]">
                                {mediaLoading ? '正在加载音频…' : '音频暂不可用'}
                            </div>
                        )
                    ) : null}
                </div>
            ) : null}

            <div className="flex items-start gap-2.5 min-w-0">
                {!isInlineMedia ? (
                    <div
                        className={`shrink-0 flex h-10 w-10 items-center justify-center rounded-lg border text-[11px] font-bold tracking-tight ${badge.tone}`}
                    >
                        {badge.label}
                    </div>
                ) : null}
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
                        {block.size > 0 ? <span>{formatBytes(block.size)}</span> : null}
                        {dimensionsLabel ? <span>· {dimensionsLabel}</span> : null}
                        {durationLabel ? <span>· {durationLabel}</span> : null}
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
                    {busy === 'download' ? '准备中…' : (expired ? '已失效' : (mediaKind === 'video' ? '下载原片' : '下载文件'))}
                </button>
                {canPreview && !expired && !isInlineMedia ? (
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
                {!expired ? (
                    <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void handleCreateShare()}
                        className="inline-flex items-center justify-center rounded-lg border border-[var(--app-border)] bg-transparent px-2.5 py-1.5 text-xs font-medium text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] disabled:opacity-45"
                    >
                        {busy === 'share'
                            ? '生成中…'
                            : share
                                ? (linkCopied ? '已复制链接' : '复制限时链接')
                                : '复制限时链接'}
                    </button>
                ) : null}
            </div>

            {share && !expired ? (
                <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-[var(--app-hint)]">
                    <span data-testid="delivered-file-share-status">
                        限时链接有效至 {new Date(share.expiresAt).toLocaleString()}
                    </span>
                    <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void copyLink(share.url)}
                        className="rounded-md border border-[var(--app-border)] px-2 py-0.5 text-[11px] transition-colors hover:bg-[var(--app-subtle-bg)] disabled:opacity-45"
                    >
                        {linkCopied ? '已复制' : '复制链接'}
                    </button>
                    <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void handleRevokeShare()}
                        className="rounded-md border border-[var(--app-border)] px-2 py-0.5 text-[11px] transition-colors hover:bg-[var(--app-subtle-bg)] disabled:opacity-45"
                    >
                        {busy === 'revoke' ? '撤销中…' : '撤销链接'}
                    </button>
                </div>
            ) : null}

            {errorText ? (
                <div className="mt-1.5 text-xs text-red-600 dark:text-red-400">
                    {errorText}
                </div>
            ) : null}

            {lightboxOpen && inlineUrl && mediaKind === 'image' ? (
                <div
                    role="dialog"
                    aria-modal="true"
                    onClick={() => setLightboxOpen(false)}
                    className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4"
                >
                    <img
                        src={inlineUrl}
                        alt={block.title ?? block.fileName}
                        className="max-h-[92vh] max-w-[94vw] rounded-lg object-contain shadow-2xl"
                    />
                </div>
            ) : null}
        </div>
    )
}
