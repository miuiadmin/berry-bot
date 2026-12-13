import { useSyncExternalStore } from 'react'

export type NetworkProfile = 'fast' | 'slow' | 'save-data'

export const NETWORK_RTT_WINDOW_SIZE = 20
export const NETWORK_RTT_MIN_SAMPLES = 3
export const SLOW_P75_RTT_MS = 600

type NetworkInformationLike = {
    effectiveType?: string
    saveData?: boolean
    addEventListener?: (type: 'change', listener: () => void) => void
    removeEventListener?: (type: 'change', listener: () => void) => void
}

const rttSamples: number[] = []
const listeners = new Set<() => void>()
let lastNotifiedProfile: NetworkProfile | null = null
let connectionBound: NetworkInformationLike | null = null

function getNavigatorConnection(): NetworkInformationLike | null {
    try {
        if (typeof navigator === 'undefined') return null
        const nav = navigator as Navigator & {
            connection?: NetworkInformationLike
            mozConnection?: NetworkInformationLike
            webkitConnection?: NetworkInformationLike
        }
        return nav.connection ?? nav.mozConnection ?? nav.webkitConnection ?? null
    } catch {
        return null
    }
}

export function getSlidingP75RttMs(): number | null {
    if (rttSamples.length < NETWORK_RTT_MIN_SAMPLES) {
        return null
    }
    const sorted = rttSamples.slice().sort((a, b) => a - b)
    const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.75) - 1)
    return sorted[index] ?? null
}

export function getNetworkProfile(): NetworkProfile {
    const conn = getNavigatorConnection()
    if (conn?.saveData === true) {
        return 'save-data'
    }
    const effectiveType = conn?.effectiveType
    if (effectiveType === 'slow-2g' || effectiveType === '2g' || effectiveType === '3g') {
        return 'slow'
    }
    const p75 = getSlidingP75RttMs()
    if (p75 !== null && p75 >= SLOW_P75_RTT_MS) {
        return 'slow'
    }
    return 'fast'
}

function notifyIfChanged(): void {
    const next = getNetworkProfile()
    if (lastNotifiedProfile === next) return
    lastNotifiedProfile = next
    for (const listener of [...listeners]) {
        try {
            listener()
        } catch {
            // fail-silent
        }
    }
}

function handleConnectionChange(): void {
    notifyIfChanged()
}

function bindConnectionListener(): void {
    const conn = getNavigatorConnection()
    if (connectionBound === conn) return
    if (connectionBound) {
        try {
            connectionBound.removeEventListener?.('change', handleConnectionChange)
        } catch {
            // fail-silent
        }
        connectionBound = null
    }
    if (conn && typeof conn.addEventListener === 'function') {
        try {
            conn.addEventListener('change', handleConnectionChange)
            connectionBound = conn
        } catch {
            // fail-silent
        }
    }
}

function unbindConnectionListener(): void {
    if (!connectionBound) return
    try {
        connectionBound.removeEventListener?.('change', handleConnectionChange)
    } catch {
        // fail-silent
    }
    connectionBound = null
}

export function recordNetworkRttSample(rttMs: number): void {
    if (typeof rttMs !== 'number' || !Number.isFinite(rttMs) || rttMs < 0) {
        return
    }
    // Clamp extreme tab-suspension spikes to keep the sliding window responsive.
    const sample = Math.min(rttMs, 30_000)
    rttSamples.push(sample)
    if (rttSamples.length > NETWORK_RTT_WINDOW_SIZE) {
        rttSamples.shift()
    }
    notifyIfChanged()
}

export function subscribeNetworkProfile(listener: () => void): () => void {
    listeners.add(listener)
    lastNotifiedProfile = getNetworkProfile()
    bindConnectionListener()
    return () => {
        listeners.delete(listener)
        if (listeners.size === 0) {
            unbindConnectionListener()
        }
    }
}

export function useNetworkProfile(): NetworkProfile {
    return useSyncExternalStore(
        subscribeNetworkProfile,
        getNetworkProfile,
        () => 'fast'
    )
}

export function resetNetworkProfileForTests(): void {
    rttSamples.length = 0
    lastNotifiedProfile = null
    unbindConnectionListener()
}
