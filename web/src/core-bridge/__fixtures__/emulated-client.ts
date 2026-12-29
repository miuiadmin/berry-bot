/**
 * In-memory stand-in for `BerryClientWasm` (`ClientHandle`) used by the
 * core-bridge tests. It speaks the real client's contract: `connectWs*`
 * creates a socket that the test drives (open / receive hub frames), REST
 * methods go through the injected `fetchImpl` (the tests' fake hub), and the
 * registered listener receives the same notification kinds the wasm client
 * sends (`connected`, `disconnected`, `event`, `state_changes`,
 * `sessions_changed`, `bots_changed`, `scope_subscribed`, `error`).
 */

import type { ClientHandle } from '../wasm'
import type { FetchLike } from '../transport'
import type { StateChange } from '../index'
import { FakeWebSocket } from './test-doubles'
import type { RecordedRequest } from './test-doubles'

export interface EmulatedClientOptions {
    hubBaseUrl: string
    token: string
    fetchImpl: FetchLike
    /** SessionView JSON objects returned by `sessionViewJsonSync` (shared, mutable by tests). */
    views?: Record<string, unknown>
    /** State changes a live `hub.event` frame produced (given the frame JSON). */
    changesByFrame?: (frameJson: string) => StateChange[]
    /** Changes reported by a snapshot sync (reset + snapshot overlay). */
    snapshotChanges?: StateChange[]
    /** Hook after a snapshot was fetched: return an alternative outcome object. */
    snapshotOutcome?: (
        sessionId: string,
        snapshot: Record<string, unknown>,
        request: RecordedRequest
    ) => Record<string, unknown> | undefined
    /** Share one socket list across clients created for the same test. */
    sockets?: EmulatedSocket[]
    /** Override a REST call's response (JSON) — keyed by `METHOD path`. */
    restOverride?: (
        method: string,
        path: string,
        request: RecordedRequest
    ) => { status?: number; body?: unknown; text?: string; headers?: Record<string, string> } | undefined
}

export class EmulatedSocket extends FakeWebSocket {
    helloId: string | null = null
    private readonly onFrame: (frame: Record<string, unknown>) => void
    private readonly onOpen: () => void
    private readonly onClose: (info: { code: number; reason: string }) => void

    constructor(
        url: string,
        handlers: {
            onFrame: (frame: Record<string, unknown>) => void
            onOpen: () => void
            onClose: (info: { code: number; reason: string }) => void
        }
    ) {
        super(url)
        this.onFrame = handlers.onFrame
        this.onOpen = handlers.onOpen
        this.onClose = handlers.onClose
    }

    /** Test driver: open the socket; the client sends `client.hello`. */
    open(): void {
        if (this.readyState === 1) return
        super.open()
        this.helloId = `hello-${this.helloSeq()}`
        this.record({
            id: this.helloId,
            method: 'client.hello',
            params: {
                protocolVersion: 1,
                apiVersion: 1,
                clientKind: 'client',
                clientVersion: 'test-client',
                capabilities: { agents: true, streaming: true, goal: true, workflow: true, background: true }
            }
        })
        this.onOpen()
    }

    private helloSeq(): number {
        EmulatedSocket.seq += 1
        return EmulatedSocket.seq
    }

    private static seq = 0

    /** Record an outgoing frame on this socket (what the client sent). */
    record(frame: Record<string, unknown>): void {
        this.sent.push(JSON.stringify(frame))
    }

    receive(frame: unknown): void {
        const parsed = typeof frame === 'string' ? (JSON.parse(frame) as unknown) : frame
        if (parsed && typeof parsed === 'object') this.onFrame(parsed as Record<string, unknown>)
    }

    serverClose(code = 1006, reason = ''): void {
        super.serverClose(code, reason)
        this.onClose({ code, reason })
    }
}

export interface EmulatedClientHarness {
    client: ClientHandle
    sockets: EmulatedSocket[]
    views: Record<string, unknown>
    subscribed: Set<string>
    calls: Array<{ fn: string; args: unknown[] }>
    /** Emit one client notification to the registered listener. */
    emit(kind: string, payload: unknown): void
    /** Emit a `hub.event`-equivalent notification for `sessionId`. */
    emitEvent(sessionId: string, event: Record<string, unknown>, changes?: StateChange[]): void
    /** Current (last created) socket, if any. */
    socket(): EmulatedSocket | null
}

export function createEmulatedClient(options: EmulatedClientOptions): EmulatedClientHarness {
    const sockets: EmulatedSocket[] = options.sockets ?? []
    const views = options.views ?? {}
    const subscribed = new Set<string>()
    const calls: Array<{ fn: string; args: unknown[] }> = []
    let listener: ((kind: string, payloadJson: string) => void) | null = null
    let current: EmulatedSocket | null = null
    let wantConnected = false
    let pendingVisibility: boolean | null = null
    let pendingScope: { namespace: string | null } | null = null
    let frameSeq = 0

    const recordCall = (fn: string, args: unknown[]): void => {
        calls.push({ fn, args })
    }

    const emit = (kind: string, payload: unknown): void => {
        const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
        listener?.(kind, text)
    }

    const nextId = (prefix: string): string => {
        frameSeq += 1
        return `${prefix}-${frameSeq}`
    }

    const hubUrl = (path: string, query?: Record<string, string | number | undefined | null>): string => {
        const url = new URL(options.hubBaseUrl.replace(/\/+$/, '') + path)
        for (const [key, value] of Object.entries(query ?? {})) {
            if (value !== undefined && value !== null) url.searchParams.set(key, String(value))
        }
        return url.href
    }

    const restCall = async (
        method: string,
        path: string,
        opts: {
            query?: Record<string, string | number | undefined | null>
            body?: unknown
            headers?: Record<string, string>
        } = {}
    ): Promise<{ status: number; etag: string | null; text: string }> => {
        const headers: Record<string, string> = {
            Authorization: `Bearer ${options.token}`,
            ...(opts.headers ?? {})
        }
        if (opts.body !== undefined) headers['Content-Type'] = 'application/json'
        const init: RequestInit = {
            method,
            headers,
            ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {})
        }
        const url = hubUrl(path, opts.query)
        const response = await options.fetchImpl(url, init)
        const text = await response.text()
        const etagHolder = (response as unknown as { headers?: { get?: (name: string) => string | null } }).headers
        const etag = etagHolder && typeof etagHolder.get === 'function' ? etagHolder.get('etag') : null
        if ((response.status < 200 || response.status >= 300) && response.status !== 304) {
            let code: string | undefined
            let message = text
            try {
                const env = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } }
                if (env && typeof env.error === 'object' && env.error !== null) {
                    if (typeof env.error.code === 'string' && env.error.code.length > 0) code = env.error.code
                    if (typeof env.error.message === 'string') message = env.error.message
                }
            } catch {
                /* plain text body */
            }
            const err = new Error(message || `HTTP ${response.status}`) as Error & { status?: number; code?: string }
            err.status = response.status
            if (code) err.code = code
            throw err
        }
        return { status: response.status, etag, text }
    }

    const restJson = async (
        method: string,
        path: string,
        opts: {
            query?: Record<string, string | number | undefined | null>
            body?: unknown
            headers?: Record<string, string>
        } = {}
    ): Promise<Record<string, unknown>> => {
        const override = options.restOverride?.(method, path, {
            url: hubUrl(path, opts.query),
            method,
            path,
            query: {},
            headers: {},
            bodyText: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
            body: opts.body
        })
        if (override) {
            if ((override.status ?? 200) >= 400) {
                const err = new Error(`HTTP ${override.status ?? 500}`) as Error & { status?: number }
                err.status = override.status
                throw err
            }
            return (override.body ?? {}) as Record<string, unknown>
        }
        const res = await restCall(method, path, opts)
        if (!res.text) return {}
        const parsed = JSON.parse(res.text) as unknown
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
    }

    let autoResyncRunning = false
    const autoResync = async (sessionId: string, _reason: string): Promise<void> => {
        if (!subscribed.has(sessionId) || autoResyncRunning) return
        autoResyncRunning = true
        try {
            const outcome = JSON.parse(await client.syncFromSnapshotOutcome(sessionId, null)) as { cursor?: unknown }
            const after = outcome.cursor ? JSON.stringify(outcome.cursor) : null
            await client.openSession(sessionId, after)
        } catch {
            /* recorded as error by callers via notifications */
        } finally {
            autoResyncRunning = false
        }
    }

    const handleFrame = (socket: EmulatedSocket, frame: Record<string, unknown>): void => {
        const method = typeof frame.method === 'string' ? frame.method : null
        if (method === null && frame.id !== undefined) {
            if (frame.id === socket.helloId && frame.result && typeof frame.result === 'object') {
                const result = frame.result as Record<string, unknown>
                emit('connected', {
                    type: 'connected',
                    hubVersion: typeof result.hubVersion === 'string' ? result.hubVersion : 'hub-test',
                    protocolVersion: typeof result.protocolVersion === 'number' ? result.protocolVersion : 1,
                    apiVersion: typeof result.apiVersion === 'number' ? result.apiVersion : 1
                })
                return
            }
            if (frame.error && typeof frame.error === 'object') {
                const err = frame.error as { code?: unknown; message?: unknown }
                emit('error', {
                    type: 'error',
                    message: `${String(err.code ?? 'error')}: ${String(err.message ?? '')}`
                })
            }
            return
        }
        const params = (frame.params && typeof frame.params === 'object' ? frame.params : {}) as Record<string, unknown>
        switch (method) {
            case 'hub.welcome':
                emit('connected', {
                    type: 'connected',
                    hubVersion: typeof params.hubVersion === 'string' ? params.hubVersion : 'hub-test',
                    protocolVersion: typeof params.protocolVersion === 'number' ? params.protocolVersion : 1,
                    apiVersion: typeof params.apiVersion === 'number' ? params.apiVersion : 1
                })
                return
            case 'hub.subscribed': {
                if (params.scope === 'namespace') {
                    emit('scope_subscribed', {
                        type: 'scope_subscribed',
                        namespace: typeof params.namespace === 'string' ? params.namespace : null
                    })
                } else {
                    emit('hub_frame', { type: 'hub_frame', frame: { Subscribed: params } })
                }
                return
            }
            case 'hub.event': {
                const event = (params.event && typeof params.event === 'object' ? params.event : {}) as Record<string, unknown>
                const sessionId = typeof params.sessionId === 'string'
                    ? params.sessionId
                    : (typeof event.sessionId === 'string' ? event.sessionId : '')
                const changes = options.changesByFrame?.(JSON.stringify(frame)) ?? []
                emit('event', { type: 'event', sessionId, event, changes })
                return
            }
            case 'hub.snapshot-required':
            case 'hub.event-gap': {
                const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
                if (sessionId) void autoResync(sessionId, method)
                return
            }
            case 'hub.error': {
                emit('error', {
                    type: 'error',
                    message: `${String(params.code ?? 'error')}: ${String(params.message ?? '')}`
                })
                return
            }
            case 'hub.sessions.changed':
                emit('sessions_changed', {
                    type: 'sessions_changed',
                    sessions: Array.isArray(params.sessions) ? params.sessions : []
                })
                return
            case 'hub.bots.changed':
                emit('bots_changed', {
                    type: 'bots_changed',
                    changes: Array.isArray(params.changes) ? params.changes : []
                })
                return
            case 'hub.pong':
                return
            default:
                emit('hub_frame', { type: 'hub_frame', frame: { Other: frame } })
        }
    }

    const openSocket = (): EmulatedSocket => {
        const base = `${options.hubBaseUrl.replace(/^http/, 'ws').replace(/\/+$/, '')}/ws/v1/client`
        const url = `${base}?token=${encodeURIComponent(options.token)}`
        const socket = new EmulatedSocket(url, {
            onFrame: (frame) => {
                if (current === socket) handleFrame(socket, frame)
            },
            onOpen: () => {
                // Connection-scoped notifications the client re-sends after hello.
                if (pendingScope) {
                    socket.record({
                        method: 'client.subscribe',
                        params: { scope: 'namespace', ...(pendingScope.namespace ? { namespace: pendingScope.namespace } : {}) }
                    })
                }
                if (pendingVisibility !== null) {
                    socket.record({ method: 'client.visibility', params: { visible: pendingVisibility } })
                }
                // Like the real client: re-subscribe remembered sessions.
                for (const sessionId of subscribed) {
                    socket.record({ id: nextId('sub'), method: 'client.subscribe', params: { sessionId } })
                }
            },
            onClose: (info) => {
                if (current !== socket) return
                const message = info.code === 1006
                    ? 'ws connection failed'
                    : `ws closed: code ${info.code}${info.reason ? `: ${info.reason}` : ''}`
                emit('disconnected', { type: 'disconnected', message })
                if (wantConnected) {
                    // Emulate the supervisor: reconnect on the next macrotask.
                    setTimeout(() => {
                        if (!wantConnected || current !== socket) return
                        const next = openSocket()
                        current = next
                    }, 0)
                }
            }
        })
        sockets.push(socket)
        current = socket
        return socket
    }

    const requireSocket = (): EmulatedSocket => {
        if (!current) throw new Error('not connected')
        return current
    }

    const client: ClientHandle = {
        setListener(next) {
            recordCall('setListener', [next])
            listener = next
        },
        clearListener() {
            recordCall('clearListener', [])
            listener = null
        },
        free() {
            recordCall('free', [])
        },
        async connectWsPersistent() {
            recordCall('connectWsPersistent', [])
            wantConnected = true
            openSocket()
        },
        async connectWsWithReconnect() {
            recordCall('connectWsWithReconnect', [])
            wantConnected = true
            openSocket()
        },
        async connectWs() {
            recordCall('connectWs', [])
            wantConnected = true
            openSocket()
        },
        async disconnectWs() {
            recordCall('disconnectWs', [])
            wantConnected = false
            if (current && current.readyState === 1) {
                current.serverClose(1000, 'client')
                current = null
            }
            emit('disconnected', { type: 'disconnected', message: 'disconnected' })
        },
        async shutdown() {
            recordCall('shutdown', [])
            wantConnected = false
            if (current && current.readyState === 1) current.serverClose(1000, 'shutdown')
            current = null
        },
        async loadPersistedState() {
            recordCall('loadPersistedState', [])
            return false
        },
        async savePersistedState() {
            recordCall('savePersistedState', [])
        },
        async openSession(sessionId, afterJson) {
            recordCall('openSession', [sessionId, afterJson])
            const socket = requireSocket()
            subscribed.add(sessionId)
            const after = typeof afterJson === 'string' && afterJson.length > 0 ? JSON.parse(afterJson) : null
            const id = nextId('sub')
            socket.record({
                id,
                method: 'client.subscribe',
                params: after ? { sessionId, after } : { sessionId }
            })
            return id
        },
        async wsSubscribe(sessionId, afterJson) {
            recordCall('wsSubscribe', [sessionId, afterJson])
            return await client.openSession(sessionId, afterJson)
        },
        async wsUnsubscribe(sessionId) {
            recordCall('wsUnsubscribe', [sessionId])
            subscribed.delete(sessionId)
            const socket = requireSocket()
            const id = nextId('unsub')
            socket.record({ id, method: 'client.unsubscribe', params: { sessionId } })
            return id
        },
        async wsPing() {
            recordCall('wsPing', [])
            const socket = requireSocket()
            const id = nextId('ping')
            socket.record({ id, method: 'client.ping', params: {} })
            return id
        },
        async wsSendNotification(method, paramsJson) {
            recordCall('wsSendNotification', [method, paramsJson])
            const socket = requireSocket()
            socket.record({ method, params: JSON.parse(paramsJson) })
        },
        async subscribeNamespace(namespace) {
            recordCall('subscribeNamespace', [namespace])
            pendingScope = { namespace: namespace ?? null }
            if (current && current.readyState === 1) {
                current.record({
                    method: 'client.subscribe',
                    params: { scope: 'namespace', ...(namespace ? { namespace } : {}) }
                })
            }
        },
        async unsubscribeNamespace() {
            recordCall('unsubscribeNamespace', [])
            pendingScope = null
            if (current && current.readyState === 1) {
                current.record({ method: 'client.unsubscribe', params: { scope: 'namespace' } })
            }
        },
        async setVisibility(visible) {
            recordCall('setVisibility', [visible])
            pendingVisibility = visible
            if (current && current.readyState === 1) {
                current.record({ method: 'client.visibility', params: { visible } })
            }
        },
        async listSessionsFiltered(queryJson) {
            recordCall('listSessionsFiltered', [queryJson])
            const query = JSON.parse(queryJson) as {
                limit?: number
                namespace?: string
                archived?: string
                pinned?: string
                ifNoneMatch?: string
            }
            const headers: Record<string, string> = {}
            if (query.ifNoneMatch) headers['If-None-Match'] = query.ifNoneMatch
            const res = await restCall('GET', '/api/v1/sessions', {
                query: {
                    limit: query.limit,
                    namespace: query.namespace,
                    archived: query.archived,
                    pinned: query.pinned
                },
                headers
            })
            if (res.status === 304) {
                return JSON.stringify({ notModified: true, etag: res.etag, data: null })
            }
            return JSON.stringify({
                notModified: false,
                etag: res.etag,
                data: res.text ? JSON.parse(res.text) : null
            })
        },
        async syncFromSnapshotOutcome(sessionId, limit) {
            recordCall('syncFromSnapshotOutcome', [sessionId, limit])
            const path = `/api/v1/sessions/${encodeURIComponent(sessionId)}/snapshot`
            const res = await restCall('GET', path, { query: limit !== null && limit !== undefined ? { limit } : {} })
            const snapshot = res.text ? (JSON.parse(res.text) as Record<string, unknown>) : {}
            const snapshotSession = snapshot.session as Record<string, unknown> | null | undefined
            const actualId = snapshotSession && typeof snapshotSession.id === 'string' ? snapshotSession.id : undefined
            if (actualId !== sessionId) {
                const err = new Error(
                    actualId === undefined
                        ? 'snapshot session mismatch: session id missing'
                        : `snapshot session mismatch: expected ${sessionId}, got ${actualId}`
                ) as Error & { status?: number }
                err.status = 0
                throw err
            }
            const overridden = options.snapshotOutcome?.(sessionId, snapshot, {
                url: hubUrl(path),
                method: 'GET',
                path,
                query: {},
                headers: {},
                bodyText: undefined,
                body: undefined
            })
            let outcome: Record<string, unknown>
            if (overridden) {
                outcome = overridden
            } else {
                const recentEvents = Array.isArray(snapshot.recentEvents) ? snapshot.recentEvents : []
                const changes = options.snapshotChanges ?? []
                outcome = {
                    session: snapshot.session,
                    cursor: snapshot.cursor,
                    recentEvents,
                    state: snapshot.state ?? null,
                    changes,
                    applied: recentEvents.length
                }
            }
            if (Array.isArray(outcome.changes) && outcome.changes.length > 0) {
                emit('state_changes', outcome.changes)
            }
            return JSON.stringify(outcome)
        },
        async sendPromptWith(sessionId, prompt, clientMessageId, commandId, attachmentsJson) {
            recordCall('sendPromptWith', [sessionId, prompt, clientMessageId, commandId, attachmentsJson])
            const body: Record<string, unknown> = { prompt }
            if (clientMessageId) body.clientMessageId = clientMessageId
            if (commandId) body.commandId = commandId
            if (attachmentsJson) {
                const attachments = JSON.parse(attachmentsJson) as unknown
                if (Array.isArray(attachments) && attachments.length > 0) body.attachments = attachments
            }
            const cmd = await restJson('POST', `/api/v1/sessions/${encodeURIComponent(sessionId)}/prompt`, { body })
            const changes: StateChange[] = clientMessageId
                ? [{ type: 'user_message', sessionId, itemId: clientMessageId, text: prompt }]
                : []
            if (changes.length > 0) emit('state_changes', changes)
            return JSON.stringify({
                commandId: typeof cmd.commandId === 'string' ? cmd.commandId : '',
                state: typeof cmd.state === 'string' ? cmd.state : 'unknown',
                error: cmd.error ?? null,
                clientMessageId: clientMessageId ?? null
            })
        },
        async cancel(sessionId, reason) {
            recordCall('cancel', [sessionId, reason])
            const body: Record<string, unknown> = {}
            if (typeof reason === 'string' && reason.length > 0) body.reason = reason
            const cmd = await restJson('POST', `/api/v1/sessions/${encodeURIComponent(sessionId)}/cancel`, { body })
            return JSON.stringify(cmd)
        },
        async respondPermission(sessionId, requestId, optionId, payloadJson, commandId) {
            recordCall('respondPermission', [sessionId, requestId, optionId, payloadJson, commandId])
            const body: Record<string, unknown> = {}
            if (commandId) body.commandId = commandId
            if (optionId !== undefined) body.optionId = optionId
            if (payloadJson !== null && payloadJson !== undefined) {
                body.payload = JSON.parse(payloadJson) as unknown
            }
            const cmd = await restJson(
                'POST',
                `/api/v1/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}`,
                { body }
            )
            return JSON.stringify(cmd)
        },
        async respondQuestion(sessionId, requestId, answersJson, commandId) {
            recordCall('respondQuestion', [sessionId, requestId, answersJson, commandId])
            const body: Record<string, unknown> = {
                answers: answersJson === null || answersJson === undefined ? null : JSON.parse(answersJson) as unknown
            }
            if (commandId) body.commandId = commandId
            const cmd = await restJson(
                'POST',
                `/api/v1/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(requestId)}`,
                { body }
            )
            return JSON.stringify(cmd)
        },
        async retryPrompt(clientMessageId) {
            recordCall('retryPrompt', [clientMessageId])
            return JSON.stringify({ commandId: '', state: 'unknown', error: null, clientMessageId })
        },
        async retryOutbox() {
            recordCall('retryOutbox', [])
            return JSON.stringify({ attempted: 0, delivered: [], failed: [] })
        },
        sessionViewJsonSync(sessionId) {
            recordCall('sessionViewJsonSync', [sessionId])
            if (!Object.prototype.hasOwnProperty.call(views, sessionId)) return null
            return JSON.stringify(views[sessionId])
        },
        snapshotJsonSync() {
            recordCall('snapshotJsonSync', [])
            return JSON.stringify({ connection: { status: 'disconnected' }, sessions: Object.values(views) })
        },
        outboxJson() {
            return '[]'
        },
        async applyEventJson(eventJson) {
            recordCall('applyEventJson', [eventJson])
            return '[]'
        }
    }

    return {
        client,
        sockets,
        views,
        subscribed,
        calls,
        emit,
        emitEvent(sessionId, event, changes = []) {
            emit('event', { type: 'event', sessionId, event, changes })
        },
        socket() {
            return current
        }
    }
}
