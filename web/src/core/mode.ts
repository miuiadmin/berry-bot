/**
 * Core-mode feature flag + hub base URL resolution (W1.5 §2.1).
 *
 * Priority for the mode flag:
 *   1. URL query `?core=rust|on|old|off` (persisted for this tab in
 *      sessionStorage['berry_core_mode'] so SPA navigation keeps it)
 *   2. sessionStorage['berry_core_mode'] (the same tab's earlier query)
 *   3. build env `VITE_BERRY_CORE_MODE` (`rust` / `old` / `auto`)
 *   4. localStorage['berry_core_mode'] (user-level preference, W2 settings)
 *   5. default `old` (legacy chain; production stays here until W4)
 *
 * Priority for the core hub origin (always reduced to an http(s) origin):
 *   `?coreHub=` > `VITE_CORE_HUB_URL` > localStorage['berry_core_hub_url'] >
 *   `window.location.origin` (same-origin reverse proxy / dev proxy).
 *
 * Core storage keys are physically isolated from the old Web's keys
 * (`berry_access_token::*`, `berry_hub_url`, ...). In `old` mode this module
 * only reads; it writes sessionStorage only when a valid `?core=` is present.
 */

export type CoreMode = 'old' | 'rust'
export type CoreModeSource = 'query' | 'session' | 'env' | 'storage' | 'default'
export type CoreTransportPreference = 'ws' | 'sse'

export interface CoreConfigEnv {
    VITE_BERRY_CORE_MODE?: string
    VITE_CORE_HUB_URL?: string
}

export interface CoreStorageKeys {
    modeKey: string
    /** sessionStorage key: per-tab query override. */
    sessionModeKey: string
    tokenPrefix: string
    authKindPrefix: string
    userKey: string
    hubUrlKey: string
}

export const CORE_STORAGE_KEYS: Readonly<CoreStorageKeys> = Object.freeze({
    modeKey: 'berry_core_mode',
    sessionModeKey: 'berry_core_mode',
    tokenPrefix: 'berry_core_access_token::',
    authKindPrefix: 'berry_core_auth_kind::',
    userKey: 'berry_core_user',
    hubUrlKey: 'berry_core_hub_url'
})

export interface CoreConfig {
    mode: CoreMode
    /** `true` iff mode === 'rust'. */
    enabled: boolean
    source: CoreModeSource
    /** Normalised logical origin, e.g. `https://berry.ucyy.cn`. */
    hubOrigin: string
    /** Same as hubOrigin without a trailing slash; prefix `${httpBase}/api/v1/...`. */
    httpBase: string
    /** `ws://host` / `wss://host` (no path). */
    wsBase: string
    clientWsUrl: string
    terminalWsUrl: string
    /** Static token `:ns` hint (default `'default'`). */
    namespaceHint: string
    /** `?namespace=` passed to list/machine reads; `null` = no filter. */
    namespaceFilter: string | null
    transportPreference: CoreTransportPreference
    diagnostics: boolean
    storage: CoreStorageKeys
}

export interface CoreConfigInput {
    env?: CoreConfigEnv
    location?: Pick<Location, 'search' | 'origin' | 'protocol'>
    storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
    sessionStorage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const MODE_QUERY_VALUES: Record<string, CoreMode> = {
    rust: 'rust',
    on: 'rust',
    old: 'old',
    off: 'old'
}

const DEFAULT_FALLBACK_ORIGIN = 'http://localhost'

function safeLocalStorage(): StorageLike | null {
    try {
        return typeof localStorage !== 'undefined' ? localStorage : null
    } catch {
        return null
    }
}

function safeSessionStorage(): StorageLike | null {
    try {
        return typeof sessionStorage !== 'undefined' ? sessionStorage : null
    } catch {
        return null
    }
}

function readStorage(storage: StorageLike | null | undefined, key: string): string | null {
    if (!storage) return null
    try {
        const value = storage.getItem(key)
        return typeof value === 'string' ? value : null
    } catch {
        return null
    }
}

function writeStorage(storage: StorageLike | null | undefined, key: string, value: string): void {
    if (!storage) return
    try {
        storage.setItem(key, value)
    } catch {
        // Private mode / quota: the query override still applies to this render.
    }
}

function normalizeMode(raw: string | null | undefined): CoreMode | null {
    if (typeof raw !== 'string') return null
    const key = raw.trim().toLowerCase()
    return MODE_QUERY_VALUES[key] ?? null
}

function normalizeEnvMode(raw: string | null | undefined): CoreMode | null {
    if (typeof raw !== 'string') return null
    const key = raw.trim().toLowerCase()
    if (key === 'auto' || key === '') return null
    return MODE_QUERY_VALUES[key] ?? null
}

/**
 * Reduce a hub base URL to its http(s) origin. Rejects non-http(s) schemes,
 * credentials and unparseable input; returns `null` so callers can fall back
 * to the next candidate without echoing the raw value anywhere.
 */
export function normalizeCoreHubOrigin(raw: string | null | undefined): string | null {
    if (typeof raw !== 'string') return null
    const trimmed = raw.trim()
    if (!trimmed) return null
    let parsed: URL
    try {
        parsed = new URL(trimmed)
    } catch {
        return null
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (parsed.username || parsed.password) return null
    return parsed.origin
}

export function buildCoreUrls(hubOrigin: string): { httpBase: string; wsBase: string; clientWsUrl: string; terminalWsUrl: string } {
    const httpBase = hubOrigin.replace(/\/+$/, '')
    let parsed: URL
    try {
        parsed = new URL(httpBase)
    } catch {
        throw new Error('Invalid core hub origin')
    }
    parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
    const wsBase = `${parsed.protocol}//${parsed.host}`
    return {
        httpBase,
        wsBase,
        clientWsUrl: `${wsBase}/ws/v1/client`,
        terminalWsUrl: `${wsBase}/ws/v1/terminal`
    }
}

function defaultEnv(): CoreConfigEnv {
    try {
        return (import.meta.env ?? {}) as CoreConfigEnv
    } catch {
        return {}
    }
}

function defaultLocation(): Pick<Location, 'search' | 'origin' | 'protocol'> {
    if (typeof window !== 'undefined' && window.location) {
        return window.location
    }
    return { search: '', origin: DEFAULT_FALLBACK_ORIGIN, protocol: 'http:' }
}

export function resolveCoreConfig(input?: CoreConfigInput): CoreConfig {
    const env = input?.env ?? defaultEnv()
    const location = input?.location ?? defaultLocation()
    const storage = input?.storage === undefined ? safeLocalStorage() : input.storage
    const sessionStorage = input?.sessionStorage === undefined ? safeSessionStorage() : input.sessionStorage

    const params = new URLSearchParams(location?.search ?? '')

    // --- mode -------------------------------------------------------------
    let mode: CoreMode = 'old'
    let source: CoreModeSource = 'default'

    const queryMode = normalizeMode(params.get('core'))
    if (queryMode) {
        mode = queryMode
        source = 'query'
        writeStorage(sessionStorage, CORE_STORAGE_KEYS.sessionModeKey, queryMode)
    } else {
        const sessionMode = normalizeMode(readStorage(sessionStorage, CORE_STORAGE_KEYS.sessionModeKey))
        if (sessionMode) {
            mode = sessionMode
            source = 'session'
        } else {
            const envMode = normalizeEnvMode(env.VITE_BERRY_CORE_MODE)
            if (envMode) {
                mode = envMode
                source = 'env'
            } else {
                const storageMode = normalizeMode(readStorage(storage, CORE_STORAGE_KEYS.modeKey))
                if (storageMode) {
                    mode = storageMode
                    source = 'storage'
                }
            }
        }
    }

    // --- hub origin -------------------------------------------------------
    const fallbackOrigin = normalizeCoreHubOrigin(location?.origin) ?? DEFAULT_FALLBACK_ORIGIN
    const candidates: Array<string | null | undefined> = [
        params.get('coreHub'),
        env.VITE_CORE_HUB_URL,
        readStorage(storage, CORE_STORAGE_KEYS.hubUrlKey),
        fallbackOrigin
    ]
    let hubOrigin = fallbackOrigin
    for (const candidate of candidates) {
        const normalized = normalizeCoreHubOrigin(candidate)
        if (normalized) {
            hubOrigin = normalized
            break
        }
    }
    const urls = buildCoreUrls(hubOrigin)

    // --- secondary switches ----------------------------------------------
    const namespaceAll = (params.get('coreNamespace') ?? '').trim().toLowerCase()
    const namespaceHint = 'default'
    const namespaceFilter = namespaceAll === 'all' ? null : namespaceHint
    const transportRaw = (params.get('coreTransport') ?? '').trim().toLowerCase()
    const transportPreference: CoreTransportPreference = transportRaw === 'sse' ? 'sse' : 'ws'
    const diagnosticsRaw = (params.get('coreDiagnostics') ?? '').trim().toLowerCase()
    const diagnostics = diagnosticsRaw === '1' || diagnosticsRaw === 'true'

    return {
        mode,
        enabled: mode === 'rust',
        source,
        hubOrigin,
        httpBase: urls.httpBase,
        wsBase: urls.wsBase,
        clientWsUrl: urls.clientWsUrl,
        terminalWsUrl: urls.terminalWsUrl,
        namespaceHint,
        namespaceFilter,
        transportPreference,
        diagnostics,
        storage: CORE_STORAGE_KEYS
    }
}

export function isCoreModeEnabled(input?: CoreConfigInput): boolean {
    return resolveCoreConfig(input).enabled
}

/** Writable core-mode preference for W2 settings (not called by W1.5). */
export function setStoredCoreMode(mode: CoreMode, storage?: StorageLike | null): void {
    const target = storage === undefined ? safeLocalStorage() : storage
    writeStorage(target, CORE_STORAGE_KEYS.modeKey, mode)
}

/** Writable core hub override for settings / tests. */
export function setStoredCoreHubUrl(url: string | null, storage?: StorageLike | null): boolean {
    const target = storage === undefined ? safeLocalStorage() : storage
    if (!target) return false
    if (url === null) {
        try {
            target.removeItem(CORE_STORAGE_KEYS.hubUrlKey)
            return true
        } catch {
            return false
        }
    }
    const origin = normalizeCoreHubOrigin(url)
    if (!origin) return false
    writeStorage(target, CORE_STORAGE_KEYS.hubUrlKey, origin)
    return true
}