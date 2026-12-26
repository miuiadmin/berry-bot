import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useAuthSource } from './useAuthSource'
import { CORE_STORAGE_KEYS } from '@/core-bridge/config'

const ORIGIN = window.location.origin
const OLD_KEY = `berry_access_token::${ORIGIN}`
const PASSKEY_KEY = `berry_passkey_session::${ORIGIN}`
const CORE_TOKEN_KEY = `${CORE_STORAGE_KEYS.tokenPrefix}${ORIGIN}`
const CORE_KIND_KEY = `${CORE_STORAGE_KEYS.authKindPrefix}${ORIGIN}`
const CORE_USER_KEY = CORE_STORAGE_KEYS.userKey

function setCoreIdentity(token: string, namespace: string): void {
    localStorage.setItem(CORE_TOKEN_KEY, token)
    localStorage.setItem(CORE_KIND_KEY, 'static')
    localStorage.setItem(CORE_USER_KEY, JSON.stringify({
        kind: 'static', id: 0, idStr: 'admin', username: 'admin', namespace, scopes: 'admin', expiresAt: null, hubOrigin: ORIGIN
    }))
}

describe('useAuthSource core-mode storage', () => {
    beforeEach(() => {
        localStorage.clear()
        sessionStorage.clear()
        window.history.replaceState(null, '', '/')
    })
    afterEach(() => {
        localStorage.clear()
        sessionStorage.clear()
        window.history.replaceState(null, '', '/')
    })

    it('restores a core-mode token on reload even when the legacy key is gone (namespace preserved)', () => {
        window.history.replaceState(null, '', '/?core=rust')
        setCoreIdentity('tok-core', 'work')
        const { result } = renderHook(() => useAuthSource(ORIGIN))
        expect(result.current.authSource).toEqual({ type: 'accessToken', token: 'tok-core:work' })
        // Mirrors the restored credential into the legacy key so both stores agree.
        expect(localStorage.getItem(OLD_KEY)).toBe('tok-core:work')
    })

    it('prefers the legacy key when both exist (it keeps the raw :namespace input form)', () => {
        window.history.replaceState(null, '', '/?core=rust')
        localStorage.setItem(OLD_KEY, 'tok-pasted:work')
        setCoreIdentity('tok-core', 'other')
        const { result } = renderHook(() => useAuthSource(ORIGIN))
        expect(result.current.authSource).toEqual({ type: 'accessToken', token: 'tok-pasted:work' })
        expect(localStorage.getItem(CORE_TOKEN_KEY)).toBe('tok-core')
    })

    it('a URL token supersedes any previous core identity and clears the stale core copies', () => {
        window.history.replaceState(null, '', '/?core=rust&token=fixture-url-token')
        setCoreIdentity('tok-old', 'work')
        const { result } = renderHook(() => useAuthSource(ORIGIN))
        expect(result.current.authSource).toEqual({ type: 'accessToken', token: 'fixture-url-token' })
        expect(localStorage.getItem(OLD_KEY)).toBe('fixture-url-token')
        expect(localStorage.getItem(CORE_TOKEN_KEY)).toBeNull()
        expect(localStorage.getItem(CORE_KIND_KEY)).toBeNull()
        expect(localStorage.getItem(CORE_USER_KEY)).toBeNull()
    })

    it('setAccessToken / setPasskeySession / clearAuth keep both stores in step', () => {
        window.history.replaceState(null, '', '/?core=rust')
        setCoreIdentity('tok-old', 'work')
        const { result } = renderHook(() => useAuthSource(ORIGIN))

        act(() => result.current.setAccessToken('tok-new:team'))
        expect(result.current.authSource).toEqual({ type: 'accessToken', token: 'tok-new:team' })
        expect(localStorage.getItem(OLD_KEY)).toBe('tok-new:team')
        expect(localStorage.getItem(CORE_TOKEN_KEY)).toBeNull()
        expect(localStorage.getItem(CORE_KIND_KEY)).toBeNull()
        expect(localStorage.getItem(CORE_USER_KEY)).toBeNull()

        setCoreIdentity('tok-refreshed', 'team')
        act(() => result.current.setPasskeySession('pk-session'))
        expect(result.current.authSource).toEqual({ type: 'passkey', session: 'pk-session' })
        expect(localStorage.getItem(OLD_KEY)).toBeNull()
        expect(localStorage.getItem(PASSKEY_KEY)).toBe('pk-session')
        expect(localStorage.getItem(CORE_TOKEN_KEY)).toBeNull()
        expect(localStorage.getItem(CORE_USER_KEY)).toBeNull()

        setCoreIdentity('tok-before-signout', 'default')
        act(() => result.current.clearAuth())
        expect(result.current.authSource).toBeNull()
        expect(localStorage.getItem(OLD_KEY)).toBeNull()
        expect(localStorage.getItem(PASSKEY_KEY)).toBeNull()
        expect(localStorage.getItem(CORE_TOKEN_KEY)).toBeNull()
        expect(localStorage.getItem(CORE_KIND_KEY)).toBeNull()
        expect(localStorage.getItem(CORE_USER_KEY)).toBeNull()
    })

    it('does not read core keys in old mode (old-mode behaviour untouched)', () => {
        setCoreIdentity('tok-core', 'work')
        const { result } = renderHook(() => useAuthSource(ORIGIN))
        expect(result.current.authSource).toBeNull()
        expect(localStorage.getItem(OLD_KEY)).toBeNull()
    })
})