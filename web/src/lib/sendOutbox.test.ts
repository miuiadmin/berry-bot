import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SendMessageInput } from '@/hooks/mutations/useSendMessage'
import {
    MAX_PERSISTED_PREVIEW_URL_CHARS,
    OUTBOX_PERSIST_DEBOUNCE_MS,
    SEND_OUTBOX_CAPACITY,
    failedSends,
    flushSendOutbox,
    forgetSend,
    listSends,
    markSendAttempted,
    markSendFailed,
    outboxIsFull,
    putSendBehindTheLine,
    reloadSendOutboxForTests,
    rememberSend,
    resetSendOutbox,
    sendOrderRank,
    subscribeSendOutbox,
} from './sendOutbox'

const input = (localId: string, sessionId = 'session-1'): SendMessageInput => ({
    sessionId, text: `text of ${localId}`, localId, createdAt: 1_000,
    attachments: [{ id: 'a1', filename: 'notes.txt', mimeType: 'text/plain', size: 7, path: '/tmp/notes.txt' }],
    scheduledAt: null, deliveryMode: 'queue', live: true, draftWrites: [],
})

describe('send outbox', () => {
    beforeEach(() => {
        resetSendOutbox()
    })

    it('keeps a send from the moment it leaves the composer until its fate leaves this page', () => {
        rememberSend(input('local-a'))
        rememberSend(input('local-b'))
        expect(listSends('session-1').map((send) => send.input.localId)).toEqual(['local-a', 'local-b'])
        expect(listSends('session-1')[0]).toEqual({ input: input('local-a'), failed: null })
        // Said again (a retry, or a page that found it after a reload): still one entry.
        rememberSend(input('local-a'))
        expect(listSends('session-1')).toHaveLength(2)
        forgetSend('session-1', 'local-a')
        expect(listSends('session-1').map((send) => send.input.localId)).toEqual(['local-b'])
        // Nothing of it left: forgetting again changes nothing.
        forgetSend('session-1', 'local-a')
        expect(listSends('session-1')).toHaveLength(1)
    })

    it('marks a failed send with its reason, and only a send it has', () => {
        rememberSend(input('local-a'))
        rememberSend(input('local-b'))
        markSendFailed('session-1', 'local-a', 'HTTP 502 Bad Gateway')
        expect(listSends('session-1')[0]?.failed).toBe('HTTP 502 Bad Gateway')
        markSendFailed('session-1', 'local-x', 'nothing to mark')
        expect(listSends('session-1')).toHaveLength(2)
        // A send that failed has left the line: the one behind it is first now.
        expect([...sendOrderRank('session-1')]).toEqual([['local-b', 0]])
    })

    it('keeps every send: full, it says so, and the oldest is not let go to make room', () => {
        expect(outboxIsFull()).toBe(false)
        for (let at = 0; at < SEND_OUTBOX_CAPACITY; at++) rememberSend(input(`local-${at}`))
        expect(outboxIsFull()).toBe(true)
        // One more is not this store's to refuse (the sender is asked first); but nor is it carried by dropping the oldest.
        rememberSend(input('one-more'))
        expect(listSends('session-1')).toHaveLength(SEND_OUTBOX_CAPACITY + 1)
        expect(listSends('session-1')[0]?.input.localId).toBe('local-0')
        forgetSend('session-1', 'local-0')
        expect(outboxIsFull()).toBe(true)
        forgetSend('session-1', 'local-1')
        expect(outboxIsFull()).toBe(false)
    })

    it('notes when a send\'s request left the page, and keeps that across a reload', () => {
        rememberSend(input('local-a'))
        expect(listSends('session-1')[0]?.attemptedAt).toBeUndefined()
        const now = Date.now()
        markSendAttempted('session-1', 'local-a')
        const attemptedAt = listSends('session-1')[0]?.attemptedAt
        // Noted at the time of the call: the same moment, to within what a loaded machine may take.
        expect(Math.abs(attemptedAt! - now)).toBeLessThan(1_000)
        reloadSendOutboxForTests()
        expect(listSends('session-1')[0]?.attemptedAt).toBe(attemptedAt)
        // A send it does not have is nothing to note.
        markSendAttempted('session-1', 'local-x')
        expect(listSends('session-1')).toHaveLength(1)
    })

    it('is per session, and survives a reload', () => {
        rememberSend(input('local-a', 'session-1'))
        rememberSend(input('local-a', 'session-2'))
        reloadSendOutboxForTests()
        expect(listSends('session-1').map((send) => send.input.text)).toEqual(['text of local-a'])
        expect(listSends('session-2').map((send) => send.input.text)).toEqual(['text of local-a'])
        expect(listSends('session-3')).toEqual([])
    })

    it('survives storage that holds something else', () => {
        sessionStorage.setItem('berry:send-outbox:v1', '{"not":"an array"}')
        reloadSendOutboxForTests()
        expect(listSends('session-1')).toEqual([])
        rememberSend(input('local-a'))
        expect(listSends('session-1')).toHaveLength(1)
    })

    it('says where each send sits in the line to go out, and a send said again keeps its place in it', () => {
        rememberSend(input('local-a'))
        rememberSend(input('local-b'))
        expect([...sendOrderRank('session-1')]).toEqual([['local-a', 0], ['local-b', 1]])
        // Said again: one entry still, where it was. That is where it will be posted from.
        rememberSend(input('local-a'))
        expect([...sendOrderRank('session-1')]).toEqual([['local-a', 0], ['local-b', 1]])
        forgetSend('session-1', 'local-b')
        expect([...sendOrderRank('session-1')]).toEqual([['local-a', 0]])
    })

    it('puts a retry typed here behind the line, as the pipeline posts it, and keeps what its entry carries', () => {
        rememberSend(input('local-a'))
        markSendAttempted('session-1', 'local-a')
        markSendFailed('session-1', 'local-a', 'HTTP 502 Bad Gateway')
        rememberSend(input('local-b'))
        // Still a failed one: behind everything, not on its way.
        expect([...sendOrderRank('session-1')]).toEqual([['local-b', 0]])
        // Retried by the user: behind the other, where the pipeline posts it, and said again there.
        putSendBehindTheLine('session-1', 'local-a')
        rememberSend(input('local-a'))
        expect(listSends('session-1').map((send) => send.input.localId)).toEqual(['local-b', 'local-a'])
        expect([...sendOrderRank('session-1')]).toEqual([['local-b', 0], ['local-a', 1]])
        // What it carried is kept: a page that comes after a reload asks the hub about it first.
        expect(listSends('session-1')[1]?.attemptedAt).toBeTypeOf('number')
        // A send typed after the retry waits behind it.
        rememberSend(input('local-c'))
        expect([...sendOrderRank('session-1')]).toEqual([['local-b', 0], ['local-a', 1], ['local-c', 2]])
        // Another session's send is not moved, nor one that is not here.
        rememberSend(input('local-d', 'session-2'))
        putSendBehindTheLine('session-2', 'local-a')
        putSendBehindTheLine('session-1', 'local-none')
        expect(listSends('session-1').map((send) => send.input.localId)).toEqual(['local-b', 'local-a', 'local-c'])
    })

    it('names the sends that failed and have not been said again since', () => {
        rememberSend(input('local-a'))
        rememberSend(input('local-b'))
        expect([...failedSends('session-1')]).toEqual([])
        markSendFailed('session-1', 'local-a', 'HTTP 502 Bad Gateway')
        expect([...failedSends('session-1')]).toEqual(['local-a'])
        // Said again, as a retry is: on its way once more.
        rememberSend(input('local-a'))
        expect([...failedSends('session-1')]).toEqual([])
        forgetSend('session-1', 'local-b')
        expect([...failedSends('session-1')]).toEqual([])
    })

    it('is per session, and follows the outbox through a reload and a reset', () => {
        rememberSend(input('local-a', 'session-1'))
        rememberSend(input('local-b', 'session-2'))
        expect([...sendOrderRank('session-1')]).toEqual([['local-a', 0]])
        expect([...sendOrderRank('session-2')]).toEqual([['local-b', 0]])
        reloadSendOutboxForTests()
        expect(sendOrderRank('session-1').get('local-a')).toBe(0)
        resetSendOutbox()
        expect(sendOrderRank('session-1').size).toBe(0)
    })

    afterEach(() => {
        vi.useRealTimers()
        vi.restoreAllMocks()
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    })

    it('debounces localStorage writes by 500ms and flushes immediately on pagehide / visibilitychange:hidden', () => {
        vi.useFakeTimers()
        const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
        setItemSpy.mockClear()

        rememberSend(input('local-1'))
        rememberSend(input('local-2'))
        expect(setItemSpy).not.toHaveBeenCalled()

        vi.advanceTimersByTime(OUTBOX_PERSIST_DEBOUNCE_MS)
        expect(setItemSpy).toHaveBeenCalledTimes(1)
        const saved = JSON.parse(localStorage.getItem('berry:send-outbox:v1') ?? '[]')
        expect(saved).toHaveLength(2)

        rememberSend(input('local-3'))
        expect(setItemSpy).toHaveBeenCalledTimes(1)
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
        document.dispatchEvent(new Event('visibilitychange'))
        expect(setItemSpy).toHaveBeenCalledTimes(2)

        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
        rememberSend(input('local-4'))
        expect(setItemSpy).toHaveBeenCalledTimes(2)
        window.dispatchEvent(new Event('pagehide'))
        expect(setItemSpy).toHaveBeenCalledTimes(3)
    })

    it('migrates legacy sessionStorage outbox entries once into localStorage', () => {
        resetSendOutbox()
        localStorage.removeItem('berry:send-outbox:v1')
        sessionStorage.setItem('berry:send-outbox:v1', JSON.stringify([
            { input: input('legacy-1', 'session-legacy'), failed: 'offline' }
        ]))
        reloadSendOutboxForTests()

        expect(listSends('session-legacy').map((entry) => entry.input.localId)).toEqual(['legacy-1'])
        expect(sessionStorage.getItem('berry:send-outbox:v1')).toBeNull()
        const stored = JSON.parse(localStorage.getItem('berry:send-outbox:v1') ?? '[]')
        expect(stored).toHaveLength(1)
        expect(stored[0].input.localId).toBe('legacy-1')
    })

    it('strips large inline image previewUrl payloads before persisting to localStorage and survives quota errors', () => {
        const hugePreview = `data:image/png;base64,${'A'.repeat(MAX_PERSISTED_PREVIEW_URL_CHARS + 1024)}`
        rememberSend({
            ...input('img-send'),
            attachments: [{
                id: 'img-1',
                filename: 'photo.png',
                mimeType: 'image/png',
                size: 500_000,
                path: '/tmp/photo.png',
                previewUrl: hugePreview,
            }]
        })
        flushSendOutbox()

        // In-memory entry retains original previewUrl, while localStorage strips the oversized previewUrl.
        expect(listSends('session-1')[0]?.input.attachments?.[0]?.previewUrl).toBe(hugePreview)
        const stored = JSON.parse(localStorage.getItem('berry:send-outbox:v1') ?? '[]')
        expect(stored[0].input.attachments[0].path).toBe('/tmp/photo.png')
        expect(stored[0].input.attachments[0].previewUrl).toBeUndefined()

        // QuotaExceededError must degrade safely without throwing.
        const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new DOMException('Quota exceeded', 'QuotaExceededError')
        })
        expect(() => {
            rememberSend(input('quota-send'))
            flushSendOutbox()
        }).not.toThrow()
        expect(listSends('session-1').some((s) => s.input.localId === 'quota-send')).toBe(true)
        setItemSpy.mockRestore()
    })

    it('syncs cross-tab outbox updates via storage events', () => {
        const listener = vi.fn()
        const unsubscribe = subscribeSendOutbox(listener)
        const remotePayload = JSON.stringify([
            { input: input('from-other-tab', 'session-x'), failed: 'network' }
        ])
        localStorage.setItem('berry:send-outbox:v1', remotePayload)
        window.dispatchEvent(new StorageEvent('storage', {
            key: 'berry:send-outbox:v1',
            newValue: remotePayload,
        }))

        expect(listSends('session-x').map((entry) => entry.input.localId)).toEqual(['from-other-tab'])
        expect(listener).toHaveBeenCalled()
        unsubscribe()
    })
})
