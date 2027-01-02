import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { DeliveredFileBlock } from '@/chat/types'
import { DeliveredFileCard } from './DeliveredFileCard'

const createFileDownloadTicket = vi.fn(async (fileId: string) => ({
    fileId,
    ticket: `dlk_${fileId}`,
    expiresAt: Date.now() + 1800_000,
    downloadUrl: `https://berry.example/api/v1/files/${fileId}/content?ticket=dlk_${fileId}&download=1`,
    inlineUrl: `https://berry.example/api/v1/files/${fileId}/content?ticket=dlk_${fileId}&inline=1`,
}))
const patchFile = vi.fn(async () => ({ file: {} }))

vi.mock('@/components/AssistantChat/context', () => ({
    useHappyChatContext: () => ({
        api: {
            createFileDownloadTicket,
            patchFile,
        },
    }),
}))

function makeBlock(overrides: Partial<DeliveredFileBlock>): DeliveredFileBlock {
    return {
        kind: 'delivered-file',
        id: 'file:file_1:0',
        localId: null,
        createdAt: 1700000000000,
        fileId: 'file_1',
        fileName: 'sample.bin',
        mimeType: 'application/octet-stream',
        size: 1024,
        sha256: null,
        title: null,
        caption: null,
        expiresAt: Date.now() + 86_400_000,
        ...overrides,
    }
}

describe('DeliveredFileCard unified media & file rendering (P11)', () => {
    it('renders inline video player with poster, dimensions, duration, and download button', async () => {
        render(
            <DeliveredFileCard
                block={makeBlock({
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
                })}
            />
        )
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
        render(
            <DeliveredFileCard
                block={makeBlock({
                    fileId: 'file_img_1',
                    fileName: 'shot.png',
                    mimeType: 'image/png',
                    width: 800,
                    height: 600,
                })}
            />
        )
        const img = await screen.findByTestId('delivered-image-file_img_1')
        expect(img.tagName).toBe('IMG')
        fireEvent.click(img)
        expect(screen.getByRole('dialog')).toBeInTheDocument()
    })

    it('renders inline audio player for audio MIME', async () => {
        render(
            <DeliveredFileCard
                block={makeBlock({
                    fileId: 'file_aud_1',
                    fileName: 'voice.mp3',
                    mimeType: 'audio/mpeg',
                })}
            />
        )
        const audio = await screen.findByTestId('delivered-audio-file_aud_1')
        expect(audio.tagName).toBe('AUDIO')
    })

    it('respects displayMode=card to render a download card without inline video', () => {
        render(
            <DeliveredFileCard
                block={makeBlock({
                    fileId: 'file_card_1',
                    fileName: 'clip.mp4',
                    mimeType: 'video/mp4',
                    displayMode: 'card',
                })}
            />
        )
        expect(screen.queryByTestId('delivered-video-file_card_1')).toBeNull()
        expect(screen.getByRole('button', { name: '下载文件' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: '预览' })).toBeInTheDocument()
    })
})
