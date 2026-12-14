import { HUB_URL_KEY } from '@/lib/storageKeys'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { getConfiguredEndpointPool, type EndpointPool } from '@/lib/endpointPool'


export type ServerUrlResult =
    | { ok: true; value: string }
    | { ok: false; error: string }

export function normalizeServerUrl(input: string): ServerUrlResult {
    const trimmed = input.trim()
    if (!trimmed) {
        return { ok: false, error: 'Enter a hub URL like https://example.com' }
    }

    let parsed: URL
    try {
        parsed = new URL(trimmed)
    } catch {
        return { ok: false, error: 'Enter a valid URL including http:// or https://' }
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, error: 'Hub URL must start with http:// or https://' }
    }

    return { ok: true, value: parsed.origin }
}

function getServerFromUrlParams(): string | null {
    if (typeof window === 'undefined') return null
    const query = new URLSearchParams(window.location.search)
    const hub = query.get('hub')
    if (hub) {
        const normalized = normalizeServerUrl(hub)
        return normalized.ok ? normalized.value : null
    }
    return null
}

function readStoredServerUrl(): string | null {
    try {
        const stored = localStorage.getItem(HUB_URL_KEY)
        if (!stored) {
            return null
        }
        const normalized = normalizeServerUrl(stored)
        if (!normalized.ok) {
            localStorage.removeItem(HUB_URL_KEY)
            return null
        }
        return normalized.value
    } catch {
        return null
    }
}

function writeStoredServerUrl(value: string): void {
    try {
        localStorage.setItem(HUB_URL_KEY, value)
    } catch {
        // Ignore storage errors
    }
}

function clearStoredServerUrl(): void {
    try {
        localStorage.removeItem(HUB_URL_KEY)
    } catch {
        // Ignore storage errors
    }
}

export function useServerUrl(): {
    serverUrl: string | null
    /** Logical Hub origin bound to credentials, QueryCache, and ReadStateScope. */
    baseUrl: string
    /** Alias of `baseUrl` making the logical-vs-transport split explicit (OPT-26). */
    logicalHubOrigin: string
    /** Active transport origin for REST / SSE / WS; equals `logicalHubOrigin` unless failover switched to a healthy backup. */
    activeTransportOrigin: string
    /** Active EndpointPool when fallback origins are configured, else null (zero overhead). */
    endpointPool: EndpointPool | null
    setServerUrl: (input: string) => ServerUrlResult
    clearServerUrl: () => void
} {
    const [serverUrl, setServerUrlState] = useState<string | null>(() => {
        // Priority: URL params > localStorage
        const fromUrl = getServerFromUrlParams()
        if (fromUrl) {
            writeStoredServerUrl(fromUrl) // Save to localStorage for refresh
            return fromUrl
        }
        return readStoredServerUrl()
    })

    const fallbackOrigin = typeof window !== 'undefined' ? window.location.origin : ''
    const baseUrl = useMemo(() => serverUrl ?? fallbackOrigin, [serverUrl, fallbackOrigin])
    const endpointPool = useMemo(() => getConfiguredEndpointPool(baseUrl), [baseUrl])
    const [activeTransportOrigin, setActiveTransportOrigin] = useState<string>(() => (
        endpointPool?.getActiveOrigin() ?? baseUrl
    ))

    useEffect(() => {
        if (!endpointPool) {
            setActiveTransportOrigin(baseUrl)
            return
        }
        setActiveTransportOrigin(endpointPool.getActiveOrigin())
        return endpointPool.subscribe((nextOrigin) => {
            setActiveTransportOrigin(nextOrigin)
        })
    }, [endpointPool, baseUrl])

    const setServerUrl = useCallback((input: string): ServerUrlResult => {
        const normalized = normalizeServerUrl(input)
        if (!normalized.ok) {
            return normalized
        }
        writeStoredServerUrl(normalized.value)
        setServerUrlState(normalized.value)
        return normalized
    }, [])

    const clearServerUrl = useCallback(() => {
        clearStoredServerUrl()
        setServerUrlState(null)
    }, [])

    return {
        serverUrl,
        baseUrl,
        logicalHubOrigin: baseUrl,
        activeTransportOrigin: endpointPool ? activeTransportOrigin : baseUrl,
        endpointPool,
        setServerUrl,
        clearServerUrl
    }
}
