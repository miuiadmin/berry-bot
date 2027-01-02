import { describe, expect, it } from 'vitest'
import {
    CORE_STORAGE_KEYS,
    buildCoreUrls,
    isCoreModeEnabled,
    normalizeCoreHubOrigin,
    resolveCoreConfig,
    setStoredCoreHubUrl,
    setStoredCoreMode
} from './mode'
import type { CoreConfigInput } from './mode'
import { createMemoryStorage } from '@/core-bridge/__fixtures__/test-doubles'

const LOCATION = { origin: 'https://berry.example', protocol: 'https:', search: '' }

function input(overrides: Partial<CoreConfigInput> = {}): CoreConfigInput {
    return {
        env: {},
        location: LOCATION,
        storage: createMemoryStorage(),
        sessionStorage: createMemoryStorage(),
        ...overrides
    }
}

describe('resolveCoreConfig — mode flag', () => {
    it('defaults to old when nothing is configured', () => {
        const cfg = resolveCoreConfig(input())
        expect(cfg.mode).toBe('old')
        expect(cfg.enabled).toBe(false)
        expect(cfg.source).toBe('default')
        expect(cfg.hubOrigin).toBe('https://berry.example')
        expect(cfg.httpBase).toBe('https://berry.example')
        expect(cfg.wsBase).toBe('wss://berry.example')
        expect(cfg.clientWsUrl).toBe('wss://berry.example/ws/v1/client')
        expect(cfg.terminalWsUrl).toBe('wss://berry.example/ws/v1/terminal')
        expect(cfg.namespaceHint).toBe('default')
        expect(cfg.namespaceFilter).toBe('default')
        expect(cfg.transportPreference).toBe('ws')
        expect(cfg.diagnostics).toBe(false)
    })

    it('?core=rust overrides env/storage and writes sessionStorage for this tab', () => {
        const storage = createMemoryStorage({ berry_core_mode: 'old' })
        const sessionStorage = createMemoryStorage()
        const cfg = resolveCoreConfig(input({
            env: { VITE_BERRY_CORE_MODE: 'old' },
            location: { ...LOCATION, search: '?core=rust' },
            storage,
            sessionStorage
        }))
        expect(cfg.mode).toBe('rust')
        expect(cfg.enabled).toBe(true)
        expect(cfg.source).toBe('query')
        expect(sessionStorage.getItem(CORE_STORAGE_KEYS.sessionModeKey)).toBe('rust')
        // localStorage's user preference is not overwritten by a query override
        expect(storage.getItem('berry_core_mode')).toBe('old')
    })

    it('?core=on / ?core=off are synonyms', () => {
        expect(resolveCoreConfig(input({ location: { ...LOCATION, search: '?core=on' } })).mode).toBe('rust')
        expect(resolveCoreConfig(input({
            env: { VITE_BERRY_CORE_MODE: 'rust' },
            location: { ...LOCATION, search: '?core=off' }
        })).mode).toBe('old')
    })

    it('?core=old overrides env=rust', () => {
        const cfg = resolveCoreConfig(input({
            env: { VITE_BERRY_CORE_MODE: 'rust' },
            location: { ...LOCATION, search: '?core=old' }
        }))
        expect(cfg.mode).toBe('old')
        expect(cfg.enabled).toBe(false)
    })

    it('sessionStorage (from an earlier query in the same tab) beats env', () => {
        const sessionStorage = createMemoryStorage({ berry_core_mode: 'rust' })
        const cfg = resolveCoreConfig(input({
            env: { VITE_BERRY_CORE_MODE: 'old' },
            sessionStorage
        }))
        expect(cfg.mode).toBe('rust')
        expect(cfg.source).toBe('session')
    })

    it('env=rust works with no query/session override', () => {
        const cfg = resolveCoreConfig(input({ env: { VITE_BERRY_CORE_MODE: 'rust' } }))
        expect(cfg.mode).toBe('rust')
        expect(cfg.enabled).toBe(true)
        expect(cfg.source).toBe('env')
    })

    it('localStorage berry_core_mode=rust applies when env is unset (env=auto is not a force)', () => {
        const storage = createMemoryStorage({ berry_core_mode: 'rust' })
        const cfg = resolveCoreConfig(input({ env: { VITE_BERRY_CORE_MODE: 'auto' }, storage }))
        expect(cfg.mode).toBe('rust')
        expect(cfg.source).toBe('storage')
    })

    it('invalid query values fall back to lower priority sources', () => {
        const cfg = resolveCoreConfig(input({
            env: { VITE_BERRY_CORE_MODE: 'rust' },
            location: { ...LOCATION, search: '?core=yes%20please' }
        }))
        expect(cfg.mode).toBe('rust')
        expect(cfg.source).toBe('env')

        const fallback = resolveCoreConfig(input({ location: { ...LOCATION, search: '?core=maybe' } }))
        expect(fallback.mode).toBe('old')
        expect(fallback.source).toBe('default')
    })

    it('isCoreModeEnabled mirrors resolveCoreConfig().enabled', () => {
        expect(isCoreModeEnabled(input())).toBe(false)
        expect(isCoreModeEnabled(input({ location: { ...LOCATION, search: '?core=rust' } }))).toBe(true)
    })
})

describe('resolveCoreConfig — hub origin and secondary switches', () => {
    it('?coreHub keeps only the origin and turns it into wss URLs', () => {
        const cfg = resolveCoreConfig(input({
            location: { ...LOCATION, search: '?core=rust&coreHub=https%3A%2F%2Fhub.example%2Fpath%2F%3Fx%3D1%23frag' }
        }))
        expect(cfg.hubOrigin).toBe('https://hub.example')
        expect(cfg.httpBase).toBe('https://hub.example')
        expect(cfg.wsBase).toBe('wss://hub.example')
        expect(cfg.clientWsUrl).toBe('wss://hub.example/ws/v1/client')
        expect(cfg.terminalWsUrl).toBe('wss://hub.example/ws/v1/terminal')
    })

    it('http hub origins derive ws:// URLs', () => {
        const cfg = resolveCoreConfig(input({
            location: { ...LOCATION, origin: 'http://127.0.0.1:5173', protocol: 'http:', search: '' }
        }))
        expect(cfg.hubOrigin).toBe('http://127.0.0.1:5173')
        expect(cfg.wsBase).toBe('ws://127.0.0.1:5173')
        expect(cfg.clientWsUrl).toBe('ws://127.0.0.1:5173/ws/v1/client')
    })

    it('rejects javascript: and credentialed coreHub values, falling back to env', () => {
        for (const bad of ['javascript:alert(1)', 'https://user:pass@evil.example', 'not a url', 'ftp://x.example', 'https://tok%3Aabc@evil.example']) {
            const cfg = resolveCoreConfig(input({
                env: { VITE_CORE_HUB_URL: 'https://env-hub.example' },
                location: { ...LOCATION, search: `?coreHub=${encodeURIComponent(bad)}` }
            }))
            expect(cfg.hubOrigin).toBe('https://env-hub.example')
        }
    })

    it('priority: query > env > localStorage > location.origin', () => {
        const storage = createMemoryStorage({ berry_core_hub_url: 'https://stored.example' })
        expect(resolveCoreConfig(input({
            env: { VITE_CORE_HUB_URL: 'https://env.example' },
            storage,
            location: { ...LOCATION, search: '?coreHub=https://query.example/' }
        })).hubOrigin).toBe('https://query.example')
        expect(resolveCoreConfig(input({
            env: { VITE_CORE_HUB_URL: 'https://env.example' },
            storage
        })).hubOrigin).toBe('https://env.example')
        expect(resolveCoreConfig(input({ storage })).hubOrigin).toBe('https://stored.example')
        expect(resolveCoreConfig(input()).hubOrigin).toBe('https://berry.example')
    })

    it('?coreNamespace=all disables the namespace filter; otherwise default namespace', () => {
        const all = resolveCoreConfig(input({ location: { ...LOCATION, search: '?core=rust&coreNamespace=all' } }))
        expect(all.namespaceFilter).toBeNull()
        const def = resolveCoreConfig(input({ location: { ...LOCATION, search: '?core=rust' } }))
        expect(def.namespaceFilter).toBe('default')
    })

    it('reads coreTransport=sse and coreDiagnostics=1', () => {
        const cfg = resolveCoreConfig(input({
            location: { ...LOCATION, search: '?core=rust&coreTransport=sse&coreDiagnostics=1' }
        }))
        expect(cfg.transportPreference).toBe('sse')
        expect(cfg.diagnostics).toBe(true)
    })

    it('normalizeCoreHubOrigin and buildCoreUrls are pure and strict', () => {
        expect(normalizeCoreHubOrigin('https://a.example/path?q=1')).toBe('https://a.example')
        expect(normalizeCoreHubOrigin('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787')
        expect(normalizeCoreHubOrigin('javascript:alert(1)')).toBeNull()
        expect(normalizeCoreHubOrigin('https://u:p@a.example')).toBeNull()
        expect(normalizeCoreHubOrigin('')).toBeNull()
        expect(buildCoreUrls('https://a.example/')).toEqual({
            httpBase: 'https://a.example',
            wsBase: 'wss://a.example',
            clientWsUrl: 'wss://a.example/ws/v1/client',
            terminalWsUrl: 'wss://a.example/ws/v1/terminal'
        })
    })

    it('storage keys are isolated from the old Web keys', () => {
        expect(CORE_STORAGE_KEYS.modeKey).toBe('berry_core_mode')
        expect(CORE_STORAGE_KEYS.tokenPrefix).toBe('berry_core_access_token::')
        expect(CORE_STORAGE_KEYS.authKindPrefix).toBe('berry_core_auth_kind::')
        expect(CORE_STORAGE_KEYS.userKey).toBe('berry_core_user')
        expect(CORE_STORAGE_KEYS.hubUrlKey).toBe('berry_core_hub_url')
        expect(CORE_STORAGE_KEYS.tokenPrefix.startsWith('berry_access_token')).toBe(false)
    })

    it('setStoredCoreMode / setStoredCoreHubUrl write validated values', () => {
        const storage = createMemoryStorage()
        setStoredCoreMode('rust', storage)
        expect(storage.getItem('berry_core_mode')).toBe('rust')
        expect(setStoredCoreHubUrl('https://hub.example/some/path', storage)).toBe(true)
        expect(storage.getItem('berry_core_hub_url')).toBe('https://hub.example')
        expect(setStoredCoreHubUrl('javascript:alert(1)', storage)).toBe(false)
        expect(setStoredCoreHubUrl(null, storage)).toBe(true)
        expect(storage.getItem('berry_core_hub_url')).toBeNull()
    })
})