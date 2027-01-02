/**
 * Test doubles for `web/src/core-bridge/*.test.ts` only. Never imported by
 * production code. No real wasm, no network.
 */

import type { FetchLike } from '@/core/transport'
import type { WebSocketLike } from '../index'

// ---------------------------------------------------------------------------
// Fake WebSocket
// ---------------------------------------------------------------------------

export class FakeWebSocket implements WebSocketLike {
    readyState = 0
    onopen: (() => void) | null = null
    onmessage: ((event: { data: unknown }) => void) | null = null
    onerror: (() => void) | null = null
    onclose: ((event: { code?: number; reason?: string }) => void) | null = null
    sent: string[] = []
    closeCalls = 0

    constructor(readonly url: string) {}

    send(data: string): void {
        this.sent.push(data)
    }

    close(_code?: number, _reason?: string): void {
        this.closeCalls += 1
        this.readyState = 3
    }

    /** Test driver: transition to OPEN and fire onopen. */
    open(): void {
        this.readyState = 1
        this.onopen?.()
    }

    /** Test driver: deliver a JSON frame (object or raw string) as a message. */
    receive(frame: unknown): void {
        const data = typeof frame === 'string' ? frame : JSON.stringify(frame)
        this.onmessage?.({ data })
    }

    /** Test driver: server/network closed the socket. */
    serverClose(code = 1006, reason = ''): void {
        this.readyState = 3
        this.onclose?.({ code, reason })
    }

    fail(): void {
        this.onerror?.()
    }

    frames(): Array<Record<string, unknown>> {
        return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>)
    }

    framesByMethod(method: string): Array<Record<string, unknown>> {
        return this.frames().filter((frame) => frame.method === method)
    }
}

export interface FakeWebSocketHarness {
    sockets: FakeWebSocket[]
    factory: (url: string) => WebSocketLike
}

export function createFakeWebSocketFactory(): FakeWebSocketHarness {
    const sockets: FakeWebSocket[] = []
    const factory = (url: string): WebSocketLike => {
        const socket = new FakeWebSocket(url)
        sockets.push(socket)
        return socket
    }
    return { sockets, factory }
}

// ---------------------------------------------------------------------------
// Fake fetch / Response
// ---------------------------------------------------------------------------

export interface RecordedRequest {
    url: string
    method: string
    path: string
    query: Record<string, string>
    headers: Record<string, string>
    bodyText: string | undefined
    body: unknown
}

export interface FakeHttpResult {
    status?: number
    statusText?: string
    body?: unknown
    /** Response headers (e.g. `etag`). */
    headers?: Record<string, string>
    /** Raw text body (takes precedence over `body`). */
    text?: string
    /** If present, the fetch call rejects with this error. */
    throw?: unknown
}

export type FakeHttpHandler = (request: RecordedRequest) => FakeHttpResult | Promise<FakeHttpResult>

export function fakeResponse(
    status: number,
    statusText: string,
    bodyText: string,
    headers: Record<string, string> = {}
): Response {
    const lower: Record<string, string> = {}
    for (const [key, value] of Object.entries(headers)) lower[key.toLowerCase()] = value
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText,
        headers: {
            get(name: string) {
                return lower[name.toLowerCase()] ?? null
            }
        },
        async text() {
            return bodyText
        },
        async json() {
            if (!bodyText) throw new SyntaxError('Unexpected end of JSON input')
            return JSON.parse(bodyText) as unknown
        }
    } as unknown as Response
}

export function jsonResponse(body: unknown, status = 200, statusText = 'OK'): Response {
    return fakeResponse(status, statusText, JSON.stringify(body))
}

export interface FetchRecorder {
    requests: RecordedRequest[]
    fetchImpl: FetchLike
}

export function createFetchRecorder(handler: FakeHttpHandler): FetchRecorder {
    const requests: RecordedRequest[] = []
    const fetchImpl: FetchLike = async (input, init) => {
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        const parsed = new URL(rawUrl)
        const query: Record<string, string> = {}
        parsed.searchParams.forEach((value, key) => {
            query[key] = value
        })
        const headerRecord: Record<string, string> = {}
        if (init?.headers) {
            if (init.headers instanceof Headers) {
                init.headers.forEach((value, key) => {
                    headerRecord[key.toLowerCase()] = value
                })
            } else if (Array.isArray(init.headers)) {
                for (const [key, value] of init.headers) headerRecord[key.toLowerCase()] = value
            } else {
                for (const [key, value] of Object.entries(init.headers)) headerRecord[key.toLowerCase()] = String(value)
            }
        }
        const bodyText = typeof init?.body === 'string' ? init.body : undefined
        let body: unknown
        if (bodyText !== undefined) {
            try {
                body = JSON.parse(bodyText)
            } catch {
                body = bodyText
            }
        }
        const recorded: RecordedRequest = {
            url: rawUrl,
            method: (init?.method ?? 'GET').toUpperCase(),
            path: parsed.pathname,
            query,
            headers: headerRecord,
            bodyText,
            body
        }
        requests.push(recorded)
        const result = await handler(recorded)
        if (result.throw !== undefined) throw result.throw
        const status = result.status ?? 200
        const statusText = result.statusText ?? (status === 200 ? 'OK' : '')
        if (result.text !== undefined) return fakeResponse(status, statusText, result.text, result.headers)
        if (result.body === undefined) return fakeResponse(status, statusText, '', result.headers)
        return fakeResponse(status, statusText, JSON.stringify(result.body), result.headers)
    }
    return { requests, fetchImpl }
}

/** Poll a condition across macrotasks (fake-timer-free). */
export async function waitUntil(predicate: () => boolean, tries: number = 100): Promise<void> {
    for (let i = 0; i < tries; i += 1) {
        if (predicate()) return
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
    throw new Error('waitUntil: condition not met')
}

/** Flush microtasks (for queueMicrotask-based listener dispatch). */
export async function flushMicrotasks(times: number = 5): Promise<void> {
    for (let i = 0; i < times; i += 1) await Promise.resolve()
}
// ---------------------------------------------------------------------------
// Memory storage (config/auth/facade tests)
// ---------------------------------------------------------------------------

export interface MemoryStorage {
    map: Map<string, string>
    getItem(key: string): string | null
    setItem(key: string, value: string): void
    removeItem(key: string): void
    clear(): void
}

export function createMemoryStorage(initial: Record<string, string> = {}): MemoryStorage {
    const map = new Map<string, string>(Object.entries(initial))
    return {
        map,
        getItem(key) { return map.has(key) ? map.get(key)! : null },
        setItem(key, value) { map.set(key, value) },
        removeItem(key) { map.delete(key) },
        clear() { map.clear() }
    }
}
