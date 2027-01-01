
import { isCoreModeEnabled } from '@/core-bridge/config'

const AGENT_UPDATE_CHECK_TIMEOUT_MS = 8000
// This same-origin public index is a display hint, never an install source. The
// device independently verifies releases. Never send account headers here.
// On the Rust core the hint is the hub's own newest runner build, asked of the
// core by the bridge.
export async function publishedAgentVersion(signal: AbortSignal): Promise<string> {
    if (isCoreModeEnabled()) {
        const { coreRunnerReleaseVersion } = await import('@/core-bridge/facade')
        return (await coreRunnerReleaseVersion(signal)) ?? ''
    }
    const controller = new AbortController()
    const abort = () => controller.abort()
    if (signal.aborted) abort()
    signal.addEventListener('abort', abort, { once: true })
    const timeout = setTimeout(abort,AGENT_UPDATE_CHECK_TIMEOUT_MS)
    let envelope: { payload?: unknown }
    try {
        const response = await fetch('/ota/latest/ota.json', {
            signal: controller.signal, cache: 'no-store', credentials: 'omit', redirect: 'error',
        })
        if (!response.ok) throw new Error('OTA index unavailable')
        envelope = await response.json()
    } finally {
        clearTimeout(timeout)
        signal.removeEventListener('abort', abort)
    }
    if (typeof envelope.payload !== 'string' || envelope.payload.length > 16384) throw new Error('Invalid release')
    const { version, assets } = JSON.parse(envelope.payload)
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) || !assets || Object.keys(assets).length !== 5) {
        throw new Error('Invalid release')
    }
    return version
}

/** Never surface a response body, endpoint, stack trace or raw JSON to the device card. */
export function upgradeFailureKey(error: unknown) {
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
    if (/certificate|CERT_|unable to verify|\bTLS\b|\bSSL\b/i.test(message)) return 'settings.machines.ota.certificate'
    if (/offline|machine_not_found|disconnected/i.test(message)) return 'settings.machines.ota.offline'
    if (/sha-?256|digest|checksum|signature|signed manifest/i.test(message)) return 'settings.machines.ota.integrity'
    if (/unknown_outcome|receipt unknown|timeout|timed out|no answer|network|fetch failed|HTTP (408|502|503|504)/i.test(message)) return 'settings.machines.ota.unknown'
    return 'settings.machines.upgradeRunnerFailed'
}
