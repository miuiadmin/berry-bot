import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    buildTerminalWsUrl,
    computeTerminalReconnectDelay,
    createCoreTerminalClient,
    decodeTerminalBase64,
    decodeTerminalOutput,
    encodeTerminalInput,
    type CoreTerminalEvent
} from './terminal'
import { createFakeWebSocketFactory, FakeWebSocket } from '@/core-bridge/__fixtures__/test-doubles'

function utf8Base64(text: string): string {
    const bytes = new TextEncoder().encode(text)
    let binary = ''
    for (const byte of bytes) binary += String.fromCharCode(byte)
    return btoa(binary)
}

function bytesBase64(bytes: Uint8Array): string {
    let binary = ''
    for (const byte of bytes) binary += String.fromCharCode(byte)
    return btoa(binary)
}

function setupClient(overrides: Partial<Parameters<typeof createCoreTerminalClient>[0]> = {}) {
    const ws = createFakeWebSocketFactory()
    const events: CoreTerminalEvent[] = []
    const client = createCoreTerminalClient({
        baseUrl: 'https://hub.test',
        token: 'tok-secret',
        sessionId: 's1',
        terminalId: 'term-legacy-1',
        onEvent: (event) => events.push(event),
        webSocketFactory: ws.factory,
        mintStreamTicket: () => 'ticket-stub',
        reconnect: { baseDelayMs: 1_000, factor: 2, maxDelayMs: 30_000, jitter: 0 },
        ...overrides
    })
    return { client, ws, events }
}

function openedFrame(terminalId: string, cols = 80, rows = 24): Record<string, unknown> {
    return { method: 'terminal.opened', params: { terminalId, sessionId: 's1', cols, rows, shell: null } }
}

afterEach(() => {
    vi.useRealTimers()
})

describe('terminal base64 / URL helpers', () => {
    it('builds /ws/v1/terminal URLs with sessionId and optional stream ticket (no token query)', () => {
        expect(buildTerminalWsUrl({ baseUrl: 'https://hub.test', token: 'tok a/b', sessionId: 's 1' }))
            .toBe('wss://hub.test/ws/v1/terminal?sessionId=s%201')
        expect(buildTerminalWsUrl({ baseUrl: 'http://127.0.0.1:8787', sessionId: 's1', ticket: 'tk a/b' }))
            .toBe('ws://127.0.0.1:8787/ws/v1/terminal?sessionId=s1&ticket=tk%20a%2Fb')
    })

    it('round-trips UTF-8 input/output base64 (emoji + CJK)', () => {
        const text = 'ls 😀 你好\r\n'
        const encoded = encodeTerminalInput(text)
        expect(encoded).toBe(utf8Base64(text))
        expect(decodeTerminalOutput(encoded)).toBe(text)
        expect(Array.from(decodeTerminalBase64(encoded))).toEqual(Array.from(new TextEncoder().encode(text)))
    })

    it('computes bounded exponential terminal reconnect delays', () => {
        expect(computeTerminalReconnectDelay(0, { baseDelayMs: 1_000, factor: 2, maxDelayMs: 30_000, jitter: 0 })).toBe(1_000)
        expect(computeTerminalReconnectDelay(2, { baseDelayMs: 1_000, factor: 2, maxDelayMs: 30_000, jitter: 0 })).toBe(4_000)
        expect(computeTerminalReconnectDelay(20, { baseDelayMs: 1_000, factor: 2, maxDelayMs: 30_000, jitter: 0 })).toBe(30_000)
    })
})

describe('CoreTerminalClient — new protocol mapping', () => {
    it('opens, decodes streaming output, encodes input, resizes and reports exit', () => {
        const { client, ws, events } = setupClient()
        client.open(80, 24)
        expect(ws.sockets).toHaveLength(1)
        const socket = ws.sockets[0]!
        expect(socket.url).toBe('wss://hub.test/ws/v1/terminal?sessionId=s1&ticket=ticket-stub')

        socket.open()
        expect(socket.framesByMethod('terminal.open')).toEqual([
            { method: 'terminal.open', params: { sessionId: 's1', cols: 80, rows: 24, reattach: true } }
        ])
        expect(events).toEqual([{ type: 'opening', cols: 80, rows: 24 }])

        socket.receive(openedFrame('term_srv_1'))
        expect(client.terminalId).toBe('term_srv_1')
        expect(events[1]).toEqual({ type: 'ready', terminalId: 'term_srv_1', cols: 80, rows: 24, shell: null, reattached: false })

        // Split a 4-byte emoji across two terminal.output frames: streaming decoder.
        const emojiBytes = new TextEncoder().encode('😀')
        socket.receive({ method: 'terminal.output', params: { terminalId: 'term_srv_1', data: bytesBase64(emojiBytes.slice(0, 2)) } })
        socket.receive({ method: 'terminal.output', params: { terminalId: 'term_srv_1', data: bytesBase64(emojiBytes.slice(2)) } })
        socket.receive({ method: 'terminal.output', params: { terminalId: 'term_srv_1', data: utf8Base64(' ok') } })
        expect(events.filter((event) => event.type === 'output').map((event) => (event as { data: string }).data).join('')).toBe('😀 ok')

        // Stale terminalId output is ignored.
        const before = events.length
        socket.receive({ method: 'terminal.output', params: { terminalId: 'term_other', data: utf8Base64('nope') } })
        expect(events).toHaveLength(before)

        expect(client.write('ls 😀\n')).toBe(true)
        const input = socket.framesByMethod('terminal.input')[0] as { params: { terminalId: string; data: string } }
        expect(input.params.terminalId).toBe('term_srv_1')
        expect(input.params.data).toBe(utf8Base64('ls 😀\n'))

        client.resize(120, 40)
        expect(socket.framesByMethod('terminal.resize')).toEqual([
            { method: 'terminal.resize', params: { terminalId: 'term_srv_1', cols: 120, rows: 40 } }
        ])

        socket.receive({ method: 'terminal.exit', params: { terminalId: 'term_srv_1', exitCode: 3, signal: 'SIGTERM' } })
        expect(events.at(-1)).toEqual({ type: 'exit', terminalId: 'term_srv_1', code: 3, signal: 'SIGTERM' })
        expect(client.terminalId).toBeNull()
        expect(client.write('after exit')).toBe(false)

        client.close()
        expect(socket.closeCalls).toBe(1)
        expect(events.some((event) => event.type === 'disconnect')).toBe(false)
    })

    it('maps terminal.error (including open failures with a hub-generated id)', () => {
        const { client, ws, events } = setupClient()
        client.open(80, 24)
        const socket = ws.sockets[0]!
        socket.open()
        socket.receive({ method: 'terminal.error', params: { terminalId: 'term_generated', code: 'runner_unavailable', message: 'runner offline' } })
        expect(events.at(-1)).toEqual({ type: 'error', terminalId: 'term_generated', code: 'runner_unavailable', message: 'runner offline' })
        expect(client.terminalId).toBeNull()

        socket.receive(openedFrame('term_srv_2'))
        socket.receive({ method: 'terminal.error', params: { terminalId: 'term_srv_2', code: 'terminal_failed', message: 'pty died' } })
        expect(events.at(-1)).toEqual({ type: 'error', terminalId: 'term_srv_2', code: 'terminal_failed', message: 'pty died' })
        expect(client.terminalId).toBeNull()
    })

    it('reconnects with backoff, asks to come back to its terminal, and uses the latest token + size', () => {
        vi.useFakeTimers()
        const { client, ws, events } = setupClient()
        client.open(80, 24)
        const first = ws.sockets[0]!
        first.open()
        first.receive(openedFrame('term_1', 80, 24))
        expect(client.isTransportOpen).toBe(true)

        client.setToken('tok-2')
        client.resize(100, 30)
        first.serverClose(1006, 'network down')
        expect(events.at(-1)).toMatchObject({ type: 'disconnect' })
        expect((events.at(-1) as { reason: string }).reason).toContain('handshake/connection failed')

        vi.advanceTimersByTime(999)
        expect(ws.sockets).toHaveLength(1)
        vi.advanceTimersByTime(1)
        expect(ws.sockets).toHaveLength(2)
        const second = ws.sockets[1]!
        expect(second.url).toBe('wss://hub.test/ws/v1/terminal?sessionId=s1&ticket=ticket-stub')
        second.open()
        expect(second.framesByMethod('terminal.open')).toEqual([
            { method: 'terminal.open', params: { sessionId: 's1', cols: 100, rows: 30, reattach: true } }
        ])
        second.receive(openedFrame('term_2', 100, 30))
        expect(events.at(-1)).toEqual({ type: 'ready', terminalId: 'term_2', cols: 100, rows: 30, shell: null, reattached: false })
        expect(client.terminalId).toBe('term_2')
    })

    it('after a drop the hub hands back the same terminal: the page is told it came back, then what it missed', () => {
        vi.useFakeTimers()
        const { client, ws, events } = setupClient()
        client.open(80, 24)
        const first = ws.sockets[0]!
        first.open()
        first.receive(openedFrame('term_keep'))
        first.serverClose(1006, 'network down')
        vi.advanceTimersByTime(1_000)
        expect(ws.sockets).toHaveLength(2)
        ws.sockets[1]!.open()
        // The hub kept the terminal; what it wrote meanwhile follows the ready, oldest first.
        ws.sockets[1]!.receive({ method: 'terminal.opened', params: { terminalId: 'term_keep', sessionId: 's1', cols: 80, rows: 24, shell: null, reattached: true } })
        expect(events.at(-2)).toEqual({ type: 'ready', terminalId: 'term_keep', cols: 80, rows: 24, shell: null, reattached: true })
        // The page still shows what it had before the drop: the screen is cleared before the replay.
        expect(events.at(-1)).toEqual({ type: 'output', terminalId: 'term_keep', data: '\u001b[3J\u001b[2J\u001b[H' })
        ws.sockets[1]!.receive({ method: 'terminal.output', params: { terminalId: 'term_keep', data: encodeTerminalInput('while away\n') } })
        expect(events.at(-1)).toEqual({ type: 'output', terminalId: 'term_keep', data: 'while away\n' })
        expect(client.terminalId).toBe('term_keep')
    })

    it('reports connect-error for a failed handshake and calls the auth hook path via reconnectNow', () => {
        vi.useFakeTimers()
        const { client, ws, events } = setupClient()
        client.open(80, 24)
        ws.sockets[0]!.serverClose(1006, '')
        expect(events.at(-1)).toMatchObject({ type: 'connect-error' })
        client.setToken('tok-refreshed')
        client.reconnectNow()
        expect(ws.sockets).toHaveLength(2)
        expect(ws.sockets[1]!.url).toContain('ticket=ticket-stub')
        expect(ws.sockets[1]!.url).not.toContain('token=')
    })

    it('pauses reconnect while hidden and resumes on demand', () => {
        vi.useFakeTimers()
        let hidden = false
        const { client, ws, events } = setupClient({ isHidden: () => hidden })
        client.open(80, 24)
        ws.sockets[0]!.open()
        ws.sockets[0]!.receive(openedFrame('term_1'))

        // Connected → pause keeps the live socket.
        hidden = true
        client.pause()
        expect(ws.sockets[0]!.closeCalls).toBe(0)

        // Drop while hidden: no reconnection scheduled.
        ws.sockets[0]!.serverClose(1006, 'gone')
        vi.advanceTimersByTime(30_000)
        expect(ws.sockets).toHaveLength(1)

        hidden = false
        client.resume()
        expect(ws.sockets).toHaveLength(2)
        ws.sockets[1]!.open()
        ws.sockets[1]!.receive(openedFrame('term_2'))
        expect(events.at(-1)).toMatchObject({ type: 'ready', terminalId: 'term_2' })
    })

    it('sends terminal.close on close and suppresses events after dispose', () => {
        const { client, ws, events } = setupClient()
        client.open(80, 24)
        const socket = ws.sockets[0]!
        socket.open()
        socket.receive(openedFrame('term_srv'))
        client.close()
        expect(socket.framesByMethod('terminal.close')).toEqual([
            { method: 'terminal.close', params: { terminalId: 'term_srv' } }
        ])
        expect(socket.closeCalls).toBe(1)

        const another = setupClient()
        another.client.open(80, 24)
        const beforeDispose = another.events.length
        another.client.dispose()
        another.ws.sockets[0]!.onmessage?.({ data: JSON.stringify(openedFrame('term_x')) })
        expect(another.events).toHaveLength(beforeDispose)
        expect(another.client.isDisposed).toBe(true)
    })

    it('FakeWebSocket receive helper accepts object frames (sanity)', () => {
        const socket = new FakeWebSocket('ws://x')
        socket.onmessage = (event) => { expect(typeof event.data).toBe('string') }
        socket.receive({ method: 'x' })
    })
})
