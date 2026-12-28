import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { readSessionListView, updateSessionListView, useSessionListView } from './useSessionListView'

afterEach(() => {
    localStorage.clear()
})

describe('useSessionListView', () => {
    it('defaults to fixed creation order, all sessions and no active-first tier', () => {
        expect(readSessionListView()).toEqual({ sort: 'created', status: 'all', activeFirst: false, unreadOnly: false, compactRows: false, showPresenceBadge: true, eagerLoading: false, baselineMode: false })
    })

    it('falls back to defaults for unknown stored values', () => {
        localStorage.setItem('berry-session-list-sort', 'activity')
        localStorage.setItem('berry-session-list-status', 'bogus')
        expect(readSessionListView()).toEqual({ sort: 'created', status: 'all', activeFirst: false, unreadOnly: false, compactRows: false, showPresenceBadge: true, eagerLoading: false, baselineMode: false })
    })

    it('carries the legacy active-only setting over as the Active status', () => {
        localStorage.setItem('berry-show-active-sessions-only', 'true')
        expect(readSessionListView().status).toBe('active')
    })

    it('persists choices, storing defaults as absent keys', () => {
        const { result } = renderHook(() => useSessionListView())
        act(() => result.current.setView({ sort: 'last-message', status: 'archived', activeFirst: true, unreadOnly: true, compactRows: false, showPresenceBadge: true, eagerLoading: false, baselineMode: false }))
        expect(result.current.view).toEqual({ sort: 'last-message', status: 'archived', activeFirst: true, unreadOnly: true, compactRows: false, showPresenceBadge: true, eagerLoading: false, baselineMode: false })
        expect(readSessionListView()).toEqual({ sort: 'last-message', status: 'archived', activeFirst: true, unreadOnly: true, compactRows: false, showPresenceBadge: true, eagerLoading: false, baselineMode: false })
        expect(localStorage.getItem('berry-session-list-sort')).toBe('last-message')
        expect(localStorage.getItem('berry-session-list-active-first')).toBe('true')

        act(() => result.current.setView({ sort: 'created', status: 'all', activeFirst: false, unreadOnly: false, compactRows: false, showPresenceBadge: true, eagerLoading: false, baselineMode: false }))
        expect(localStorage.length).toBe(0)
    })

    it('persists the unread-only filter, off by default', () => {
        expect(readSessionListView().unreadOnly).toBe(false)
        const { result } = renderHook(() => useSessionListView())
        act(() => result.current.setView({ unreadOnly: true }))
        expect(localStorage.getItem('berry-session-list-unread-only')).toBe('true')
        expect(readSessionListView().unreadOnly).toBe(true)
        act(() => result.current.setView({ unreadOnly: false }))
        expect(localStorage.length).toBe(0)
    })


    it('persists compact rows and presence badge, storing defaults as absent keys', () => {
        updateSessionListView({ compactRows: true, showPresenceBadge: false, eagerLoading: false, baselineMode: false })
        expect(readSessionListView()).toEqual({
            sort: 'created', status: 'all', activeFirst: false, unreadOnly: false,
            compactRows: true, showPresenceBadge: false, eagerLoading: false, baselineMode: false
        })
        expect(localStorage.getItem('berry-session-list-compact-rows')).toBe('true')
        expect(localStorage.getItem('berry-session-list-show-presence-badge')).toBe('false')

        updateSessionListView({ compactRows: false, showPresenceBadge: true, eagerLoading: false, baselineMode: false })
        expect(localStorage.getItem('berry-session-list-compact-rows')).toBeNull()
        expect(localStorage.getItem('berry-session-list-show-presence-badge')).toBeNull()
    })

    it('treats any non-true boolean pref value as false, matching the other boolean prefs', () => {
        localStorage.setItem('berry-session-list-compact-rows', 'yes')
        localStorage.setItem('berry-session-list-show-presence-badge', 'no')
        expect(readSessionListView().compactRows).toBe(false)
        expect(readSessionListView().showPresenceBadge).toBe(false)
    })

})

// Eager loading toggle: default off, persisted on change, reset removes key.
describe('useSessionListView eagerLoading', () => {
    it('defaults to false', () => {
        expect(readSessionListView().eagerLoading).toBe(false)
    })
    it('round-trips through updateSessionListView', () => {
        updateSessionListView({ eagerLoading: true, baselineMode: false })
        expect(readSessionListView().eagerLoading).toBe(true)
        expect(localStorage.getItem('berry-session-list-eager-loading')).toBe('true')
        updateSessionListView({ eagerLoading: false, baselineMode: false })
        expect(readSessionListView().eagerLoading).toBe(false)
        expect(localStorage.getItem('berry-session-list-eager-loading')).toBe(null)
    })
})


describe('useSessionListView baselineMode', () => {
    it('defaults to false', () => {
        expect(readSessionListView().baselineMode).toBe(false)
    })
    it('round-trips through updateSessionListView', () => {
        updateSessionListView({ baselineMode: true })
        expect(readSessionListView().baselineMode).toBe(true)
        expect(localStorage.getItem('berry-session-list-baseline-mode')).toBe('true')
        updateSessionListView({ baselineMode: false })
        expect(readSessionListView().baselineMode).toBe(false)
        expect(localStorage.getItem('berry-session-list-baseline-mode')).toBe(null)
    })
})
