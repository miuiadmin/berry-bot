import { afterEach, describe, expect, it } from 'vitest'
import { reclaimDeadClientStorage } from './clientStorage'

const keys = () => Array.from({ length: localStorage.length }, (_, at) => localStorage.key(at)).sort()

describe('reclaimDeadClientStorage', () => {
    afterEach(() => {
        localStorage.clear()
    })

    it('drops every session row of the client core, under any prefix, and nothing else', () => {
        const kept = [
            'berry_client_v1:aaa.outbox', 'berry_client_v1:aaa.state', 'berry_client_v1:bbb.outbox',
            'berry:send-outbox:v1', 'berry:send-outbox:v1#acct', 'berry:composer-drafts',
            'berry:message-window:v3:s1', 'berry_core_user', 'berry_client_v1:ccc',
        ]
        for (const key of kept) localStorage.setItem(key, 'x')
        localStorage.setItem('berry_client_v1:aaa.session.s1', '{}')
        localStorage.setItem('berry_client_v1:bbb.session.s2', '{}')

        expect(reclaimDeadClientStorage()).toBe(true)
        expect(keys()).toEqual([...kept].sort())
        // Nothing left to drop says so.
        expect(reclaimDeadClientStorage()).toBe(false)
        expect(keys()).toEqual([...kept].sort())
    })

    it('is what gives room when a store is full', async () => {
        const { relieveStoragePressure } = await import('@/lib/storagePressure')
        const { rememberSend, resetSendOutbox } = await import('@/lib/sendOutbox')
        resetSendOutbox()
        localStorage.setItem('berry_client_v1:aaa.session.big', '[dead session state]')
        expect(relieveStoragePressure()).toBe(true)
        expect(localStorage.getItem('berry_client_v1:aaa.session.big')).toBeNull()
        resetSendOutbox()
    })
})
