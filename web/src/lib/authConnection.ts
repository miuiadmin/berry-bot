import { CORE_STORAGE_KEYS } from '@/core-bridge/config'

export const TELEGRAM_AUTH_DISABLED_MESSAGE = 'Telegram authentication is disabled. Configure TELEGRAM_BOT_TOKEN.'
export type AuthConnectionFailure = { status?: number; diagnostic?: string }

/** Error code the core bridge throws for auth methods the Rust hub does not implement (passkey/Telegram). */
export const CORE_AUTH_UNSUPPORTED_CODE = 'core_auth_unsupported'

export function isAuthRejectionStatus(status: number): boolean {
    return status === 400 || status === 401 || status === 403
}

/**
 * A Rust-hub auth refusal that no retry can mend (passkey / Telegram initData).
 * The old `useAuth` classifies HTTP 501 as transient, which would put a
 * Telegram Mini App user into an endless reconnect loop; callers check this
 * first and treat it as a rejected credential.
 */
export function isCoreAuthUnsupportedError(error: unknown): boolean {
    if (typeof error !== 'object' || error === null) return false
    const code = (error as { code?: unknown }).code
    return code === CORE_AUTH_UNSUPPORTED_CODE
}

type CoreAuthStorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & {
    readonly length?: number
    key?(index: number): string | null
}

function defaultCoreLocalStorage(): CoreAuthStorageLike | null {
    try {
        return typeof localStorage !== 'undefined' ? localStorage : null
    } catch {
        return null
    }
}

export function coreAuthTokenKey(hubOrigin: string): string {
    return `${CORE_STORAGE_KEYS.tokenPrefix}${hubOrigin}`
}

export function coreAuthKindKey(hubOrigin: string): string {
    return `${CORE_STORAGE_KEYS.authKindPrefix}${hubOrigin}`
}

/**
 * Restore the token CoreAuth persisted for `hubOrigin` as the legacy login
 * payload expects it: `baseToken` or `baseToken:<namespace>` (the namespace
 * comes from the stored core identity; admin/default tokens have none).
 * Returns null when no core token is stored for that hub.
 */
export function readCoreStoredAccessToken(
    hubOrigin: string,
    storage?: CoreAuthStorageLike | null
): string | null {
    const target = storage === undefined ? defaultCoreLocalStorage() : storage
    if (!target) return null
    let token: string | null = null
    try {
        const raw = target.getItem(coreAuthTokenKey(hubOrigin))
        if (typeof raw === 'string' && raw.trim().length > 0) token = raw.trim()
    } catch {
        return null
    }
    if (!token) return null
    try {
        const rawIdentity = target.getItem(CORE_STORAGE_KEYS.userKey)
        if (rawIdentity) {
            const identity = JSON.parse(rawIdentity) as unknown
            if (typeof identity === 'object' && identity !== null) {
                const record = identity as Record<string, unknown>
                const sameHub = typeof record.hubOrigin !== 'string' || record.hubOrigin === hubOrigin
                const namespace = typeof record.namespace === 'string' ? record.namespace : 'default'
                if (sameHub && namespace && namespace !== 'default' && !token.includes(':')) {
                    return `${token}:${namespace}`
                }
            }
        }
    } catch {
        // Identity is advisory; the bearer token still works on its own.
    }
    return token
}

/**
 * Remove every core-mode auth key (`berry_core_access_token::*`,
 * `berry_core_auth_kind::*`, `berry_core_user`) so a sign-out / rejected
 * credential cannot leave a second, stale copy of the identity behind the
 * old Web's `berry_access_token::*` key. Pass `hubOrigin` to also clear the
 * exact keys when the storage double cannot enumerate its keys.
 */
export function clearCoreAuthStorage(
    hubOrigin?: string | null,
    storage?: CoreAuthStorageLike | null
): void {
    const target = storage === undefined ? defaultCoreLocalStorage() : storage
    if (!target) return
    const keys: string[] = []
    try {
        if (typeof target.length === 'number' && typeof target.key === 'function') {
            for (let i = 0; i < target.length; i += 1) {
                const key = target.key(i)
                if (typeof key === 'string') keys.push(key)
            }
        }
    } catch {
        // Enumeration unavailable: fall through to the explicit removals below.
    }
    for (const key of keys) {
        if (key.startsWith(CORE_STORAGE_KEYS.tokenPrefix) || key.startsWith(CORE_STORAGE_KEYS.authKindPrefix)) {
            try { target.removeItem(key) } catch { /* ignore */ }
        }
    }
    try { target.removeItem(CORE_STORAGE_KEYS.userKey) } catch { /* ignore */ }
    if (typeof hubOrigin === 'string' && hubOrigin.length > 0) {
        try { target.removeItem(coreAuthTokenKey(hubOrigin)) } catch { /* ignore */ }
        try { target.removeItem(coreAuthKindKey(hubOrigin)) } catch { /* ignore */ }
    }
}

type Translate = (key: string, params?: Record<string, string | number>) => string

/**
 * A browser network error alone cannot identify which side is unavailable.
 * The words are the page's, chosen by the active locale: the hub's own
 * diagnostic is shown only where it has a translation, so a Chinese page
 * never ends a Chinese sentence with an English failure string.
 */
export function authConnectionMessage(failure: AuthConnectionFailure, isOnline: boolean, t: Translate): string {
    if (!isOnline) return t('authConnection.offline')
    if (failure.diagnostic === TELEGRAM_AUTH_DISABLED_MESSAGE) return t('authConnection.telegramDisabled')
    if (failure.diagnostic) return t('authConnection.diagnostic')
    if (failure.status && failure.status >= 500) return t('authConnection.http5xx', { status: failure.status })
    if (failure.status) return t('authConnection.http', { status: failure.status })
    return t('authConnection.unreachable')
}

/**
 * The short reason shown in parentheses beside the connection strip. Only
 * translated words leave here; an unknown diagnostic or a reason code the
 * banner does not know becomes the localized generic reason instead of raw
 * English in the middle of another language.
 */
export function authConnectionDetail(failure: AuthConnectionFailure, isOnline: boolean, t: Translate): string {
    if (!isOnline) return t('reconnecting.reason.offline')
    if (failure.diagnostic === TELEGRAM_AUTH_DISABLED_MESSAGE) return t('authConnection.telegramDisabled')
    if (failure.diagnostic) return t('authConnection.diagnostic')
    if (failure.status) return t('reconnecting.reason.http', { status: failure.status })
    return t('reconnecting.reason.unknown')
}

/**
 * The shape of a legacy Web access token: `CLI_API_TOKEN` or
 * `CLI_API_TOKEN[:namespace]`. Mirrors `hub/src/utils/accessToken.ts` (split on
 * the **last** colon; no colon means the `default` namespace).
 *
 * W1.5 uses this to map the token a user pastes into the old login box onto
 * the Rust hub's `Authorization: Bearer <baseToken>`; `CoreAuth` probes
 * `/api/v1/auth/me` with `baseToken` (never logs or stores the raw `:ns`
 * form as the bearer). Kept in this pure module so old data-layer code and
 * `core-bridge/auth.ts` share one definition without pulling the bridge
 * into the legacy first-screen chunk.
 */
export interface LegacyAccessToken {
    raw: string
    baseToken: string
    namespace: string
}

export function parseLegacyAccessToken(raw: string): LegacyAccessToken | null {
    if (typeof raw !== 'string') return null
    const trimmed = raw.trim()
    if (!trimmed) return null
    const i = trimmed.lastIndexOf(':')
    if (i === -1) return { raw: trimmed, baseToken: trimmed, namespace: 'default' }
    const baseToken = trimmed.slice(0, i)
    const namespace = trimmed.slice(i + 1)
    if (!baseToken || !namespace) return null
    if (baseToken.trim() !== baseToken || namespace.trim() !== namespace) return null
    return { raw: trimmed, baseToken, namespace }
}

/** The bearer candidate for a pasted legacy token (`tok:ns` → `tok`). */
export function legacyAccessTokenToBearer(raw: string): string | null {
    return parseLegacyAccessToken(raw)?.baseToken ?? null
}