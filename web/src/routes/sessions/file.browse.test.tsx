import { describe, expect, it, vi } from 'vitest'
import { render, waitFor } from '@testing-library/react'
import { isBinaryContent, isPureBrowseFileSearch } from '@/routes/sessions/file'
import { ChatMarkdownImage } from '@/components/assistant-ui/markdown-image'
import { HappyChatProvider, type HappyChatContextValue } from '@/components/AssistantChat/context'
import { I18nProvider } from '@/lib/i18n-context'
import { encodeBase64 } from '@/lib/utils'
import type { ApiClient } from '@/api/client'
import { GENERATED_MEDIA_MAX_CONCURRENCY } from '@/lib/generatedMediaPool'

describe('R3-12 file viewer blind-spot guards', () => {
    it('classifies pure browse navigation (directories, chat origin, search) without diff RTT', () => {
        expect(isPureBrowseFileSearch({ tab: 'directories' })).toBe(true)
        expect(isPureBrowseFileSearch({ origin: 'chat' })).toBe(true)
        expect(isPureBrowseFileSearch({ query: 'readme' })).toBe(true)
        expect(isPureBrowseFileSearch({ staged: true, tab: 'directories' })).toBe(false)
        expect(isPureBrowseFileSearch({ staged: false })).toBe(false)
        expect(isPureBrowseFileSearch({ tab: 'changes' })).toBe(false)
        expect(isPureBrowseFileSearch({})).toBe(false)
    })

    it('detects binary content using only the first 8,192 characters without full-string split', () => {
        expect(isBinaryContent('')).toBe(false)
        expect(isBinaryContent('hello world\n\tline 2\r\n')).toBe(false)
        expect(isBinaryContent('prefix\0binary')).toBe(true)
        expect(isBinaryContent('\x01\x02\x03\x04\x05abc')).toBe(true)
        // A NUL byte past 8,192 characters is outside the bounded fast scan window
        const longTextWithTailNul = 'a'.repeat(8_192) + '\0'
        expect(isBinaryContent(longTextWithTailNul)).toBe(false)
        const longTextWithBoundaryNul = 'a'.repeat(8_191) + '\0'
        expect(isBinaryContent(longTextWithBoundaryNul)).toBe(true)
    })

    it('throttles concurrent ChatMarkdownImage loads through generatedMediaPool and sets loading="lazy"', async () => {
        let inFlight = 0
        let peakInFlight = 0
        const resolvers: Array<() => void> = []
        const encoded = encodeBase64('png-data')

        const readSessionFile = vi.fn(() => {
            inFlight += 1
            peakInFlight = Math.max(peakInFlight, inFlight)
            return new Promise<{ success: boolean; content: string; size: number }>((resolve) => {
                resolvers.push(() => {
                    inFlight -= 1
                    resolve({ success: true, content: encoded, size: 8 })
                })
            })
        })

        const api = { readSessionFile } as unknown as ApiClient
        const chatContext: HappyChatContextValue = {
            api,
            sessionId: 'session-pool',
            metadata: { path: '/workspace', host: 'local' },
            terminalToolDisplayMode: 'compact',
            showSessionSummaryInChat: false,
            disabled: false,
            onRefresh: () => {},
            hasMoreMessages: false,
            isSyncingTail: false,
            isLoadingMoreMessages: false,
            loadOlderMessagesPreservingScroll: async () => 'loaded',
        }

        const { container } = render(
            <I18nProvider>
                <HappyChatProvider value={chatContext}>
                    {[1, 2, 3, 4, 5].map((n) => (
                        <ChatMarkdownImage key={n} src={`images/pic-${n}.png`} alt={`Pic ${n}`} />
                    ))}
                </HappyChatProvider>
            </I18nProvider>
        )

        await waitFor(() => {
            expect(readSessionFile).toHaveBeenCalledTimes(GENERATED_MEDIA_MAX_CONCURRENCY)
        })
        expect(peakInFlight).toBe(GENERATED_MEDIA_MAX_CONCURRENCY)

        // Drain all queued fetches
        while (resolvers.length > 0) {
            const next = resolvers.shift()!
            next()
            await Promise.resolve()
        }

        await waitFor(() => {
            const imgs = container.querySelectorAll('img')
            expect(imgs).toHaveLength(5)
            for (const img of imgs) {
                expect(img).toHaveAttribute('loading', 'lazy')
            }
        })
        expect(peakInFlight).toBeLessThanOrEqual(GENERATED_MEDIA_MAX_CONCURRENCY)
    })
})
