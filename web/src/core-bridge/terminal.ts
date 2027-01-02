/**
 * Core-mode terminal transport (W1.6).
 *
 * The old Web talks to the legacy hub over Socket.IO `/terminal` with
 * `terminal:create` / `terminal:ready` / `terminal:output` / `terminal:write`
 * / `terminal:resize` / `terminal:exit` / `terminal:error`. The Rust hub
 * exposes the new protocol on `GET /ws/v1/terminal?sessionId=&ticket=` (30s single-use stream ticket minted over Bearer REST)
 * (`rust/docs/protocol-v1.md` §10):
 *
 *   client → hub: `terminal.open{sessionId, cols, rows, reattach}`,
 *                 `terminal.input{terminalId, data(base64)}`,
 *                 `terminal.resize{terminalId, cols, rows}`,
 *                 `terminal.close{terminalId}`
 *   hub → client: `terminal.opened{terminalId, sessionId, cols, rows, shell?, reattached}`,
 *                 `terminal.output{terminalId, data(base64)}`,
 *                 `terminal.exit{terminalId, exitCode?, signal?}`,
 *                 `terminal.error{terminalId?, code, message}`
 *
 * This module is framework-free (injectable WebSocket factory) and maps the
 * new wire protocol to a small event surface the legacy hook can consume.
 * Semantics follow the hub:
 *   - terminal ids are server-generated (`terminalId` in `terminal.opened`);
 *     any client-supplied id (the old hook passes one) is informational only;
 *   - input/output bytes are base64; output is decoded to a UTF-8 string
 *     (streaming, so multi-byte chars split across frames survive);
 *   - a terminal belongs to the caller, not to one connection: every open
 *     asks to come back (`reattach: true`) to the terminal this page left on
 *     the session — one the hub still holds because the connection dropped
 *     rather than the page closing it — and the hub replays what the terminal
 *     wrote meanwhile, oldest first (`terminal.opened{reattached: true}`);
 *     with nothing to come back to it is a fresh terminal, as before. A page
 *     that closes its terminal (unmount, explicit close) kills the PTY.
 *   - on a reattached `ready` the screen is cleared first (an output event
 *     with "clear scrollback, clear screen, home"), so the replay replaces
 *     what the page still showed from before the drop instead of repeating
 *     it below; the page's terminal is not re-created on a reconnect.
 */

import { resolveCoreConfig } from './config'
import { deriveClientWsUrl, mintStreamTicket as defaultMintStreamTicket, normalizeHubBaseUrl, wsUrlWithTicket } from './transport'
import type { WebSocketLike } from './transport'

const WS_READY_CONNECTING = 0
const WS_READY_OPEN = 1
const DEFAULT_RECONNECT_BASE_MS = 1_000
const DEFAULT_RECONNECT_FACTOR = 2
const DEFAULT_RECONNECT_MAX_MS = 30_000
const DEFAULT_RECONNECT_JITTER = 0.2
const MAX_RECONNECT_ATTEMPTS = 1_000
const MAX_TERMINAL_DIMENSION = 65_535
/** Clear the scrollback (`3J`), the screen (`2J`) and put the cursor home
 * (`H`); terminal modes stay as the running program left them. */
const RESET_SCREEN = '\u001b[3J\u001b[2J\u001b[H'

export interface CoreTerminalReconnectOptions {
    baseDelayMs?: number
    factor?: number
    maxDelayMs?: number
    jitter?: number
}

export type CoreTerminalEvent =
    | { type: 'opening'; cols: number; rows: number }
    | { type: 'ready'; terminalId: string; cols: number; rows: number; shell: string | null; reattached: boolean }
    | { type: 'output'; terminalId: string; data: string }
    | { type: 'exit'; terminalId: string; code: number | null; signal: string | null }
    | { type: 'error'; terminalId: string | null; code: string | null; message: string }
    | { type: 'connect-error'; message: string }
    | { type: 'disconnect'; reason: string }

export interface CoreTerminalClientOptions {
    /** Hub http(s) origin; defaults to the resolved core config hub origin. */
    baseUrl?: string
    token: string
    sessionId: string
    /** Legacy client-chosen id — kept for diagnostics only (hub ignores it). */
    terminalId?: string
    onEvent: (event: CoreTerminalEvent) => void
    webSocketFactory?: (url: string) => WebSocketLike
    /** Ticket source (tests inject a synchronous stub; production mints over REST). */
    mintStreamTicket?: (path: string, sessionId?: string) => Promise<string | null> | string | null
    reconnect?: CoreTerminalReconnectOptions
    now?: () => number
    /** Optional hidden probe; when true pause/resume decide reconnection. */
    isHidden?: () => boolean
}

function finiteNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function nonEmptyString(value: unknown): string | null {
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clampDimension(value: number): number {
    const numeric = Number.isFinite(value) ? Math.trunc(value) : 1
    return Math.min(MAX_TERMINAL_DIMENSION, Math.max(1, numeric))
}

export function computeTerminalReconnectDelay(attempt: number, options: CoreTerminalReconnectOptions = {}): number {
    const base = options.baseDelayMs ?? DEFAULT_RECONNECT_BASE_MS
    const factor = options.factor ?? DEFAULT_RECONNECT_FACTOR
    const max = options.maxDelayMs ?? DEFAULT_RECONNECT_MAX_MS
    const jitter = Math.min(Math.max(options.jitter ?? DEFAULT_RECONNECT_JITTER, 0), 1)
    const exponent = Math.min(Math.max(Math.trunc(attempt), 0), 16)
    const raw = Math.min(max, base * Math.pow(factor, exponent))
    if (jitter === 0) return Math.round(raw)
    const jitterFactor = 1 + (Math.random() * 2 - 1) * jitter
    return Math.round(Math.min(max, Math.max(0, raw * jitterFactor)))
}

export function buildTerminalWsUrl(options: {
    baseUrl?: string
    token?: string
    sessionId: string
    ticket?: string
}): string {
    const origin = options.baseUrl ? normalizeHubBaseUrl(options.baseUrl) : resolveCoreConfig().hubOrigin
    const base = deriveClientWsUrl(origin, null, '/ws/v1/terminal')
    const separator = base.includes('?') ? '&' : '?'
    const url = `${base}${separator}sessionId=${encodeURIComponent(options.sessionId)}`
    return options.ticket ? wsUrlWithTicket(url, options.ticket) : url
}

/** UTF-8 text → standard padded base64 (no newlines), matching `terminal.input.data`. */
export function encodeTerminalInput(data: string): string {
    const bytes = new TextEncoder().encode(data)
    let binary = ''
    const chunk = 0x8000
    for (let index = 0; index < bytes.length; index += chunk) {
        binary += String.fromCharCode(...bytes.subarray(index, index + chunk))
    }
    return btoa(binary)
}

/** Standard base64 → raw bytes. Throws on malformed base64. */
export function decodeTerminalBase64(data: string): Uint8Array {
    const binary = atob(data)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    return bytes
}

/** One-shot base64 → UTF-8 text (convenience for tests / callers without a stream). */
export function decodeTerminalOutput(data: string): string {
    return new TextDecoder().decode(decodeTerminalBase64(data))
}

function describeClose(event: { code?: number; reason?: string } | undefined): string {
    if (!event) return 'transport closed'
    const code = typeof event.code === 'number' ? event.code : 1006
    if (code === 1006) return 'handshake/connection failed (invalid token or hub unreachable?)'
    return event.reason ? `code ${code}: ${event.reason}` : `code ${code}`
}

function defaultWebSocketFactory(url: string): WebSocketLike {
    if (typeof WebSocket !== 'function') {
        throw new Error('WebSocket is unavailable in this environment')
    }
    return new WebSocket(url) as unknown as WebSocketLike
}

export class CoreTerminalClient {
    private readonly baseUrl: string | undefined
    private readonly terminalIdHint: string | null
    private readonly onEvent: (event: CoreTerminalEvent) => void
    private readonly webSocketFactory: (url: string) => WebSocketLike
    private readonly mintTicket: (path: string, sessionId?: string) => Promise<string | null> | string | null
    private readonly reconnectOptions: Required<CoreTerminalReconnectOptions>
    private readonly now: () => number
    private readonly isHidden: () => boolean

    private token: string
    private sessionId: string
    private disposed = false
    private wantConnected = false
    private paused = false
    private ws: WebSocketLike | null = null
    private generation = 0
    private currentTerminalId: string | null = null
    private openingPending = false
    private lastSize: { cols: number; rows: number } | null = null
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null
    private reconnectAttempt = 0
    private decoder: TextDecoder | null = null

    constructor(options: CoreTerminalClientOptions) {
        this.baseUrl = options.baseUrl
        this.token = options.token
        this.sessionId = options.sessionId
        this.terminalIdHint = options.terminalId ?? null
        this.onEvent = options.onEvent
        this.webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory
        this.mintTicket = options.mintStreamTicket ?? ((path, sessionId) => {
            const origin = this.baseUrl ? normalizeHubBaseUrl(this.baseUrl) : resolveCoreConfig().hubOrigin
            return defaultMintStreamTicket(origin, this.token, path, { sessionId })
        })
        this.reconnectOptions = {
            baseDelayMs: options.reconnect?.baseDelayMs ?? DEFAULT_RECONNECT_BASE_MS,
            factor: options.reconnect?.factor ?? DEFAULT_RECONNECT_FACTOR,
            maxDelayMs: options.reconnect?.maxDelayMs ?? DEFAULT_RECONNECT_MAX_MS,
            jitter: options.reconnect?.jitter ?? DEFAULT_RECONNECT_JITTER
        }
        this.now = options.now ?? (() => Date.now())
        this.isHidden = options.isHidden ?? (() => false)
    }

    get terminalId(): string | null {
        return this.currentTerminalId
    }

    get requestedTerminalId(): string | null {
        return this.terminalIdHint
    }

    /** Transport-level open state (matches Socket.IO `socket.connected`). */
    get isTransportOpen(): boolean {
        return this.ws !== null && this.ws.readyState === WS_READY_OPEN
    }

    get isDisposed(): boolean {
        return this.disposed
    }

    setToken(token: string): void {
        this.token = token
    }

    setSessionId(sessionId: string): void {
        this.sessionId = sessionId
    }

    /** Open (or re-open) a terminal with the requested size. */
    open(cols: number, rows: number): void {
        if (this.disposed) return
        const size = { cols: clampDimension(cols), rows: clampDimension(rows) }
        this.lastSize = size
        this.wantConnected = true
        this.paused = false
        if (this.ws && this.ws.readyState === WS_READY_OPEN) {
            this.sendOpen()
            return
        }
        if (this.ws && this.ws.readyState === WS_READY_CONNECTING) {
            // `onopen` will send terminal.open with the latest lastSize.
            return
        }
        if (this.ws) {
            // A stale closing/closed socket that has not fired onclose yet.
            const stale = this.ws
            this.ws = null
            this.suppressSocketHandlers(stale)
            try {
                stale.close()
            } catch {
                /* ignore */
            }
        }
        this.clearReconnectTimer()
        this.openSocket()
    }

    /** Reconnect immediately (e.g. after the hook refreshed an auth token). */
    reconnectNow(): void {
        if (this.disposed || !this.wantConnected || this.paused) return
        if (this.ws && (this.ws.readyState === WS_READY_OPEN || this.ws.readyState === WS_READY_CONNECTING)) return
        this.clearReconnectTimer()
        this.reconnectAttempt = 0
        this.openSocket()
    }

    /** Send raw terminal input; encoded as UTF-8 → base64. False when not ready. */
    write(data: string): boolean {
        if (!this.ws || this.ws.readyState !== WS_READY_OPEN || !this.currentTerminalId) return false
        let encoded: string
        try {
            encoded = encodeTerminalInput(data)
        } catch {
            return false
        }
        return this.sendFrame({
            method: 'terminal.input',
            params: { terminalId: this.currentTerminalId, data: encoded }
        })
    }

    resize(cols: number, rows: number): void {
        const size = { cols: clampDimension(cols), rows: clampDimension(rows) }
        this.lastSize = size
        if (!this.ws || this.ws.readyState !== WS_READY_OPEN || !this.currentTerminalId) return
        this.sendFrame({
            method: 'terminal.resize',
            params: { terminalId: this.currentTerminalId, cols: size.cols, rows: size.rows }
        })
    }

    /** Pause reconnection while the page is hidden; mirrors the old manager. */
    pause(): void {
        if (this.disposed) return
        this.paused = true
        if (!this.isTransportOpen) {
            this.clearReconnectTimer()
            this.closeSocket(true)
        }
    }

    /** Resume after becoming visible/online. */
    resume(): void {
        if (this.disposed) return
        this.paused = false
        if (!this.wantConnected) return
        if (this.ws && (this.ws.readyState === WS_READY_OPEN || this.ws.readyState === WS_READY_CONNECTING)) return
        this.clearReconnectTimer()
        this.reconnectAttempt = 0
        this.openSocket()
    }

    /** Close the socket + terminal (no events emitted). Idempotent. */
    close(): void {
        this.wantConnected = false
        this.paused = false
        this.clearReconnectTimer()
        this.closeSocket(true)
        this.currentTerminalId = null
        this.openingPending = false
        this.decoder = null
    }

    dispose(): void {
        if (this.disposed) return
        this.disposed = true
        this.close()
    }

    // -----------------------------------------------------------------------
    // Socket lifecycle
    // -----------------------------------------------------------------------

    private emit(event: CoreTerminalEvent): void {
        if (this.disposed) return
        try {
            this.onEvent(event)
        } catch {
            /* consumer errors must never break the transport */
        }
    }

    private clearReconnectTimer(): void {
        if (this.reconnectTimer !== null) {
            clearTimeout(this.reconnectTimer)
            this.reconnectTimer = null
        }
    }

    private openSocket(): void {
        if (this.disposed || !this.wantConnected || this.paused || this.isHidden()) return
        this.clearReconnectTimer()
        const generation = ++this.generation
        try {
            const minted = this.mintTicket('/ws/v1/terminal', this.sessionId)
            if (minted && typeof (minted as Promise<string | null>).then === 'function') {
                void Promise.resolve(minted).then(
                    (ticket) => {
                        if (this.disposed || !this.wantConnected || this.paused || this.isHidden() || generation !== this.generation) return
                        this.connectSocket(generation, ticket)
                    },
                    () => {
                        if (generation !== this.generation) return
                        this.emit({ type: 'connect-error', message: 'WebSocket connection failed' })
                        this.scheduleReconnect()
                    },
                )
                return
            }
            this.connectSocket(generation, typeof minted === 'string' ? minted : null)
        } catch {
            this.emit({ type: 'connect-error', message: 'WebSocket connection failed' })
            this.scheduleReconnect()
        }
    }

    private connectSocket(generation: number, ticket: string | null): void {
        let socket: WebSocketLike
        try {
            const url = buildTerminalWsUrl({
                baseUrl: this.baseUrl,
                sessionId: this.sessionId,
                ticket: ticket ?? undefined,
            })
            socket = this.webSocketFactory(url)
        } catch {
            this.emit({ type: 'connect-error', message: 'WebSocket connection failed' })
            this.scheduleReconnect()
            return
        }
        this.ws = socket

        socket.onopen = () => {
            if (generation !== this.generation || this.disposed) return
            this.reconnectAttempt = 0
            if (this.wantConnected && this.lastSize && !this.paused) this.sendOpen()
        }
        socket.onmessage = (event) => {
            if (generation !== this.generation || this.disposed) return
            const data = event && typeof event === 'object' ? (event as { data?: unknown }).data : undefined
            if (typeof data !== 'string') return
            this.handleFrame(data)
        }
        socket.onerror = () => {
            /* the close handler reports the failure (with the close code) */
        }
        socket.onclose = (event) => {
            if (generation !== this.generation || this.disposed) return
            if (this.ws !== socket) return
            this.ws = null
            const hadTerminal = this.currentTerminalId !== null
            this.currentTerminalId = null
            this.openingPending = false
            this.decoder = null
            this.suppressSocketHandlers(socket)
            if (!this.wantConnected || this.disposed) return
            const reason = describeClose(event)
            if (hadTerminal) {
                this.emit({ type: 'disconnect', reason })
            } else {
                this.emit({ type: 'connect-error', message: reason })
            }
            this.scheduleReconnect()
        }
    }

    private suppressSocketHandlers(socket: WebSocketLike): void {
        try {
            socket.onopen = null
            socket.onmessage = null
            socket.onerror = null
            socket.onclose = null
        } catch {
            /* ignore */
        }
    }

    private closeSocket(sendTerminalClose: boolean): void {
        this.generation += 1
        const socket = this.ws
        this.ws = null
        const terminalId = this.currentTerminalId
        this.currentTerminalId = null
        this.openingPending = false
        this.decoder = null
        if (!socket) return
        if (sendTerminalClose && terminalId && socket.readyState === WS_READY_OPEN) {
            try {
                socket.send(JSON.stringify({ method: 'terminal.close', params: { terminalId } }))
            } catch {
                /* ignore */
            }
        }
        this.suppressSocketHandlers(socket)
        try {
            socket.close()
        } catch {
            /* ignore */
        }
    }

    private scheduleReconnect(): void {
        if (this.disposed || !this.wantConnected || this.paused || this.isHidden()) return
        if (this.reconnectTimer !== null) return
        if (this.reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) return
        const delay = computeTerminalReconnectDelay(this.reconnectAttempt, this.reconnectOptions)
        this.reconnectAttempt += 1
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null
            if (this.disposed || !this.wantConnected || this.paused || this.isHidden()) return
            this.openSocket()
        }, delay)
    }

    private sendFrame(frame: unknown): boolean {
        const socket = this.ws
        if (!socket || socket.readyState !== WS_READY_OPEN) return false
        try {
            socket.send(JSON.stringify(frame))
            return true
        } catch {
            return false
        }
    }

    private sendOpen(): void {
        if (!this.lastSize || !this.ws || this.ws.readyState !== WS_READY_OPEN) return
        this.currentTerminalId = null
        this.openingPending = true
        this.decoder = this.createDecoder()
        this.emit({ type: 'opening', cols: this.lastSize.cols, rows: this.lastSize.rows })
        this.sendFrame({
            method: 'terminal.open',
            params: {
                sessionId: this.sessionId,
                cols: this.lastSize.cols,
                rows: this.lastSize.rows,
                // Come back to the terminal this page left on the session if
                // the hub still holds it; what it missed follows the `ready`.
                reattach: true
            }
        })
    }

    private createDecoder(): TextDecoder | null {
        try {
            return typeof TextDecoder === 'function' ? new TextDecoder() : null
        } catch {
            return null
        }
    }

    // -----------------------------------------------------------------------
    // Inbound frames
    // -----------------------------------------------------------------------

    private handleFrame(text: string): void {
        let parsed: unknown
        try {
            parsed = JSON.parse(text)
        } catch {
            return
        }
        if (!isRecord(parsed)) return
        const method = typeof parsed.method === 'string' ? parsed.method : null
        if (!method) return
        const params = isRecord(parsed.params) ? parsed.params : {}

        switch (method) {
            case 'terminal.opened': {
                const terminalId = nonEmptyString(params.terminalId)
                if (!terminalId) return
                this.currentTerminalId = terminalId
                this.openingPending = false
                this.decoder = this.createDecoder()
                this.reconnectAttempt = 0
                this.emit({
                    type: 'ready',
                    terminalId,
                    cols: finiteNumber(params.cols) ?? this.lastSize?.cols ?? 0,
                    rows: finiteNumber(params.rows) ?? this.lastSize?.rows ?? 0,
                    shell: nonEmptyString(params.shell),
                    reattached: params.reattached === true
                })
                // What the page still showed is from before the drop; the
                // replay that follows is that and what came since.
                if (params.reattached === true) {
                    this.emit({ type: 'output', terminalId, data: RESET_SCREEN })
                }
                return
            }
            case 'terminal.output': {
                const terminalId = nonEmptyString(params.terminalId)
                if (!terminalId || !this.currentTerminalId || terminalId !== this.currentTerminalId) return
                if (typeof params.data !== 'string' || params.data.length === 0) return
                const data = this.decodeOutput(params.data)
                if (data.length === 0) return
                this.emit({ type: 'output', terminalId, data })
                return
            }
            case 'terminal.exit': {
                const terminalId = nonEmptyString(params.terminalId)
                if (!terminalId) return
                if (this.currentTerminalId && terminalId !== this.currentTerminalId) return
                this.currentTerminalId = null
                this.openingPending = false
                this.decoder = null
                const code = finiteNumber(params.exitCode)
                const signal = nonEmptyString(params.signal)
                this.emit({ type: 'exit', terminalId, code: code === null ? null : Math.trunc(code), signal })
                return
            }
            case 'terminal.error': {
                const terminalId = nonEmptyString(params.terminalId)
                if (terminalId) {
                    if (this.currentTerminalId && terminalId !== this.currentTerminalId) return
                    if (!this.currentTerminalId && !this.openingPending) return
                }
                const code = nonEmptyString(params.code)
                const message = nonEmptyString(params.message) ?? code ?? 'Terminal error'
                this.openingPending = false
                if (terminalId && this.currentTerminalId === terminalId && isTerminalGoneError(code)) {
                    this.currentTerminalId = null
                    this.decoder = null
                }
                this.emit({ type: 'error', terminalId, code, message })
                return
            }
            default:
                // RPC responses (`id`/`result`/`error`) or unknown notifications
                // are ignored; the terminal channel is notification-driven here.
                return
        }
    }

    private decodeOutput(base64: string): string {
        try {
            const bytes = decodeTerminalBase64(base64)
            if (!this.decoder) this.decoder = this.createDecoder()
            if (this.decoder) return this.decoder.decode(bytes, { stream: true })
            return new TextDecoder().decode(bytes)
        } catch {
            return ''
        }
    }

    // Expose clock for tests that override `now` (kept for parity / future idle logic).
    protected nowMs(): number {
        return this.now()
    }
}

function isTerminalGoneError(code: string | null): boolean {
    return code === 'terminal_not_found'
        || code === 'terminal_failed'
        || code === 'session_not_found'
        || code === 'runner_unavailable'
        || code === 'terminal_exists'
        || code === 'too_many_terminals'
}

export function createCoreTerminalClient(options: CoreTerminalClientOptions): CoreTerminalClient {
    return new CoreTerminalClient(options)
}
