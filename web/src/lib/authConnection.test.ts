import { afterEach, describe, expect, it } from 'vitest'
import {
    authConnectionMessage,
    clearCoreAuthStorage,
    coreAuthKindKey,
    coreAuthTokenKey,
    isCoreAuthUnsupportedError,
    readCoreStoredAccessToken
} from './authConnection'
import { CORE_STORAGE_KEYS } from '@/core-bridge/config'

afterEach(() => localStorage.clear())

describe('authentication connection diagnostics', () => {
    it('identifies device offline even after an earlier server error', () => {
        expect(authConnectionMessage({ status: 503 }, false)).toBe('Your device is offline. Reconnect to the internet to reach the hub.')
    })
    it('identifies an HTTP server failure without blaming the device', () => {
        expect(authConnectionMessage({ status: 503 }, true)).toContain('hub or its gateway is temporarily unavailable (HTTP 503)')
    })
    it('does not assign a side to a browser fetch failure', () => {
        expect(authConnectionMessage({}, true)).toBe('Cannot reach the hub. Check your connection or the hub\'s availability.')
    })
    it('makes a wrong endpoint diagnosable', () => {
        expect(authConnectionMessage({ status: 404 }, true)).toContain('HTTP 404. Check the hub URL')
    })
})

it('preserves the explicit Telegram configuration diagnostic', () => {
    expect(authConnectionMessage({ status: 503, diagnostic: 'Telegram authentication is disabled. Configure TELEGRAM_BOT_TOKEN.' }, true)).toBe('Telegram authentication is disabled. Configure TELEGRAM_BOT_TOKEN.')
})


describe('core-mode auth storage helpers', () => {
    const HUB = 'https://hub.test'
    const OTHER = 'https://other.test'

    it('restores the bearer token with the stored identity namespace (tok:ns form)', () => {
        localStorage.setItem(coreAuthTokenKey(HUB), 'tok-core')
        localStorage.setItem(coreAuthKindKey(HUB), 'static')
        localStorage.setItem(CORE_STORAGE_KEYS.userKey, JSON.stringify({ hubOrigin: HUB, namespace: 'work' }))
        expect(readCoreStoredAccessToken(HUB)).toBe('tok-core:work')
        expect(readCoreStoredAccessToken(OTHER)).toBeNull()
    })

    it('keeps the default namespace bare and ignores an identity from another hub', () => {
        localStorage.setItem(coreAuthTokenKey(HUB), 'tok-core')
        localStorage.setItem(CORE_STORAGE_KEYS.userKey, JSON.stringify({ hubOrigin: OTHER, namespace: 'work' }))
        expect(readCoreStoredAccessToken(HUB)).toBe('tok-core')
        localStorage.setItem(CORE_STORAGE_KEYS.userKey, JSON.stringify({ hubOrigin: HUB, namespace: 'default' }))
        expect(readCoreStoredAccessToken(HUB)).toBe('tok-core')
    })

    it('clears every core auth key without touching legacy tokens', () => {
        localStorage.setItem(coreAuthTokenKey(HUB), 'tok-a')
        localStorage.setItem(coreAuthKindKey(HUB), 'static')
        localStorage.setItem(coreAuthTokenKey(OTHER), 'tok-b')
        localStorage.setItem(coreAuthKindKey(OTHER), 'user')
        localStorage.setItem(CORE_STORAGE_KEYS.userKey, '{"hubOrigin":"https://hub.test"}')
        localStorage.setItem(`berry_access_token::${HUB}`, 'legacy-token')
        localStorage.setItem('unrelated', 'keep')

        clearCoreAuthStorage(HUB)
        expect(localStorage.getItem(coreAuthTokenKey(HUB))).toBeNull()
        expect(localStorage.getItem(coreAuthKindKey(HUB))).toBeNull()
        expect(localStorage.getItem(coreAuthTokenKey(OTHER))).toBeNull()
        expect(localStorage.getItem(coreAuthKindKey(OTHER))).toBeNull()
        expect(localStorage.getItem(CORE_STORAGE_KEYS.userKey)).toBeNull()
        expect(localStorage.getItem(`berry_access_token::${HUB}`)).toBe('legacy-token')
        expect(localStorage.getItem('unrelated')).toBe('keep')
    })

    it('recognises the Rust-hub unsupported-auth code only', () => {
        expect(isCoreAuthUnsupportedError({ code: 'core_auth_unsupported' })).toBe(true)
        expect(isCoreAuthUnsupportedError({ code: 'invalid_credentials' })).toBe(false)
        expect(isCoreAuthUnsupportedError(null)).toBe(false)
    })
})
