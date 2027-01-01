/**
 * Owner gate helper for the Web shell (thin presentation only).
 *
 * The legacy Web identified the hub owner by the `ns` claim of the access
 * token, which used to be a JWT. In Rust core mode the hub issues opaque
 * bearer tokens (a static admin token or a 64-hex user token), so the token
 * has no payload to read; the owner identity then comes from the core auth
 * identity `CoreAuth` persisted on this device (`berry_core_user`: `scopes`
 * `admin` / `kind: 'static'` for the static admin token, otherwise the
 * signed-in user's `namespace`).
 *
 * The endpoints' own authorization stays the real enforcement; this gate
 * only decides which owner-only settings pages and controls are shown.
 */
import { CORE_STORAGE_KEYS } from '@/core-bridge/config'

function decodeJwtNamespace(token: string): string | null {
    try {
        const payload = token.split('.')[1]
        if (!payload) return null
        const base64 = payload.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(payload.length / 4) * 4, '=')
        const decoded = JSON.parse(atob(base64)) as { ns?: unknown }
        return typeof decoded.ns === 'string' ? decoded.ns : null
    } catch {
        return null
    }
}

function storedCoreIdentityNamespace(): string | null {
    try {
        if (typeof localStorage === 'undefined') return null
        const raw = localStorage.getItem(CORE_STORAGE_KEYS.userKey)
        if (!raw) return null
        const parsed: unknown = JSON.parse(raw)
        if (typeof parsed !== 'object' || parsed === null) return null
        const record = parsed as Record<string, unknown>
        const scopes = typeof record.scopes === 'string' ? record.scopes : ''
        const kind = typeof record.kind === 'string' ? record.kind : ''
        if (scopes === 'admin' || kind === 'static') return 'default'
        const namespace = typeof record.namespace === 'string' && record.namespace.length > 0
            ? record.namespace
            : null
        return namespace
    } catch {
        return null
    }
}

/** The caller's namespace for owner-only UI gates (`'default'` = hub owner). */
export function getOwnerNamespace(token: string | null | undefined): string | null {
    const trimmed = typeof token === 'string' ? token.trim() : ''
    if (!trimmed) return storedCoreIdentityNamespace()
    const jwtNamespace = decodeJwtNamespace(trimmed)
    if (jwtNamespace !== null) return jwtNamespace
    return storedCoreIdentityNamespace()
}

export function isOwnerToken(token: string | null | undefined): boolean {
    return getOwnerNamespace(token) === 'default'
}
