import type { TelemetryDomain } from '@berry/protocol/telemetry'

/**
 * Zero-Zod runtime mirror of the web-used constants and pure helpers from
 * `@berry/protocol/telemetry`. Importing runtime values directly from
 * `@berry/protocol/telemetry` evaluates its top-level Zod schemas and pulls
 * ~90 KiB of Zod into the initial entry chunk. Parity with
 * `@berry/protocol/telemetry` is verified by `protocolLite.test.ts`.
 */

export const TELEMETRY_MAX_EVENTS_PER_BATCH = 64
export const TELEMETRY_MAX_MESSAGE_HEAD = 200
export const TELEMETRY_MAX_FINGERPRINT = 120
export const TELEMETRY_SELF_HEADER = 'x-berry-telemetry'
export const TELEMETRY_TRACE_HEADER = 'x-berry-trace-id'

const REDACTIONS: ReadonlyArray<readonly [RegExp, string]> = [
    [/Bearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, 'Bearer [redacted]'],
    [/sk-[A-Za-z0-9_-]{6,}/g, 'sk-[redacted]'],
    [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_.-]{4,}/g, '[redacted-jwt]'],
    [/eyJ[A-Za-z0-9._-]{16,}/g, '[redacted-jwt]'],
    [/([?&;\s"'_]token=)[^&\s"']+/gi, '$1[redacted]'],
]

export function sanitizeTelemetryText(input: string, maxLen: number = TELEMETRY_MAX_MESSAGE_HEAD): string {
    let s = input
    for (const [re, replacement] of REDACTIONS) s = s.replace(re, replacement)
    return s.length > maxLen ? s.slice(0, maxLen) : s
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LONG_HEX_RE = /^[0-9a-f]{16,}$/i
const LONG_NUM_RE = /^\d{4,}$/

export function normalizeApiPath(_method: string, path: string): string {
    const noQuery = path.split('?')[0]!.split('#')[0]!
    const segments = noQuery.split('/').map((seg) => {
        if (seg === '') return seg
        if (UUID_RE.test(seg) || LONG_HEX_RE.test(seg) || LONG_NUM_RE.test(seg)) return ':id'
        return seg
    })
    let tpl = segments.join('/')
    if (tpl.length > 1 && tpl.endsWith('/')) tpl = tpl.slice(0, -1)
    return tpl.slice(0, 256)
}

export function telemetryFingerprint(name: string, detail: string = ''): string {
    const s = `${name}|${detail}`
    let h = 5381
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
    return `${name.slice(0, 64)}:${(h >>> 0).toString(16)}`.slice(0, TELEMETRY_MAX_FINGERPRINT)
}

export type TelemetryKindMeta = {
    domain: TelemetryDomain
    minLevel: 1 | 2 | 3
}

export const TELEMETRY_KIND_META: Record<string, TelemetryKindMeta> = {
    // ux
    session_open: { domain: 'ux', minLevel: 1 },
    session_close: { domain: 'ux', minLevel: 1 },
    data_loaded: { domain: 'ux', minLevel: 1 },
    session_open_trace: { domain: 'ux', minLevel: 1 },
    client_window_inventory: { domain: 'ux', minLevel: 1 },
    session_pause_resume: { domain: 'ux', minLevel: 2 },
    session_pin: { domain: 'ux', minLevel: 2 },
    session_switch: { domain: 'ux', minLevel: 2 },
    // diag
    js_error: { domain: 'diag', minLevel: 1 },
    promise_rejection: { domain: 'diag', minLevel: 1 },
    render_error: { domain: 'diag', minLevel: 1 },
    sse_anomaly: { domain: 'diag', minLevel: 1 },
    load_incomplete: { domain: 'diag', minLevel: 1 },
    load_slow: { domain: 'diag', minLevel: 1 },
    send_stall: { domain: 'diag', minLevel: 1 },
    turn_latency: { domain: 'diag', minLevel: 1 },
    handled_error: { domain: 'diag', minLevel: 1 },
    // perf
    http: { domain: 'perf', minLevel: 1 },
    sse_episode: { domain: 'perf', minLevel: 1 },
    web_vital: { domain: 'perf', minLevel: 2 },
}
