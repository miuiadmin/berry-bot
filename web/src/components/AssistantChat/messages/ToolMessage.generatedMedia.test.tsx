import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ApiError, ApiTimeoutError, type ApiClient } from '@/api/client'
import { HappyChatProvider } from '@/components/AssistantChat/context'
import { GeneratedImageCard } from '@/components/AssistantChat/messages/ToolMessage'
import { I18nProvider } from '@/lib/i18n-context'
import type { HappyChatContextValue } from '@/components/AssistantChat/context'

type IntersectionRecord = {
    callback: IntersectionObserverCallback
    options: IntersectionObserverInit | undefined
    elements: Set<Element>
    disconnected: boolean
}

let observerRecords: IntersectionRecord[] = []

function installControlledIntersectionObserver() {
    observerRecords = []
    class ControlledIntersectionObserver implements IntersectionObserver {
        readonly root: Element | Document | null = null
        readonly rootMargin: string
        readonly thresholds: ReadonlyArray<number> = [0]
        private readonly record: IntersectionRecord

        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
            this.rootMargin = options?.rootMargin ?? ''
            this.record = {
                callback,
                options,
                elements: new Set(),
                disconnected: false,
            }
            observerRecords.push(this.record)
        }

        observe(target: Element): void {
            this.record.elements.add(target)
        }

        unobserve(target: Element): void {
            this.record.elements.delete(target)
        }

        disconnect(): void {
            this.record.disconnected = true
            this.record.elements.clear()
        }

        takeRecords(): IntersectionObserverEntry[] {
            return []
        }
    }

    vi.stubGlobal('IntersectionObserver', ControlledIntersectionObserver)
}

function triggerIntersection(isIntersecting: boolean, element?: Element) {
    for (const record of [...observerRecords]) {
        if (record.disconnected) continue
        const targets = element
            ? (record.elements.has(element) ? [element] : [])
            : Array.from(record.elements)
        if (targets.length === 0) continue
        act(() => {
            record.callback(
                targets.map((target) => ({ isIntersecting, target } as IntersectionObserverEntry)),
                {} as IntersectionObserver
            )
        })
    }
}

function createContextValue(getGeneratedImageBlob: ReturnType<typeof vi.fn>): HappyChatContextValue {
    const api = { getGeneratedImageBlob } as unknown as ApiClient
    return {
        api,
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

function renderCard(options: {
    mimeType: string | null
    locale?: 'en' | 'zh-CN'
    imageId?: string
    fileName?: string
    getGeneratedImageBlob?: ReturnType<typeof vi.fn>
}) {
    if (options.locale) {
        localStorage.setItem('berry-lang', options.locale)
    } else {
        localStorage.removeItem('berry-lang')
    }

    const getGeneratedImageBlob = options.getGeneratedImageBlob ?? vi.fn(async () => new Blob(['x'], { type: options.mimeType ?? 'image/png' }))
    const value = createContextValue(getGeneratedImageBlob)

    const result = render(
        <I18nProvider>
            <HappyChatProvider value={value}>
                <GeneratedImageCard
                    block={{
                        kind: 'generated-image',
                        id: `block-${options.imageId ?? 'img-1'}`,
                        localId: null,
                        createdAt: 1,
                        imageId: options.imageId ?? 'img-1',
                        fileName: options.fileName ?? 'clip.mp4',
                        mimeType: options.mimeType,
                    }}
                />
            </HappyChatProvider>
        </I18nProvider>
    )

    return { getGeneratedImageBlob, ...result }
}

beforeEach(() => {
    installControlledIntersectionObserver()
})

afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

describe('GeneratedImageCard media fetch, viewport lazy loading, and retry', () => {
    it('labels displayed images in English without implying AI generation', () => {
        renderCard({ mimeType: 'image/png', locale: 'en' })

        expect(screen.getByText('Displayed image: clip.mp4')).toBeInTheDocument()
        expect(screen.queryByText(/Generated image/)).not.toBeInTheDocument()
    })

    it('localizes the displayed image label in Chinese', () => {
        renderCard({ mimeType: 'image/png', locale: 'zh-CN' })

        expect(screen.getByText('展示图片：clip.mp4')).toBeInTheDocument()
        expect(screen.queryByText(/Generated image/)).not.toBeInTheDocument()
    })

    it('does not call the API for an untouched video card', async () => {
        const { getGeneratedImageBlob } = renderCard({ mimeType: 'video/mp4' })

        expect(screen.getByRole('button', { name: 'Load video' })).toBeInTheDocument()
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(getGeneratedImageBlob).not.toHaveBeenCalled()
    })

    it('fetches the blob with an AbortSignal after the user clicks Load video', async () => {
        const { getGeneratedImageBlob } = renderCard({ mimeType: 'video/mp4' })

        fireEvent.click(screen.getByRole('button', { name: 'Load video' }))

        await waitFor(() => {
            expect(getGeneratedImageBlob).toHaveBeenCalledWith(
                'session-1',
                'img-1',
                expect.objectContaining({ signal: expect.any(AbortSignal) })
            )
        })
    })

    it('lazy-loads images only after entering the viewport (with 200px rootMargin)', async () => {
        const { getGeneratedImageBlob } = renderCard({ mimeType: 'image/png', fileName: 'chart.png' })

        expect(observerRecords).toHaveLength(1)
        expect(observerRecords[0]?.options?.rootMargin).toBe('200px')
        // Off-screen: must not fire a request before intersecting
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(getGeneratedImageBlob).not.toHaveBeenCalled()

        triggerIntersection(true)

        await waitFor(() => {
            expect(getGeneratedImageBlob).toHaveBeenCalledWith(
                'session-1',
                'img-1',
                expect.objectContaining({ signal: expect.any(AbortSignal) })
            )
        })
    })

    it('gracefully degrades and fetches on mount when IntersectionObserver is unavailable', async () => {
        vi.stubGlobal('IntersectionObserver', undefined)
        const { getGeneratedImageBlob } = renderCard({ mimeType: 'image/png', fileName: 'fallback.png' })

        await waitFor(() => {
            expect(getGeneratedImageBlob).toHaveBeenCalledWith(
                'session-1',
                'img-1',
                expect.objectContaining({ signal: expect.any(AbortSignal) })
            )
        })
    })

    it('aborts an in-flight image request when the card leaves the viewport or unmounts', async () => {
        const capturedSignals: AbortSignal[] = []
        const getGeneratedImageBlob = vi.fn((_sessionId: string, _imageId: string, opts?: { signal?: AbortSignal }) => {
            if (opts?.signal) capturedSignals.push(opts.signal)
            return new Promise<Blob>((_resolve, reject) => {
                opts?.signal?.addEventListener('abort', () => reject(opts.signal?.reason), { once: true })
            })
        })

        const { unmount } = renderCard({ mimeType: 'image/png', getGeneratedImageBlob })
        triggerIntersection(true)

        await waitFor(() => {
            expect(capturedSignals).toHaveLength(1)
        })
        expect(capturedSignals[0]?.aborted).toBe(false)

        // Leaves viewport before completion -> in-flight request is aborted
        triggerIntersection(false)
        expect(capturedSignals[0]?.aborted).toBe(true)

        // Re-enters viewport -> fresh request starts, and unmount aborts it too
        triggerIntersection(true)
        await waitFor(() => {
            expect(capturedSignals).toHaveLength(2)
        })
        expect(capturedSignals[1]?.aborted).toBe(false)

        unmount()
        expect(capturedSignals[1]?.aborted).toBe(true)
    })

    it('bounds concurrent in-flight generated image requests across multiple cards and cancels queued cards leaving viewport', async () => {
        const resolvers = new Map<string, (blob: Blob) => void>()
        let inFlight = 0
        let maxInFlight = 0
        const startedIds: string[] = []

        const getGeneratedImageBlob = vi.fn((_sessionId: string, imageId: string, opts?: { signal?: AbortSignal }) => {
            startedIds.push(imageId)
            inFlight += 1
            maxInFlight = Math.max(maxInFlight, inFlight)
            return new Promise<Blob>((resolve, reject) => {
                const cleanup = () => {
                    inFlight -= 1
                    resolvers.delete(imageId)
                }
                resolvers.set(imageId, (blob) => {
                    cleanup()
                    resolve(blob)
                })
                opts?.signal?.addEventListener('abort', () => {
                    cleanup()
                    reject(opts.signal?.reason)
                }, { once: true })
            })
        })

        const value = createContextValue(getGeneratedImageBlob)
        const blocks = ['img-1', 'img-2', 'img-3', 'img-4', 'img-5'].map((imageId) => ({
            kind: 'generated-image' as const,
            id: `block-${imageId}`,
            localId: null,
            createdAt: 1,
            imageId,
            fileName: `${imageId}.png`,
            mimeType: 'image/png',
        }))

        const { container } = render(
            <I18nProvider>
                <HappyChatProvider value={value}>
                    {blocks.map((block) => <GeneratedImageCard key={block.id} block={block} />)}
                </HappyChatProvider>
            </I18nProvider>
        )

        // Bring all 5 cards into view at once
        triggerIntersection(true)

        await waitFor(() => {
            expect(startedIds).toHaveLength(3)
        })
        expect(maxInFlight).toBe(3)
        expect(startedIds).toEqual(['img-1', 'img-2', 'img-3'])

        // Card 4 leaves viewport while still queued: it must never start
        const card4 = container.querySelector('[data-berry-generated-media-id="img-4"]')!
        triggerIntersection(false, card4)

        // Complete the first 3 requests -> only img-5 should start next
        act(() => {
            resolvers.get('img-1')?.(new Blob(['1'], { type: 'image/png' }))
            resolvers.get('img-2')?.(new Blob(['2'], { type: 'image/png' }))
            resolvers.get('img-3')?.(new Blob(['3'], { type: 'image/png' }))
        })

        await waitFor(() => {
            expect(startedIds).toEqual(['img-1', 'img-2', 'img-3', 'img-5'])
        })
        expect(maxInFlight).toBe(3)

        act(() => {
            resolvers.get('img-5')?.(new Blob(['5'], { type: 'image/png' }))
        })
    })

    it('shows localized error details (504/503/timeout/network) with a Retry button that refetches on click', async () => {
        const getGeneratedImageBlob = vi.fn()
            .mockRejectedValueOnce(new ApiError('HTTP 504', 504))
            .mockRejectedValueOnce(new ApiTimeoutError('GET', 25_000))
            .mockResolvedValueOnce(new Blob(['ok-image'], { type: 'image/png' }))

        renderCard({ mimeType: 'image/png', locale: 'zh-CN', fileName: 'plot.png', getGeneratedImageBlob })
        triggerIntersection(true)

        await waitFor(() => {
            expect(screen.getByText(/等待会话响应超时（504）/)).toBeInTheDocument()
        })
        const retryButton = screen.getByRole('button', { name: '重试' })
        expect(retryButton).toBeInTheDocument()

        // First retry hits client timeout
        fireEvent.click(retryButton)
        await waitFor(() => {
            expect(screen.getByText(/请求超时/)).toBeInTheDocument()
        })

        // Second retry succeeds and renders the image preview
        fireEvent.click(screen.getByRole('button', { name: '重试' }))
        await waitFor(() => {
            expect(screen.getByAltText('plot.png')).toBeInTheDocument()
        })
        expect(getGeneratedImageBlob).toHaveBeenCalledTimes(3)
    })

    it('shows localized 503 and network error messages in English with a Retry button', async () => {
        const getGeneratedImageBlob = vi.fn()
            .mockRejectedValueOnce(new ApiError('HTTP 503', 503))
            .mockRejectedValueOnce(new TypeError('Failed to fetch'))

        renderCard({ mimeType: 'image/png', locale: 'en', fileName: 'diagram.png', getGeneratedImageBlob })
        triggerIntersection(true)

        await waitFor(() => {
            expect(screen.getByText(/Session is temporarily unavailable \(503\)/)).toBeInTheDocument()
        })
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

        await waitFor(() => {
            expect(screen.getByText(/Network error/)).toBeInTheDocument()
        })
        expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    })

    it('loads audio on demand and renders controls', async () => {
        renderCard({ mimeType: 'audio/wav' })

        fireEvent.click(screen.getByRole('button', { name: 'Load audio' }))

        await waitFor(() => {
            expect(document.querySelector('audio[controls]')).toBeInTheDocument()
        })
    })

    it('loads unknown files on demand and renders a download link', async () => {
        renderCard({ mimeType: 'application/octet-stream' })

        const prepareButton = screen.getByRole('button', { name: 'Prepare download' })
        expect(prepareButton.closest('[data-berry-generated-media-id]')).toHaveAttribute('data-berry-generated-media-id', 'img-1')
        expect(prepareButton).toHaveAttribute('data-berry-generated-media-download', 'true')
        fireEvent.click(prepareButton)

        await waitFor(() => {
            expect(screen.getByRole('link', { name: /Download clip\.mp4/ })).toHaveAttribute('download', 'clip.mp4')
        })
        expect(screen.getByRole('link', { name: /Download clip\.mp4/ }).closest('[data-berry-generated-media-id]')).toHaveAttribute('data-berry-generated-media-loaded', 'true')
        expect(screen.getByRole('link', { name: /Download clip\.mp4/ })).toHaveAttribute('data-berry-generated-media-download', 'true')
    })
})
