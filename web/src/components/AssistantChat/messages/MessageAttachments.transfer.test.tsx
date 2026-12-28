import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import type { ReactElement } from 'react'
import { I18nProvider } from '@/lib/i18n-context'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { AttachmentMetadata } from '@/types/api'
import { DEFAULT_AUTO_LOAD_CHAT_MEDIA, getInitialAutoLoadChatMedia } from '@/hooks/useAutoLoadChatMedia'

const fetchPreview = vi.hoisted(() => vi.fn<ApiClient['fetchMessageAttachmentPreviewBlob']>())
const api = vi.hoisted(() => ({ fetchMessageAttachmentPreviewBlob: fetchPreview }) as unknown as ApiClient)
vi.mock('@/components/AssistantChat/context', () => ({
    useHappyChatContext: () => ({ api, sessionId: 'session-1' }),
    useOptionalHappyChatContext: () => null
}))

import { MessageAttachments } from './MessageAttachments'

const AUTO_LOAD_KEY = 'berry-auto-load-chat-media'


function renderWithI18n(ui: ReactElement) {
    const result = render(<I18nProvider>{ui}</I18nProvider>)
    return { ...result, rerender: (next: ReactElement) => result.rerender(<I18nProvider>{next}</I18nProvider>) }
}

function attachment(overrides: Partial<AttachmentMetadata> = {}): AttachmentMetadata {
    return { id: 'att-1', filename: 'shot.jpg', mimeType: 'image/jpeg', size: 551943, path: '/tmp/shot.jpg', hasPreview: true, ...overrides }
}

let bringIntoView: (isIntersecting: boolean) => void = () => {}

beforeEach(() => {
    localStorage.clear()
    fetchPreview.mockReset().mockResolvedValue(new Blob(['jpeg-bytes'], { type: 'image/jpeg' }))
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:preview-1'), revokeObjectURL: vi.fn() })
    let callback: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null
    let element: Element | null = null
    bringIntoView = (isIntersecting) => { if (callback && element) callback([{ isIntersecting }]) }
    vi.stubGlobal('IntersectionObserver', class {
        constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) { callback = cb }
        observe(el: Element) { element = el }
        unobserve() {}
        disconnect() { callback = null }
    })
})

afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
    localStorage.clear()
})

describe('自动加载对话媒体开关', () => {
    it('默认开启，与今天的行为一致', () => {
        expect(DEFAULT_AUTO_LOAD_CHAT_MEDIA).toBe(true)
        expect(getInitialAutoLoadChatMedia()).toBe(true)
    })

    it('关掉之后，滚动到视口也不会自动取回预览', async () => {
        localStorage.setItem(AUTO_LOAD_KEY, 'false')
        renderWithI18n(<MessageAttachments attachments={[attachment()]} messageId="message-1" />)

        act(() => bringIntoView(true))
        await act(async () => { await Promise.resolve() })

        expect(fetchPreview).not.toHaveBeenCalled()
        expect(screen.queryByAltText('shot.jpg')).toBeNull()
        // 占位行 + 一个手动的加载按钮。
        expect(screen.getByText('shot.jpg')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: '加载' })).toBeInTheDocument()
    })

    it('手动点「加载」之后才开始传，并且显示进度', async () => {
        localStorage.setItem(AUTO_LOAD_KEY, 'false')
        let reportProgress: ((p: { loaded: number; total: number | null }) => void) | undefined
        let resolveFetch: ((blob: Blob) => void) | undefined
        fetchPreview.mockImplementation((_s, _m, _a, _signal, options) => {
            reportProgress = options?.onProgress
            return new Promise<Blob>((resolve) => { resolveFetch = resolve })
        })
        renderWithI18n(<MessageAttachments attachments={[attachment()]} messageId="message-1" />)

        act(() => { screen.getByRole('button', { name: '加载' }).click() })
        expect(fetchPreview).toHaveBeenCalledTimes(1)

        act(() => reportProgress?.({ loaded: 50, total: 200 }))
        expect(screen.getByTestId('attachment-download-progress')).toHaveTextContent('25%')

        await act(async () => { resolveFetch?.(new Blob(['jpeg-bytes'], { type: 'image/jpeg' })) })
        await waitFor(() => expect(screen.getByAltText('shot.jpg')).toBeInTheDocument())
    })
})
