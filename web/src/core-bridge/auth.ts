/**
 * Core-mode authentication for the old Web shell (W1.5 §3).
 *
 * Maps the legacy login inputs onto Berry Protocol v1:
 *   - `CLI_API_TOKEN[:namespace]` → `Authorization: Bearer <baseToken>`,
 *     verified by `GET /api/v1/auth/me` (admin static token) or a signed-in
 *     user token (`scopes: "client"`).
 *   - account login (`POST /api/v1/auth/login`) is available for direct
 *     callers/tests; the old LoginPrompt is untouched and still shows its
 *     token box (W2 adds an account form).
 *   - `{ initData }` / `{ passkeySession }` are unsupported on the Rust hub
 *     and fail with 501 `core_auth_unsupported` (never fall back to the legacy
 *     hub; W3 decides whether to implement them).
 *
 * Token hygiene: tokens are never logged, never put in error messages, and
 * only written under the isolated `berry_core_*` storage keys. The old Web's
 * `berry_access_token::*` keys are never written; a legacy key is only read
 * by `migrateFromLegacyKey` / cleared after a migration probe fails.
 */

import { ACCESS_TOKEN_PREFIX } from '@/lib/storageKeys'
import { parseLegacyAccessToken, type LegacyAccessToken } from '@/lib/authConnection'
import type { AuthResponse } from '@/types/api'
import type { CoreConfig } from './config'
import { isRecord } from './projections'
import { CoreBridgeError, CoreRest, errorMessage, isCoreBridgeError, normalizeHubBaseUrl } from './transport'
import type { FetchLike } from './transport'

export { parseLegacyAccessToken }
export type { LegacyAccessToken }

export type CoreAuthKind = 'static' | 'user'

export interface CoreAuthIdentity {
    kind: CoreAuthKind
    /** Legacy AuthResponse user id (stable non-negative 32-bit hash for users, 0 for admin). */
    id: number
    /** Raw protocol user id (`admin` for the static admin token). */
    idStr: string
    username: string
    namespace: string
    scopes: string
    expiresAt: number | null
    hubOrigin: string
}

export interface CoreAuthOptions {
    config: CoreConfig
    fetchImpl?: FetchLike
    storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
    now?: () => number
    /**
     * Legacy hub identity whose `berry_access_token::<baseUrl>` key may hold a
     * token to migrate (defaults to `window.location.origin`). Only read /
     * cleared on a failed migration probe; never written.
     */
    legacyBaseUrl?: string
}

export interface UserDtoLike {
    id?: string
    username?: string
    namespace?: string
    createdAt?: number
}

export interface MeResponseLike {
    user?: UserDtoLike | null
    scopes?: string
    namespace?: string
}

export interface LoginResponseLike {
    accessToken?: string
    expiresAt?: number | null
    user?: UserDtoLike
}

export interface CoreAuthStorage {
    read(key: string): string | null
    write(key: string, value: string): void
    remove(key: string): void
}

/** Stable non-negative 32-bit FNV-1a; used only for legacy `user.id: number`. */
export function fnv1a32(value: string): number {
    let hash = 0x811c9dc5
    for (let i = 0; i < value.length; i += 1) {
        hash ^= value.charCodeAt(i)
        hash = Math.imul(hash, 0x01000193) >>> 0
    }
    return hash >>> 0
}

export function projectAuthUser(user: UserDtoLike | null | undefined, fallbackNamespace?: string): AuthResponse['user'] {
    if (!user) {
        const namespace = typeof fallbackNamespace === 'string' && fallbackNamespace.length > 0 ? fallbackNamespace : 'default'
        return {
            id: 0,
            username: namespace === 'default' ? 'admin' : `admin@${namespace}`,
            firstName: 'Web User'
        }
    }
    const idStr = typeof user.id === 'string' && user.id.length > 0 ? user.id : (typeof user.username === 'string' ? user.username : 'user')
    const username = typeof user.username === 'string' && user.username.length > 0 ? user.username : idStr
    return {
        id: fnv1a32(idStr),
        username,
        firstName: username
    }
}

function memoryStorage(): CoreAuthStorage {
    const map = new Map<string, string>()
    return {
        read: (key) => map.get(key) ?? null,
        write: (key, value) => { map.set(key, value) },
        remove: (key) => { map.delete(key) }
    }
}

function wrapStorage(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null | undefined): CoreAuthStorage {
    if (storage === null) return memoryStorage()
    if (storage === undefined) {
        if (typeof localStorage !== 'undefined') return wrapStorage(localStorage)
        return memoryStorage()
    }
    return {
        read(key) {
            try {
                const value = storage.getItem(key)
                return typeof value === 'string' ? value : null
            } catch {
                return null
            }
        },
        write(key, value) {
            try {
                storage.setItem(key, value)
            } catch {
                // Private mode / quota: keep the in-memory session going.
            }
        },
        remove(key) {
            try {
                storage.removeItem(key)
            } catch {
                // Ignore storage errors.
            }
        }
    }
}

function invalidCredentialsError(): CoreBridgeError {
    const body = JSON.stringify({ error: { code: 'invalid_credentials', message: 'Invalid access token' } })
    return new CoreBridgeError(`HTTP 401 Unauthorized: ${body}`, {
        status: 401,
        code: 'invalid_credentials',
        body,
        hubMessage: 'Invalid access token'
    })
}

function unsupportedAuthError(message: string): CoreBridgeError {
    return new CoreBridgeError(message, {
        status: 501,
        code: 'core_auth_unsupported',
        hubMessage: message
    })
}

function legacyBaseUrlDefault(): string {
    if (typeof window !== 'undefined' && window.location?.origin) return window.location.origin
    return 'http://localhost'
}

export class CoreAuth {
    readonly config: CoreConfig
    private readonly rest: CoreRest
    private readonly storage: CoreAuthStorage
    private readonly now: () => number
    private readonly legacyBaseUrl: string

    constructor(options: CoreAuthOptions) {
        if (!options || !options.config) {
            throw new CoreBridgeError('CoreAuth requires a config', { code: 'invalid_config' })
        }
        // Normalise the hub origin (config.httpBase is already an origin).
        this.config = options.config
        this.rest = new CoreRest({
            hubBaseUrl: normalizeHubBaseUrl(options.config.httpBase),
            token: null,
            fetchImpl: options.fetchImpl
        })
        this.storage = wrapStorage(options.storage)
        this.now = options.now ?? (() => Date.now())
        this.legacyBaseUrl = options.legacyBaseUrl ?? legacyBaseUrlDefault()
        const stored = this.storedToken()
        if (stored) this.rest.setToken(stored)
    }

    private tokenKey(): string {
        return `${this.config.storage.tokenPrefix}${this.config.hubOrigin}`
    }

    private authKindKey(): string {
        return `${this.config.storage.authKindPrefix}${this.config.hubOrigin}`
    }

    private userKey(): string {
        return this.config.storage.userKey
    }

    storedToken(): string | null {
        const raw = this.storage.read(this.tokenKey())
        if (typeof raw !== 'string') return null
        const trimmed = raw.trim()
        return trimmed.length > 0 ? trimmed : null
    }

    storedKind(): CoreAuthKind | null {
        const raw = this.storage.read(this.authKindKey())
        if (raw === 'static' || raw === 'user') return raw
        return null
    }

    storedIdentity(): CoreAuthIdentity | null {
        if (!this.storedToken()) return null
        const raw = this.storage.read(this.userKey())
        if (!raw) return null
        let parsed: unknown
        try {
            parsed = JSON.parse(raw)
        } catch {
            return null
        }
        if (!isRecord(parsed)) return null
        if (typeof parsed.hubOrigin === 'string' && parsed.hubOrigin !== this.config.hubOrigin) return null
        const kind: CoreAuthKind = parsed.kind === 'static' || parsed.kind === 'user'
            ? parsed.kind
            : (this.storedKind() ?? 'static')
        const id = typeof parsed.id === 'number' && Number.isFinite(parsed.id) ? parsed.id : 0
        const idStr = typeof parsed.idStr === 'string' ? parsed.idStr : 'admin'
        const username = typeof parsed.username === 'string' ? parsed.username : 'admin'
        const namespace = typeof parsed.namespace === 'string' && parsed.namespace.length > 0 ? parsed.namespace : 'default'
        const scopes = typeof parsed.scopes === 'string' ? parsed.scopes : (kind === 'static' ? 'admin' : 'client')
        const expiresAt = typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt) ? parsed.expiresAt : null
        return { kind, id, idStr, username, namespace, scopes, expiresAt, hubOrigin: this.config.hubOrigin }
    }

    private persist(token: string, kind: CoreAuthKind, identity: CoreAuthIdentity): void {
        this.rest.setToken(token)
        this.storage.write(this.tokenKey(), token)
        this.storage.write(this.authKindKey(), kind)
        this.storage.write(this.userKey(), JSON.stringify({
            kind,
            id: identity.id,
            idStr: identity.idStr,
            username: identity.username,
            namespace: identity.namespace,
            scopes: identity.scopes,
            expiresAt: identity.expiresAt,
            hubOrigin: this.config.hubOrigin,
            savedAt: this.now()
        }))
    }

    /**
     * Authenticate a legacy login payload.
     *
     * `accessToken` accepts either `tok` or `tok:namespace`; the bearer probe
     * tries the base token first (last-colon split, matching the old hub) and
     * then the raw value when it differs (future tokens containing a colon).
     */
    async authenticate(
        payload: { accessToken: string } | { initData: string } | { passkeySession: string },
        options: { signal?: AbortSignal; keepalive?: boolean } = {}
    ): Promise<AuthResponse> {
        if (isRecord(payload) && typeof (payload as { initData?: unknown }).initData === 'string') {
            throw unsupportedAuthError('Telegram login is not supported by the Rust hub yet')
        }
        if (isRecord(payload) && typeof (payload as { passkeySession?: unknown }).passkeySession === 'string') {
            throw unsupportedAuthError('Passkey login is not supported by the Rust hub yet')
        }
        const raw = isRecord(payload) && typeof (payload as { accessToken?: unknown }).accessToken === 'string'
            ? (payload as { accessToken: string }).accessToken
            : ''
        const parsed = parseLegacyAccessToken(raw)
        if (!parsed) throw invalidCredentialsError()

        const trimmedRaw = raw.trim()
        const candidates: Array<{ token: string; namespace: string }> = [{ token: parsed.baseToken, namespace: parsed.namespace }]
        if (trimmedRaw !== parsed.baseToken) candidates.push({ token: trimmedRaw, namespace: parsed.namespace })

        for (const candidate of candidates) {
            try {
                this.rest.setToken(candidate.token)
                const me = await this.rest.request<MeResponseLike>('GET', '/api/v1/auth/me', {
                    signal: options.signal,
                    timeoutMs: 15_000
                })
                if (!isRecord(me)) throw invalidCredentialsError()
                const scopes = typeof me.scopes === 'string' ? me.scopes : ''
                const user = isRecord(me.user) ? (me.user as UserDtoLike) : null
                if (scopes === 'admin' || (!user && scopes !== 'client')) {
                    const namespace = candidate.namespace || this.config.namespaceHint || 'default'
                    const projected = projectAuthUser(null, namespace)
                    const identity: CoreAuthIdentity = {
                        kind: 'static',
                        id: projected.id,
                        idStr: 'admin',
                        username: projected.username ?? 'admin',
                        namespace,
                        scopes: 'admin',
                        expiresAt: null,
                        hubOrigin: this.config.hubOrigin
                    }
                    this.persist(candidate.token, 'static', identity)
                    return { token: candidate.token, user: projected }
                }
                const userNamespace = (typeof me.namespace === 'string' && me.namespace.length > 0)
                    ? me.namespace
                    : (typeof user?.namespace === 'string' && user.namespace.length > 0 ? user.namespace : candidate.namespace)
                const projected = projectAuthUser(user, userNamespace)
                const identity: CoreAuthIdentity = {
                    kind: 'user',
                    id: projected.id,
                    idStr: user && typeof user.id === 'string' ? user.id : String(projected.id),
                    username: projected.username ?? 'user',
                    namespace: userNamespace || 'default',
                    scopes: scopes || 'client',
                    expiresAt: null,
                    hubOrigin: this.config.hubOrigin
                }
                this.persist(candidate.token, 'user', identity)
                return { token: candidate.token, user: projected }
            } catch (error) {
                if (isCoreBridgeError(error) && error.status === 401) continue
                if (isCoreBridgeError(error) && error.status === 501) throw error
                throw error
            }
        }

        // Migration probe failed: clear the old key when the rejected value
        // came from it (old-hub JWTs are not accepted by the Rust hub).
        this.clearLegacyKeyIfMatches(parsed.raw)
        throw invalidCredentialsError()
    }

    /** Account login bridge (`POST /api/v1/auth/login`); the password is never stored or logged. */
    async loginWithPassword(username: string, password: string, options: { signal?: AbortSignal } = {}): Promise<AuthResponse> {
        if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password) {
            throw new CoreBridgeError('Username and password are required', { status: 400, code: 'invalid_credentials' })
        }
        this.rest.setToken(null)
        const raw = await this.rest.request<LoginResponseLike>('POST', '/api/v1/auth/login', {
            body: { username, password },
            signal: options.signal,
            timeoutMs: 15_000
        })
        if (!isRecord(raw) || typeof raw.accessToken !== 'string' || raw.accessToken.length === 0 || !isRecord(raw.user)) {
            throw new CoreBridgeError('Invalid login response from hub', { status: 502, code: 'invalid_login_response' })
        }
        const user = raw.user as UserDtoLike
        const expiresAt = typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt) ? raw.expiresAt : null
        const namespace = typeof user.namespace === 'string' && user.namespace.length > 0 ? user.namespace : 'default'
        const projected = projectAuthUser(user, namespace)
        const identity: CoreAuthIdentity = {
            kind: 'user',
            id: projected.id,
            idStr: typeof user.id === 'string' ? user.id : String(projected.id),
            username: projected.username ?? username,
            namespace,
            scopes: 'client',
            expiresAt,
            hubOrigin: this.config.hubOrigin
        }
        this.persist(raw.accessToken, 'user', identity)
        return { token: raw.accessToken, user: projected }
    }

    async me(options: { signal?: AbortSignal } = {}): Promise<MeResponseLike> {
        const token = this.storedToken()
        if (!token) throw invalidCredentialsError()
        this.rest.setToken(token)
        return await this.rest.request<MeResponseLike>('GET', '/api/v1/auth/me', {
            signal: options.signal,
            timeoutMs: 15_000
        })
    }

    async logout(): Promise<void> {
        const token = this.storedToken()
        const kind = this.storedKind() ?? this.storedIdentity()?.kind ?? null
        try {
            if (token && kind === 'user') {
                this.rest.setToken(token)
                await this.rest.request('POST', '/api/v1/auth/logout', { timeoutMs: 10_000 })
            }
        } catch {
            // A failed revoke must not keep the browser signed in locally.
        } finally {
            this.clear()
        }
    }

    clear(): void {
        this.storage.remove(this.tokenKey())
        this.storage.remove(this.authKindKey())
        this.storage.remove(this.userKey())
        this.rest.setToken(null)
    }

    /**
     * Report whether the old Web's persisted token for `legacyBaseUrl` is a
     * migration candidate (legacy key present, no core token stored yet).
     * The caller passes the value through `authenticate({ accessToken })`.
     */
    migrateFromLegacyKey(legacyBaseUrl: string): boolean {
        if (this.storedToken()) return false
        const key = `${ACCESS_TOKEN_PREFIX}${legacyBaseUrl}`
        const value = this.storage.read(key)
        return typeof value === 'string' && value.trim().length > 0
    }

    legacyTokenFor(legacyBaseUrl: string = this.legacyBaseUrl): string | null {
        const value = this.storage.read(`${ACCESS_TOKEN_PREFIX}${legacyBaseUrl}`)
        return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
    }

    clearLegacyKey(legacyBaseUrl: string = this.legacyBaseUrl): void {
        this.storage.remove(`${ACCESS_TOKEN_PREFIX}${legacyBaseUrl}`)
    }

    private clearLegacyKeyIfMatches(raw: string): void {
        try {
            const legacy = this.legacyTokenFor()
            if (legacy && legacy === raw) this.clearLegacyKey()
        } catch {
            // best effort only
        }
    }
}

/** Namespace filter implied by token/config (`?coreNamespace=all` disables it). */
export function namespaceFilterForToken(config: CoreConfig, token: string | null): string | null {
    if (config.namespaceFilter === null) return null
    const parsed = token ? parseLegacyAccessToken(token) : null
    if (parsed && parsed.namespace !== 'default') return parsed.namespace
    return config.namespaceHint || 'default'
}

export function describeAuthError(error: unknown): string {
    if (isCoreBridgeError(error)) return error.hubMessage ?? error.code
    return errorMessage(error)
}

// Guard against accidentally leaking a token through stringification.
export function redactAuthError(message: string, token: string | null): string {
    if (!token) return message
    return message.split(token).join('<redacted>')
}