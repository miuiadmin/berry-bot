import { afterEach, expect, it } from 'vitest'
import { readLastOpenedSessionId, rememberLastOpenedSessionId } from './lastOpenedSession'

afterEach(() => {
    localStorage.clear()
})

it('remembers the last opened session id and survives an empty store', () => {
    expect(readLastOpenedSessionId()).toBeNull()
    rememberLastOpenedSessionId('sess-1')
    expect(readLastOpenedSessionId()).toBe('sess-1')
    rememberLastOpenedSessionId('sess-2')
    expect(readLastOpenedSessionId()).toBe('sess-2')
    rememberLastOpenedSessionId('   ')
    expect(readLastOpenedSessionId()).toBe('sess-2')
})