import { describe, expect, it } from 'vitest'
import { migrateLegacyStorageKeys, renamedStorageKey } from './legacyStorageMigration'

function storageWith(entries: Record<string, string>): Storage {
    const map = new Map(Object.entries(entries))
    return {
        get length() { return map.size },
        key: (index: number) => Array.from(map.keys())[index] ?? null,
        getItem: (key: string) => map.get(key) ?? null,
        setItem: (key: string, value: string) => { map.set(key, value) },
        removeItem: (key: string) => { map.delete(key) },
        clear: () => { map.clear() },
    } as Storage
}

describe('renamedStorageKey', () => {
    it('maps every legacy prefix onto the current one', () => {
        expect(renamedStorageKey('hapi-appearance')).toBe('berry-appearance')
        expect(renamedStorageKey('hapi.scratchlist.v1.x')).toBe('berry.scratchlist.v1.x')
        expect(renamedStorageKey('hapi_hub_url')).toBe('berry_hub_url')
        expect(renamedStorageKey('hapi:recentPaths')).toBe('berry:recentPaths')
    })

    it('leaves names that never carried the prefix alone', () => {
        expect(renamedStorageKey('berry-appearance')).toBeNull()
        expect(renamedStorageKey('unrelated')).toBeNull()
        expect(renamedStorageKey('myhapi-appearance')).toBeNull()
    })
})

describe('migrateLegacyStorageKeys', () => {
    it('carries values over under the new names and drops the old keys', () => {
        const storage = storageWith({
            'hapi-appearance': 'dark',
            'hapi_hub_url': 'https://hub.example',
            'hapi:newSession:agent': 'dsh',
            'unrelated': 'kept',
        })

        expect(migrateLegacyStorageKeys(storage)).toBe(3)
        expect(storage.getItem('berry-appearance')).toBe('dark')
        expect(storage.getItem('berry_hub_url')).toBe('https://hub.example')
        expect(storage.getItem('berry:newSession:agent')).toBe('dsh')
        expect(storage.getItem('unrelated')).toBe('kept')
        expect(storage.getItem('hapi-appearance')).toBeNull()
        expect(storage.getItem('hapi_hub_url')).toBeNull()
        expect(storage.getItem('hapi:newSession:agent')).toBeNull()
    })

    it('never overwrites a value already written under the new name', () => {
        const storage = storageWith({
            'hapi-appearance': 'legacy-dark',
            'berry-appearance': 'light',
        })

        expect(migrateLegacyStorageKeys(storage)).toBe(0)
        expect(storage.getItem('berry-appearance')).toBe('light')
        expect(storage.getItem('hapi-appearance')).toBeNull()
    })

    it('is a no-op once the old names are gone', () => {
        const storage = storageWith({ 'berry-appearance': 'dark' })
        expect(migrateLegacyStorageKeys(storage)).toBe(0)
        expect(storage.getItem('berry-appearance')).toBe('dark')
    })

    it('leaves the old key in place when the new one cannot be written', () => {
        const storage = storageWith({ 'hapi-appearance': 'dark' })
        storage.setItem = () => { throw new Error('quota exceeded') }

        expect(migrateLegacyStorageKeys(storage)).toBe(0)
        expect(storage.getItem('hapi-appearance')).toBe('dark')
    })
})