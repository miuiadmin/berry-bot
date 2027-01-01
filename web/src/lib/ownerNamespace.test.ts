import { afterEach, describe, expect, it } from 'vitest'
import { CORE_STORAGE_KEYS } from '@/core-bridge/config'
import { getOwnerNamespace, isOwnerToken } from './ownerNamespace'

function jwtWithNs(ns: string): string {
    const payload = btoa(JSON.stringify({ ns })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    return `header.${payload}.signature`
}

describe('ownerNamespace', () => {
    afterEach(() => {
        localStorage.removeItem(CORE_STORAGE_KEYS.userKey)
    })

    it('reads the ns claim from a legacy JWT token', () => {
        expect(getOwnerNamespace(jwtWithNs('default'))).toBe('default')
        expect(getOwnerNamespace(jwtWithNs('team-a'))).toBe('team-a')
        expect(isOwnerToken(jwtWithNs('default'))).toBe(true)
        expect(isOwnerToken(jwtWithNs('team-a'))).toBe(false)
    })

    it('falls back to the persisted core identity for an opaque bearer token', () => {
        localStorage.setItem(CORE_STORAGE_KEYS.userKey, JSON.stringify({
            kind: 'static', namespace: 'default', scopes: 'admin', hubOrigin: 'https://hub.example'
        }))
        expect(getOwnerNamespace('a'.repeat(64))).toBe('default')
        expect(isOwnerToken('a'.repeat(64))).toBe(true)
    })

    it('keeps a namespaced user token non-owner', () => {
        localStorage.setItem(CORE_STORAGE_KEYS.userKey, JSON.stringify({
            kind: 'user', namespace: 'team-b', scopes: 'client', hubOrigin: 'https://hub.example'
        }))
        expect(getOwnerNamespace('b'.repeat(64))).toBe('team-b')
        expect(isOwnerToken('b'.repeat(64))).toBe(false)
    })

    it('fails closed without a token or an identity', () => {
        localStorage.removeItem(CORE_STORAGE_KEYS.userKey)
        expect(getOwnerNamespace('c'.repeat(64))).toBeNull()
        expect(isOwnerToken(null)).toBe(false)
        expect(isOwnerToken('')).toBe(false)
    })
})
