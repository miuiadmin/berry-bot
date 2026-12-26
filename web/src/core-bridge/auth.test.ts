import { describe, expect, it } from 'vitest'
import { CORE_STORAGE_KEYS, resolveCoreConfig } from './config'
import {
    CoreAuth,
    fnv1a32,
    namespaceFilterForToken,
    parseLegacyAccessToken,
    projectAuthUser,
    redactAuthError
} from './auth'
import { createFetchRecorder, createMemoryStorage, type FakeHttpHandler } from './__fixtures__/test-doubles'
import { CoreBridgeError } from './transport'

const HUB = 'https://hub.test'
const LEGACY_BASE = 'https://legacy.test'

function setup(handler: FakeHttpHandler, initialStorage: Record<string, string> = {}, tokenPrefix = 'tok-test') {
    const storage = createMemoryStorage(initialStorage)
    const recorder = createFetchRecorder(handler)
    const config = resolveCoreConfig({
        env: {},
        location: { origin: HUB, protocol: 'https:', search: '' },
        storage,
        sessionStorage: createMemoryStorage()
    })
    let clock = 1_700_000_000_000
    const auth = new CoreAuth({
        config,
        fetchImpl: recorder.fetchImpl,
        storage,
        legacyBaseUrl: LEGACY_BASE,
        now: () => {
            clock += 1
            return clock
        }
    })
    return { auth, storage, config, requests: recorder.requests, tokenPrefix }
}

const tokenKey = `${CORE_STORAGE_KEYS.tokenPrefix}${HUB}`
const kindKey = `${CORE_STORAGE_KEYS.authKindPrefix}${HUB}`
const userKey = CORE_STORAGE_KEYS.userKey
const legacyKey = `berry_access_token::${LEGACY_BASE}`

describe('parseLegacyAccessToken', () => {
    it('parses tok, tok:ns, tok:a:b (last colon wins) and rejects malformed inputs', () => {
        expect(parseLegacyAccessToken('tok')).toEqual({ raw: 'tok', baseToken: 'tok', namespace: 'default' })
        expect(parseLegacyAccessToken('tok:work')).toEqual({ raw: 'tok:work', baseToken: 'tok', namespace: 'work' })
        expect(parseLegacyAccessToken('tok:a:b')).toEqual({ raw: 'tok:a:b', baseToken: 'tok:a', namespace: 'b' })
        expect(parseLegacyAccessToken('  tok:work  ')).toEqual({ raw: 'tok:work', baseToken: 'tok', namespace: 'work' })
        for (const bad of ['', '   ', 'tok:', ':ns', 'tok : ns', 'tok: ns', 'tok :ns', ':', ' : ']) {
            expect(parseLegacyAccessToken(bad)).toBeNull()
        }
    })
})

describe('CoreAuth.authenticate — static admin token', () => {
    it('maps CLI_API_TOKEN:namespace to Bearer baseToken, probes /auth/me, stores core keys only', async () => {
        const { auth, storage, requests } = setup((req) => {
            if (req.path === '/api/v1/auth/me') return { body: { user: null, scopes: 'admin' } }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        }, { [legacyKey]: 'old-jwt-token' })

        const response = await auth.authenticate({ accessToken: 'tok:work' })

        expect(requests).toHaveLength(1)
        expect(requests[0]).toMatchObject({ method: 'GET', path: '/api/v1/auth/me' })
        expect(requests[0]!.headers.authorization).toBe('Bearer tok')
        expect(response).toEqual({
            token: 'tok',
            user: { id: 0, username: 'admin@work', firstName: 'Web User' }
        })
        expect(storage.getItem(tokenKey)).toBe('tok')
        expect(storage.getItem(kindKey)).toBe('static')
        const storedUser = JSON.parse(storage.getItem(userKey) ?? '{}')
        expect(storedUser).toMatchObject({ id: 0, idStr: 'admin', username: 'admin@work', namespace: 'work', scopes: 'admin' })
        expect(storage.getItem(userKey)).not.toContain('tok')
        // Old keys are never written (and the legacy key is untouched on success).
        expect(storage.getItem(legacyKey)).toBe('old-jwt-token')
        expect([...storage.map.keys()].filter((key) => key.startsWith('berry_access_token::'))).toEqual([legacyKey])
        expect(auth.storedToken()).toBe('tok')
        expect(auth.storedIdentity()).toMatchObject({ kind: 'static', namespace: 'work', scopes: 'admin', hubOrigin: HUB })
    })

    it('probes the base token first, then raw when the raw token contains a colon', async () => {
        const { auth, requests } = setup((req) => {
            if (req.path === '/api/v1/auth/me') {
                if (req.headers.authorization === 'Bearer tok') {
                    return { status: 401, body: { error: { code: 'invalid_credentials', message: 'bad' } } }
                }
                if (req.headers.authorization === 'Bearer tok:ns') {
                    return { body: { user: null, scopes: 'admin' } }
                }
            }
            return { status: 404, body: { error: { code: 'not_found', message: 'no' } } }
        })
        const response = await auth.authenticate({ accessToken: 'tok:ns' })
        expect(requests.map((r) => r.headers.authorization)).toEqual(['Bearer tok', 'Bearer tok:ns'])
        expect(response.token).toBe('tok:ns')
        expect(response.user.username).toBe('admin@ns')
    })

    it('all 401s fail with CoreBridgeError(401, invalid_credentials) and clear a matched legacy key', async () => {
        const { auth, storage } = setup((req) => {
            if (req.path === '/api/v1/auth/me') {
                return { status: 401, body: { error: { code: 'invalid_credentials', message: 'bad' } } }
            }
            return { status: 404, body: {} }
        }, { [legacyKey]: 'old-jwt-token' })

        await expect(auth.authenticate({ accessToken: 'old-jwt-token' })).rejects.toMatchObject({
            status: 401,
            code: 'invalid_credentials'
        })
        expect(storage.getItem(tokenKey)).toBeNull()
        expect(storage.getItem(legacyKey)).toBeNull()
    })

    it('rejects malformed token shapes with 401 without a request', async () => {
        const { auth, requests } = setup(() => ({ status: 500, body: {} }))
        await expect(auth.authenticate({ accessToken: '' })).rejects.toMatchObject({ status: 401, code: 'invalid_credentials' })
        await expect(auth.authenticate({ accessToken: 'tok:' })).rejects.toMatchObject({ status: 401, code: 'invalid_credentials' })
        expect(requests).toHaveLength(0)
    })
})

describe('CoreAuth.authenticate — user token', () => {
    it('recognises scopes:client, stores kind=user and a stable hashed legacy id', async () => {
        const { auth, storage, requests } = setup((req) => {
            if (req.path === '/api/v1/auth/me') {
                return { body: { user: { id: 'user-1', username: 'alice', namespace: 'work' }, scopes: 'client', namespace: 'work' } }
            }
            return { status: 404, body: {} }
        })
        const response = await auth.authenticate({ accessToken: 'u_abcdef' })
        expect(requests[0]!.headers.authorization).toBe('Bearer u_abcdef')
        expect(response).toEqual({
            token: 'u_abcdef',
            user: { id: fnv1a32('user-1'), username: 'alice', firstName: 'alice' }
        })
        expect(storage.getItem(kindKey)).toBe('user')
        const identity = auth.storedIdentity()
        expect(identity).toMatchObject({
            kind: 'user',
            id: fnv1a32('user-1'),
            idStr: 'user-1',
            username: 'alice',
            namespace: 'work',
            scopes: 'client'
        })
        expect(auth.storedToken()).toBe('u_abcdef')
    })
})

describe('CoreAuth.loginWithPassword / logout', () => {
    it('posts exact {username,password}, stores accessToken + expiry, never stores the password', async () => {
        const secret = 'Sup3r-Secret-Passw0rd!'
        const { auth, storage, requests } = setup((req) => {
            if (req.path === '/api/v1/auth/login') {
                return { body: { accessToken: 'user-token-123', expiresAt: 1_800_000_000_000, user: { id: 'u-9', username: 'bob', namespace: 'default' } } }
            }
            return { status: 404, body: {} }
        })
        const response = await auth.loginWithPassword('bob', secret)
        expect(requests).toHaveLength(1)
        expect(requests[0]).toMatchObject({ method: 'POST', path: '/api/v1/auth/login', body: { username: 'bob', password: secret } })
        expect(response).toEqual({
            token: 'user-token-123',
            user: { id: fnv1a32('u-9'), username: 'bob', firstName: 'bob' }
        })
        expect(storage.getItem(tokenKey)).toBe('user-token-123')
        expect(storage.getItem(kindKey)).toBe('user')
        expect(auth.storedIdentity()).toMatchObject({ kind: 'user', expiresAt: 1_800_000_000_000, idStr: 'u-9' })
        for (const value of storage.map.values()) expect(value).not.toContain(secret)
    })

    it('logout calls /auth/logout for user tokens, skips it for static tokens, always clears core keys', async () => {
        const user = setup((req) => {
            if (req.path === '/api/v1/auth/me') {
                return { body: { user: { id: 'u1', username: 'u', namespace: 'default' }, scopes: 'client', namespace: 'default' } }
            }
            if (req.path === '/api/v1/auth/logout') return { status: 204, text: '' }
            return { status: 404, body: {} }
        })
        await user.auth.authenticate({ accessToken: 'user-token' })
        user.requests.length = 0
        await user.auth.logout()
        expect(user.requests).toHaveLength(1)
        expect(user.requests[0]).toMatchObject({ method: 'POST', path: '/api/v1/auth/logout' })
        expect(user.requests[0]!.headers.authorization).toBe('Bearer user-token')
        expect(user.storage.getItem(tokenKey)).toBeNull()
        expect(user.storage.getItem(kindKey)).toBeNull()
        expect(user.storage.getItem(userKey)).toBeNull()

        const statik = setup((req) => {
            if (req.path === '/api/v1/auth/me') return { body: { user: null, scopes: 'admin' } }
            return { status: 404, body: {} }
        })
        await statik.auth.authenticate({ accessToken: 'admin-token' })
        statik.requests.length = 0
        await statik.auth.logout()
        expect(statik.requests).toHaveLength(0)
        expect(statik.auth.storedToken()).toBeNull()
    })

    it('me() probes with the stored token and requires one', async () => {
        const { auth, requests } = setup((req) => {
            if (req.path === '/api/v1/auth/me') return { body: { user: null, scopes: 'admin' } }
            return { status: 404, body: {} }
        })
        await expect(auth.me()).rejects.toMatchObject({ status: 401, code: 'invalid_credentials' })
        await auth.authenticate({ accessToken: 'tok:default' })
        requests.length = 0
        await expect(auth.me()).resolves.toEqual({ user: null, scopes: 'admin' })
        expect(requests[0]!.headers.authorization).toBe('Bearer tok')
    })
})

describe('CoreAuth — unsupported auth methods and legacy migration', () => {
    it('initData / passkeySession fail with 501 core_auth_unsupported and no network', async () => {
        const { auth, requests } = setup(() => ({ status: 500, body: {} }))
        await expect(auth.authenticate({ initData: 'tg-init' })).rejects.toMatchObject({ status: 501, code: 'core_auth_unsupported' })
        await expect(auth.authenticate({ passkeySession: 'pk' })).rejects.toMatchObject({ status: 501, code: 'core_auth_unsupported' })
        expect(requests).toHaveLength(0)
    })

    it('migrateFromLegacyKey detects an old token only when no core token is stored', async () => {
        const { auth, storage } = setup(() => ({ status: 404, body: {} }), { [legacyKey]: 'old-jwt' })
        expect(auth.legacyTokenFor(LEGACY_BASE)).toBe('old-jwt')
        expect(auth.migrateFromLegacyKey(LEGACY_BASE)).toBe(true)
        storage.setItem(tokenKey, 'new-token')
        expect(auth.migrateFromLegacyKey(LEGACY_BASE)).toBe(false)
        auth.clearLegacyKey(LEGACY_BASE)
        expect(auth.legacyTokenFor(LEGACY_BASE)).toBeNull()
    })
})

describe('auth helpers', () => {
    it('namespaceFilterForToken respects ?coreNamespace=all and token :ns suffix', () => {
        const baseConfig = resolveCoreConfig({
            env: {}, location: { origin: HUB, protocol: 'https:', search: '?core=rust' },
            storage: createMemoryStorage(), sessionStorage: createMemoryStorage()
        })
        expect(namespaceFilterForToken(baseConfig, 'tok')).toBe('default')
        expect(namespaceFilterForToken(baseConfig, 'tok:work')).toBe('work')
        const allConfig = resolveCoreConfig({
            env: {}, location: { origin: HUB, protocol: 'https:', search: '?core=rust&coreNamespace=all' },
            storage: createMemoryStorage(), sessionStorage: createMemoryStorage()
        })
        expect(namespaceFilterForToken(allConfig, 'tok:work')).toBeNull()
    })

    it('projectAuthUser / redactAuthError keep tokens out of messages', () => {
        expect(projectAuthUser(null, 'default')).toEqual({ id: 0, username: 'admin', firstName: 'Web User' })
        expect(projectAuthUser({ id: 'u1', username: 'u' })).toEqual({ id: fnv1a32('u1'), username: 'u', firstName: 'u' })
        expect(redactAuthError('failed with secret-token', 'secret-token')).toBe('failed with <redacted>')
        expect(new CoreBridgeError('x', { status: 401 }).message).toBe('x')
    })
})