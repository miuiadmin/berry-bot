import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    OFFLINE_CACHE_DB_NAME,
    OFFLINE_CACHE_DB_VERSION,
    OFFLINE_META_STORE,
    OFFLINE_WINDOWS_SCOPE_LRU_INDEX,
    OFFLINE_WINDOWS_STORE,
    buildOfflineCacheScope,
    clearOfflineAuthHint,
    clearOfflineScope,
    decodeJwtClaims,
    deleteOfflineMeta,
    deleteOfflineWindow,
    inferAuthSourceNamespace,
    isIndexedDbAvailable,
    listOfflineWindows,
    readOfflineAuthHint,
    readOfflineMeta,
    readOfflineWindow,
    resetOfflineCacheForTests,
    setOfflineCacheLimitsForTests,
    writeOfflineAuthHint,
    writeOfflineMeta,
    writeOfflineWindow,
    type OfflineAuthHint
} from './offlineCache'
import { installFakeIndexedDb } from './offlineCache.testHelper'

function makeJwt(payload: Record<string, unknown>): string {
    const h = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    const p = btoa(JSON.stringify(payload)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    return `${h}.${p}.sig`
}

describe('offlineCache (R3-10)', () => {
    let fakeIdb: ReturnType<typeof installFakeIndexedDb>

    beforeEach(() => {
        resetOfflineCacheForTests()
        fakeIdb = installFakeIndexedDb()
    })

    afterEach(() => {
        resetOfflineCacheForTests()
        fakeIdb.restore()
    })

    it('creates berry-offline-cache v1 with meta and windows stores and by_scope_lru index', async () => {
        const scope = buildOfflineCacheScope('https://hub-a.test', 'default')
        await writeOfflineMeta(scope, 'sessions', [{ id: 's1' }])

        const db = fakeIdb.databases.get(OFFLINE_CACHE_DB_NAME)
        expect(db).toBeDefined()
        expect(db!.version).toBe(OFFLINE_CACHE_DB_VERSION)
        expect(db!.stores.get(OFFLINE_META_STORE)?.keyPath).toBe('key')
        const winStore = db!.stores.get(OFFLINE_WINDOWS_STORE)
        expect(winStore?.keyPath).toBe('pk')
        expect(winStore?.indexes.get(OFFLINE_WINDOWS_SCOPE_LRU_INDEX)?.keyPath).toEqual(['scope', 'lruAt'])
    })

    it('strictly isolates meta and windows by logicalHubOrigin::accountNs scope', async () => {
        const scopeA = buildOfflineCacheScope('https://hub-a.test/', 'alice')
        const scopeB = buildOfflineCacheScope('https://hub-a.test', 'bob')
        const scopeC = buildOfflineCacheScope('https://hub-b.test', 'alice')

        expect(scopeA).toBe('https://hub-a.test::alice')
        expect(scopeB).toBe('https://hub-a.test::bob')
        expect(scopeC).toBe('https://hub-b.test::alice')

        await writeOfflineMeta(scopeA, 'sessions', [{ id: 'a-1' }])
        await writeOfflineMeta(scopeB, 'sessions', [{ id: 'b-1' }])
        await writeOfflineMeta(scopeA, 'machines', [{ id: 'm-a' }])
        await writeOfflineWindow(scopeA, 'shared-sid', { messages: [{ id: 'from-a' }] })
        await writeOfflineWindow(scopeB, 'shared-sid', { messages: [{ id: 'from-b' }] })

        expect(await readOfflineMeta(scopeA, 'sessions')).toEqual([{ id: 'a-1' }])
        expect(await readOfflineMeta(scopeB, 'sessions')).toEqual([{ id: 'b-1' }])
        expect(await readOfflineMeta(scopeC, 'sessions')).toBeNull()
        expect(await readOfflineMeta(scopeA, 'machines')).toEqual([{ id: 'm-a' }])
        expect(await readOfflineMeta(scopeB, 'machines')).toBeNull()

        expect(await readOfflineWindow(scopeA, 'shared-sid')).toEqual({ messages: [{ id: 'from-a' }] })
        expect(await readOfflineWindow(scopeB, 'shared-sid')).toEqual({ messages: [{ id: 'from-b' }] })
        expect(await readOfflineWindow(scopeC, 'shared-sid')).toBeNull()

        await clearOfflineScope(scopeA)
        expect(await readOfflineMeta(scopeA, 'sessions')).toBeNull()
        expect(await readOfflineWindow(scopeA, 'shared-sid')).toBeNull()
        expect(await readOfflineMeta(scopeB, 'sessions')).toEqual([{ id: 'b-1' }])
        expect(await readOfflineWindow(scopeB, 'shared-sid')).toEqual({ messages: [{ id: 'from-b' }] })
    })

    it('stores only short-lived auth_hint fields and rejects expired hints', async () => {
        const scope = buildOfflineCacheScope('https://hub-a.test', 'default')
        const now = 1_700_000_000_000
        const jwt = makeJwt({ exp: Math.floor((now + 60_000) / 1000), ns: 'default' })
        // Attempt to smuggle a long-term credential field alongside the hint.
        const dirtyHint = {
            user: { id: 1, firstName: 'Ada' },
            jwt,
            expMs: now + 60_000,
            savedAt: now,
            accessToken: 'SHOULD_NEVER_BE_PERSISTED',
            initData: 'SHOULD_NEVER_BE_PERSISTED'
        } as unknown as OfflineAuthHint

        expect(await writeOfflineAuthHint(scope, dirtyHint)).toBe(true)

        const rawRecord = fakeIdb.databases
            .get(OFFLINE_CACHE_DB_NAME)!
            .stores.get(OFFLINE_META_STORE)!
            .data.get(`${scope}::auth_hint`)
        expect(rawRecord?.value).toEqual({
            user: { id: 1, firstName: 'Ada' },
            jwt,
            expMs: now + 60_000,
            savedAt: now
        })
        expect(Object.keys(rawRecord!.value as Record<string, unknown>).sort()).toEqual([
            'expMs',
            'jwt',
            'savedAt',
            'user'
        ])

        expect(await readOfflineAuthHint(scope, now + 10_000)).toEqual({
            user: { id: 1, firstName: 'Ada' },
            jwt,
            expMs: now + 60_000,
            savedAt: now
        })
        // Expired hint returns null
        expect(await readOfflineAuthHint(scope, now + 60_000)).toBeNull()
        expect(await readOfflineAuthHint(scope, now + 90_000)).toBeNull()

        await clearOfflineAuthHint(scope)
        expect(await readOfflineAuthHint(scope, now)).toBeNull()
    })

    it('evicts oldest windows past the 15-window per-scope LRU cap and refreshes LRU on read', async () => {
        const scope = buildOfflineCacheScope('https://hub-a.test', 'default')
        for (let i = 0; i < 15; i += 1) {
            expect(await writeOfflineWindow(scope, `s-${i}`, { idx: i })).toBe(true)
        }
        // Touch s-0 via read so s-1 becomes the least recently used.
        expect(await readOfflineWindow(scope, 's-0')).toEqual({ idx: 0 })

        expect(await writeOfflineWindow(scope, 's-15', { idx: 15 })).toBe(true)
        const remaining = await listOfflineWindows(scope)
        expect(remaining).toHaveLength(15)
        expect(await readOfflineWindow(scope, 's-1')).toBeNull()
        expect(await readOfflineWindow(scope, 's-0')).toEqual({ idx: 0 })
        expect(await readOfflineWindow(scope, 's-15')).toEqual({ idx: 15 })

        await deleteOfflineWindow(scope, 's-15')
        expect(await readOfflineWindow(scope, 's-15')).toBeNull()
    })

    it('rejects windows larger than per-window cap and enforces total byte budget via LRU', async () => {
        const scope = buildOfflineCacheScope('https://hub-a.test', 'default')
        setOfflineCacheLimitsForTests({
            maxWindowsPerScope: 15,
            maxWindowBytes: 1_000,
            maxTotalWindowBytes: 2_200
        })

        // Oversized single window (> 1,000 bytes) is rejected.
        expect(await writeOfflineWindow(scope, 'too-big', { text: 'a'.repeat(600) })).toBe(false)
        expect(await readOfflineWindow(scope, 'too-big')).toBeNull()

        // Three 800-byte windows exceed 2,200 total budget -> oldest is evicted.
        expect(await writeOfflineWindow(scope, 'w1', { v: 1 }, 800)).toBe(true)
        expect(await writeOfflineWindow(scope, 'w2', { v: 2 }, 800)).toBe(true)
        expect(await writeOfflineWindow(scope, 'w3', { v: 3 }, 800)).toBe(true)

        expect(await readOfflineWindow(scope, 'w1')).toBeNull()
        expect(await readOfflineWindow(scope, 'w2')).toEqual({ v: 2 })
        expect(await readOfflineWindow(scope, 'w3')).toEqual({ v: 3 })
    })

    it('decodes JWT claims and infers accessToken namespace safely', () => {
        const jwt = makeJwt({ exp: 1_800_000_000, ns: 'team-alpha' })
        expect(decodeJwtClaims(jwt)).toEqual({ expMs: 1_800_000_000_000, ns: 'team-alpha' })
        expect(decodeJwtClaims('not-a-jwt')).toEqual({ expMs: null, ns: 'default' })

        expect(inferAuthSourceNamespace({ type: 'accessToken', token: 'secret:work' })).toBe('work')
        expect(inferAuthSourceNamespace({ type: 'accessToken', token: 'secret-only' })).toBe('default')
        expect(inferAuthSourceNamespace({ type: 'telegram' })).toBeNull()
        expect(inferAuthSourceNamespace(null)).toBeNull()
    })

    it('degrades to safe no-ops without throwing when indexedDB is unavailable', async () => {
        fakeIdb.restore()
        Object.defineProperty(globalThis, 'indexedDB', {
            value: undefined,
            configurable: true,
            writable: true
        })
        resetOfflineCacheForTests()

        expect(isIndexedDbAvailable()).toBe(false)
        const scope = buildOfflineCacheScope('https://hub-a.test', 'default')
        expect(await writeOfflineMeta(scope, 'sessions', [{ id: 's1' }])).toBe(false)
        expect(await readOfflineMeta(scope, 'sessions')).toBeNull()
        expect(await writeOfflineWindow(scope, 's1', { messages: [] })).toBe(false)
        expect(await readOfflineWindow(scope, 's1')).toBeNull()
        expect(await listOfflineWindows(scope)).toEqual([])
        await expect(deleteOfflineMeta(scope, 'sessions')).resolves.toBeUndefined()
        await expect(deleteOfflineWindow(scope, 's1')).resolves.toBeUndefined()
        await expect(clearOfflineScope(scope)).resolves.toBeUndefined()
    })
})
