import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SendMessageInput } from '@/hooks/mutations/useSendMessage'
import {
    MAX_PERSISTED_PREVIEW_URL_CHARS,
    OUTBOX_PERSIST_DEBOUNCE_MS,
    SEND_OUTBOX_CAPACITY,
    bindSendOutboxScope,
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
// Registers what can give room when the store is full (see the test that asks for it).
import '@/core-bridge/clientStorage'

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

    it('writes a send, its attempted mark, and its failure at once — a crash loses none of them', () => {
        vi.useFakeTimers()
        const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
        setItemSpy.mockClear()

        // A send that left the composer is in storage the moment it does: no timer, no pagehide.
        rememberSend(input('local-1'))
        expect(setItemSpy).toHaveBeenCalledTimes(1)
        expect(JSON.parse(localStorage.getItem('berry:send-outbox:v1') ?? '[]')).toHaveLength(1)

        // The mark that its request left the page is written before the request goes out.
        markSendAttempted('session-1', 'local-1')
        expect(setItemSpy).toHaveBeenCalledTimes(2)
        expect(typeof JSON.parse(localStorage.getItem('berry:send-outbox:v1') ?? '[]')[0].attemptedAt).toBe('number')

        // A failure's mark is as durable: a page after a crash brings it back failed, not on its way.
        markSendFailed('session-1', 'local-1', 'HTTP 502 Bad Gateway')
        expect(setItemSpy).toHaveBeenCalledTimes(3)
        expect(JSON.parse(localStorage.getItem('berry:send-outbox:v1') ?? '[]')[0].failed).toBe('HTTP 502 Bad Gateway')

        // Nothing of it is left to a timer: a page that comes after a crash (no pagehide, no timer
        // fired — reloadSendOutboxForTests flushes only what is pending, and nothing is) finds it.
        reloadSendOutboxForTests()
        expect(listSends('session-1')[0]?.input.localId).toBe('local-1')
        expect(listSends('session-1')[0]?.failed).toBe('HTTP 502 Bad Gateway')
        expect(typeof listSends('session-1')[0]?.attemptedAt).toBe('number')

        // The rest still debounces: an entry going is flushed by the timer or the page's going away.
        forgetSend('session-1', 'local-1')
        expect(setItemSpy).toHaveBeenCalledTimes(3)
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
        document.dispatchEvent(new Event('visibilitychange'))
        expect(setItemSpy).toHaveBeenCalledTimes(4)
        expect(JSON.parse(localStorage.getItem('berry:send-outbox:v1') ?? '[]')).toHaveLength(0)

        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
        rememberSend(input('local-2'))
        expect(setItemSpy).toHaveBeenCalledTimes(5)
        rememberSend(input('local-3'))
        expect(setItemSpy).toHaveBeenCalledTimes(6)
        // A retry's place in the line is the debounced kind: flushed by the page's going away.
        putSendBehindTheLine('session-1', 'local-2')
        expect(setItemSpy).toHaveBeenCalledTimes(6)
        window.dispatchEvent(new Event('pagehide'))
        expect(setItemSpy).toHaveBeenCalledTimes(7)
        vi.advanceTimersByTime(OUTBOX_PERSIST_DEBOUNCE_MS)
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

    it('says when storage will not take a send, and keeps it for this page', () => {
        const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new DOMException('Quota exceeded', 'QuotaExceededError')
        })
        expect(rememberSend(input('quota-1'))).toBe(false)
        // Still carried, for as long as this page lives: its row, its retry, its recovery.
        expect(listSends('session-1').map((send) => send.input.localId)).toContain('quota-1')
        expect(markSendAttempted('session-1', 'quota-1')).toBe(false)
        expect(typeof listSends('session-1')[0]?.attemptedAt).toBe('number')
        expect(markSendFailed('session-1', 'quota-1', 'offline')).toBe(false)
        setItemSpy.mockRestore()
        // Storage that takes it again says so.
        expect(rememberSend(input('quota-2'))).toBe(true)
    })

    it('asks what can give room before it says storage will not take a send', () => {
        // What an earlier client core left in the store and nothing reads any more (core-bridge/clientStorage,
        // which registers itself as the one to ask).
        const dead = 'berry_client_v1:aaa.session.big'
        localStorage.setItem(dead, '[a whole session]')
        const setItem = Storage.prototype.setItem
        const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
            // Full for as long as the dead row lies there.
            if (localStorage.getItem(dead) !== null) throw new DOMException('Quota exceeded', 'QuotaExceededError')
            setItem.call(this, key, value)
        })
        try {
            expect(rememberSend(input('after-room'))).toBe(true)
            expect(localStorage.getItem(dead)).toBeNull()
            const stored = JSON.parse(localStorage.getItem('berry:send-outbox:v1') ?? '[]') as { input: { localId: string } }[]
            expect(stored.map((entry) => entry.input.localId)).toEqual(['after-room'])
        } finally {
            setItemSpy.mockRestore()
        }
    })

    it('keeps each account\'s sends in its own store, and gives another account\'s page none of them', () => {
        bindSendOutboxScope({ getOperationScope: () => 'acct-a' })
        rememberSend(input('a-1'))
        reloadSendOutboxForTests()
        expect(listSends('session-1').map((send) => send.input.localId)).toEqual(['a-1'])

        bindSendOutboxScope({ getOperationScope: () => 'acct-b' })
        expect(listSends('session-1')).toEqual([])
        reloadSendOutboxForTests()
        expect(listSends('session-1')).toEqual([])

        // Neither account's page finds the other's sends in the unscoped store, either.
        bindSendOutboxScope(null)
        expect(listSends('session-1')).toEqual([])

        bindSendOutboxScope({ getOperationScope: () => 'acct-a' })
        expect(listSends('session-1').map((send) => send.input.localId)).toEqual(['a-1'])
    })

    it('leaves the unowned record of an earlier version where it is: kept, and no account\'s to send', () => {
        // The record's owner cannot be proven — the version that wrote it named no account — so
        // no page of a named account takes it over: not into its outbox, whose recovery would
        // post those sends as this account's (constitution C4 and rule 2: unproven means kept,
        // not auto-sent).
        localStorage.setItem('berry:send-outbox:v1', JSON.stringify([
            { input: input('old-1'), failed: null }
        ]))
        bindSendOutboxScope({ getOperationScope: () => 'acct-a' })
        expect(listSends('session-1')).toEqual([])
        bindSendOutboxScope({ getOperationScope: () => 'acct-b' })
        expect(listSends('session-1')).toEqual([])
        // The record is neither consumed nor rewritten: kept as it was, for whoever can prove it
        // theirs, and never sent by a page of this outbox.
        expect(localStorage.getItem('berry:send-outbox:v1')).toBe(JSON.stringify([
            { input: input('old-1'), failed: null }
        ]))
    })

    it('isolates a page whose account cannot be named, from the named accounts and the unowned record alike', () => {
        localStorage.setItem('berry:send-outbox:v1', JSON.stringify([
            { input: input('old-1'), failed: null }
        ]))
        bindSendOutboxScope({ getOperationScope: () => null })
        // A null scope is not every account: it reads no more of the unowned record than a named
        // account's page does.
        expect(listSends('session-1')).toEqual([])
        rememberSend(input('unnamed-1'))
        reloadSendOutboxForTests()
        expect(listSends('session-1').map((send) => send.input.localId)).toEqual(['unnamed-1'])

        bindSendOutboxScope({ getOperationScope: () => 'acct-a' })
        expect(listSends('session-1')).toEqual([])
        expect(localStorage.getItem('berry:send-outbox:v1')).toBe(JSON.stringify([
            { input: input('old-1'), failed: null }
        ]))

        bindSendOutboxScope({ getOperationScope: () => null })
        expect(listSends('session-1').map((send) => send.input.localId)).toEqual(['unnamed-1'])
    })

    it('moves a legacy sessionStorage record to the unowned store, never into a named account\'s outbox', () => {
        sessionStorage.setItem('berry:send-outbox:v1', JSON.stringify([
            { input: input('legacy-1', 'session-legacy'), failed: null }
        ]))
        bindSendOutboxScope({ getOperationScope: () => 'acct-a' })
        // Not this account's to recover or replay.
        expect(listSends('session-legacy')).toEqual([])
        expect(sessionStorage.getItem('berry:send-outbox:v1')).toBeNull()
        // Kept, in the unowned store, where no page of a named account reads or sends it.
        expect(JSON.parse(localStorage.getItem('berry:send-outbox:v1') ?? '[]')).toHaveLength(1)
        expect(JSON.parse(localStorage.getItem('berry:send-outbox:v1') ?? '[]')[0].input.localId).toBe('legacy-1')
    })

    it('takes the storage events of its own account\'s key, and no other account\'s', () => {
        bindSendOutboxScope({ getOperationScope: () => 'acct-a' })
        const listener = vi.fn()
        const unsubscribe = subscribeSendOutbox(listener)

        const otherKey = `berry:send-outbox:v1#${encodeURIComponent('acct-b')}`
        window.dispatchEvent(new StorageEvent('storage', { key: otherKey, newValue: '[]' }))
        expect(listener).not.toHaveBeenCalled()

        const ownKey = `berry:send-outbox:v1#${encodeURIComponent('acct-a')}`
        const ownPayload = JSON.stringify([
            { input: input('from-own-tab', 'session-x'), failed: null }
        ])
        localStorage.setItem(ownKey, ownPayload)
        window.dispatchEvent(new StorageEvent('storage', { key: ownKey, newValue: ownPayload }))
        expect(listSends('session-x').map((send) => send.input.localId)).toEqual(['from-own-tab'])
        expect(listener).toHaveBeenCalled()
        unsubscribe()
    })

    it('writes what a page still holds under the account it belongs to when the account changes', () => {
        bindSendOutboxScope({ getOperationScope: () => 'acct-a' })
        rememberSend(input('a-1'))
        rememberSend(input('a-2'))
        // A retry's move in the line is the debounced kind: still pending when the account changes.
        putSendBehindTheLine('session-1', 'a-1')

        bindSendOutboxScope({ getOperationScope: () => 'acct-b' })
        expect(listSends('session-1')).toEqual([])
        // The pending write landed under the account it belonged to, not the new one's.
        const storedA = JSON.parse(localStorage.getItem(`berry:send-outbox:v1#${encodeURIComponent('acct-a')}`) ?? '[]')
        expect(storedA.map((entry: { input: { localId: string } }) => entry.input.localId)).toEqual(['a-2', 'a-1'])

        bindSendOutboxScope({ getOperationScope: () => 'acct-a' })
        expect(listSends('session-1').map((send) => send.input.localId)).toEqual(['a-2', 'a-1'])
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
