import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ApiError, type ApiClient } from '@/api/client'
import type { DeliveredFileBlock } from '@/chat/types'
import { HappyChatProvider, type HappyChatContextValue } from '@/components/AssistantChat/context'
import { DeliveredFileCard } from './DeliveredFileCard'

const copy = vi.fn(async () => true)
vi.mock('@/hooks/useCopyToClipboard', () => ({
    useCopyToClipboard: () => ({ copied: false, copy }),
}))

const createFileDownloadTicket = vi.fn(async (fileId: string) => ({
    fileId,
    ticket: `dlk_${fileId}`,
    expiresAt: Date.now() + 1800_000,
    downloadUrl: `https://berry.example/api/v1/files/${fileId}/content?ticket=dlk_${fileId}&download=1`,
    inlineUrl: `https://berry.example/api/v1/files/${fileId}/content?ticket=dlk_${fileId}&inline=1`,
}))
const patchFile = vi.fn(async () => ({ file: {} }))

function makeBlock(overrides: Partial<DeliveredFileBlock> = {}): DeliveredFileBlock {
    return {
        kind: 'delivered-file',
        id: 'file:file_1',
        localId: null,
        createdAt: 1700000000000,
        fileId: 'file_1',
        fileName: 'sample.bin',
        mimeType: 'application/octet-stream',
        size: 1024,
        sha256: null,
        title: null,
        caption: null,
        expiresAt: Date.now() + 24 * 60 * 60 * 1000,
        ...overrides,
    }
}

function ctxWith(api: Partial<ApiClient>): HappyChatContextValue {
    return {
        api: api as ApiClient,
        sessionId: 'session-1',
        metadata: null,
        terminalToolDisplayMode: 'compact',
        showSessionSummaryInChat: false,
        disabled: false,
        onRefresh: () => {},
        hasMoreMessages: false,
        isSyncingTail: false,
        isLoadingMoreMessages: false,
        loadOlderMessagesPreservingScroll: async () => 'loaded',
    }
}

function renderCard(api: Partial<ApiClient>, block: DeliveredFileBlock = makeBlock()) {
    return render(
        <HappyChatProvider value={ctxWith(api)}>
            <DeliveredFileCard block={block} />
        </HappyChatProvider>,
    )
}

const mediaApi = (): Partial<ApiClient> => ({
    createFileDownloadTicket,
    patchFile,
    createFileShare: vi.fn(),
    revokeFileShare: vi.fn(),
})

afterEach(() => {
    cleanup()
    copy.mockClear()
    vi.restoreAllMocks()
})

describe('DeliveredFileCard unified media & file rendering (P11)', () => {
    it('renders inline video player with poster, dimensions, duration, and download button', async () => {
        renderCard(mediaApi(), makeBlock({
            fileId: 'file_vid_1',
            fileName: 'demo.mp4',
            mimeType: 'video/mp4',
            size: 2_600_000,
            title: 'BerryOS 60fps 录屏',
            displayMode: 'inline',
            width: 1080,
            height: 1920,
            durationMs: 125_000,
            posterFileId: 'file_poster_1',
        }))
        const video = await screen.findByTestId('delivered-video-file_vid_1')
        expect(video.tagName).toBe('VIDEO')
        expect(video).toHaveAttribute('src', expect.stringContaining('/api/v1/files/file_vid_1/content?ticket='))
        await waitFor(() => {
            expect(video).toHaveAttribute('poster', expect.stringContaining('/api/v1/files/file_poster_1/content?ticket='))
        })
        expect(screen.getByText(/1080×1920/)).toBeInTheDocument()
        expect(screen.getByText(/2:05/)).toBeInTheDocument()
        expect(screen.getByRole('button', { name: '下载原片' })).toBeInTheDocument()
    })

    it('renders inline image with click-to-zoom lightbox', async () => {
        renderCard(mediaApi(), makeBlock({
            fileId: 'file_img_1',
            fileName: 'shot.png',
            mimeType: 'image/png',
            width: 800,
            height: 600,
        }))
        const img = await screen.findByTestId('delivered-image-file_img_1')
        expect(img.tagName).toBe('IMG')
        fireEvent.click(img)
        expect(screen.getByRole('dialog')).toBeInTheDocument()
    })

    it('renders inline audio player for audio MIME', async () => {
        renderCard(mediaApi(), makeBlock({
            fileId: 'file_aud_1',
            fileName: 'voice.mp3',
            mimeType: 'audio/mpeg',
        }))
        const audio = await screen.findByTestId('delivered-audio-file_aud_1')
        expect(audio.tagName).toBe('AUDIO')
    })

    it('respects displayMode=card to render a download card without inline video', () => {
        renderCard(mediaApi(), makeBlock({
            fileId: 'file_card_1',
            fileName: 'clip.mp4',
            mimeType: 'video/mp4',
            displayMode: 'card',
        }))
        expect(screen.queryByTestId('delivered-video-file_card_1')).toBeNull()
        expect(screen.getByRole('button', { name: '下载文件' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: '预览' })).toBeInTheDocument()
    })
})

describe('DeliveredFileCard share links (P11 Phase 3 / 2.2-W2-07)', () => {
    it('creates a time-limited link, copies the absolute URL and revokes it', async () => {
        const expiresAt = Date.now() + 24 * 60 * 60 * 1000
        const createFileShare = vi.fn(async () => ({
            share: {
                id: 'fshr_1',
                fileId: 'file_1',
                expiresAt,
                maxDownloads: null,
                downloadCount: 0,
                revokedAt: null,
                createdAt: Date.now(),
                status: 'active',
            },
            token: 'shr_token',
            url: 'https://berry.example/s/shr_token',
        }))
        const revokeFileShare = vi.fn(async () => ({
            share: {
                id: 'fshr_1',
                fileId: 'file_1',
                expiresAt,
                maxDownloads: null,
                downloadCount: 0,
                revokedAt: Date.now(),
                createdAt: Date.now(),
                status: 'revoked',
            },
        }))
        renderCard({ createFileShare, revokeFileShare, patchFile, createFileDownloadTicket })

        fireEvent.click(screen.getByRole('button', { name: '复制限时链接' }))

        await waitFor(() => expect(createFileShare).toHaveBeenCalledWith('file_1'))
        await waitFor(() => expect(copy).toHaveBeenCalledWith('https://berry.example/s/shr_token'))
        expect(screen.getByTestId('delivered-file-share-status')).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: '撤销链接' }))
        await waitFor(() => expect(revokeFileShare).toHaveBeenCalledWith('file_1', 'fshr_1'))
        await waitFor(() =>
            expect(screen.queryByTestId('delivered-file-share-status')).not.toBeInTheDocument()
        )
    })

    it('turns a 404 on share creation into the expired state', async () => {
        const createFileShare = vi.fn(async () => {
            throw new ApiError('HTTP 404', 404, 'file_not_found', '{"error":{"code":"file_not_found"}}')
        })
        renderCard({ createFileShare, patchFile, createFileDownloadTicket })

        fireEvent.click(screen.getByRole('button', { name: '复制限时链接' }))

        await waitFor(() => expect(screen.getByText('文件已过期或已被清理')).toBeInTheDocument())
        expect(screen.getByRole('button', { name: '已失效' })).toBeDisabled()
        expect(screen.queryByRole('button', { name: '复制限时链接' })).not.toBeInTheDocument()
    })

    it('hides share and download actions for an already expired card', () => {
        renderCard(
            { createFileShare: vi.fn(), patchFile, createFileDownloadTicket },
            makeBlock({ expiresAt: Date.now() - 1_000 }),
        )

        expect(screen.getByRole('button', { name: '已失效' })).toBeDisabled()
        expect(screen.queryByRole('button', { name: '复制限时链接' })).not.toBeInTheDocument()
    })
})
