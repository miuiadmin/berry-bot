import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    TERMINAL_READY_TIMEOUT_MS,
    useTerminalSocket
} from './useTerminalSocket'

class FakeWebSocket {
    static OPEN = 1
    static CLOSED = 3
    static instances: FakeWebSocket[] = []

    readonly url: string
    readyState = 0
    sent: string[] = []
    onopen: (() => void) | null = null
    onmessage: ((ev: { data: string }) => void) | null = null
    onerror: (() => void) | null = null
    onclose: ((ev: { code: number; reason: string }) => void) | null = null

    constructor(url: string) {
        this.url = url
        FakeWebSocket.instances.push(this)
    }

    send(data: string) {
        this.sent.push(data)
    }

    close(code = 1000, reason = '') {
        this.readyState = FakeWebSocket.CLOSED
        this.onclose?.({ code, reason })
    }

    emitOpen() {
        this.readyState = FakeWebSocket.OPEN
        this.onopen?.()
    }

    emitMessage(payload: unknown) {
        this.onmessage?.({ data: JSON.stringify(payload) })
    }
}

describe('useTerminalSocket (/ws/v1/terminal)', () => {
    const origWebSocket = globalThis.WebSocket

    beforeEach(() => {
        vi.useFakeTimers()
        FakeWebSocket.instances = []
        ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket
    })

    afterEach(() => {
        ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = origWebSocket
        vi.useRealTimers()
    })

    it('opens /ws/v1/terminal, transitions to connected on terminal.opened, and relays output', () => {
        const output = vi.fn()
        const { result, unmount } = renderHook(() =>
            useTerminalSocket({
                baseUrl: 'https://hub.example',
                token: 'tok-1',
                sessionId: 'sess-1',
                terminalId: 'term-1',
                mintStreamTicket: () => 'tk-test'
            })
        )

        act(() => {
            result.current.onOutput(output)
            result.current.connect(80, 24)
        })

        expect(result.current.state).toEqual({ status: 'connecting' })
        expect(FakeWebSocket.instances).toHaveLength(1)
        const ws = FakeWebSocket.instances[0]
        expect(ws.url).toContain('/ws/v1/terminal')

        act(() => {
            ws.emitOpen()
        })
        const openFrame = JSON.parse(ws.sent[0])
        expect(openFrame.method).toBe('terminal.open')
        expect(openFrame.params).toMatchObject({ sessionId: 'sess-1', cols: 80, rows: 24 })

        act(() => {
            ws.emitMessage({ method: 'terminal.opened', params: { terminalId: 'srv-term-1' } })
        })
        expect(result.current.state).toEqual({ status: 'connected' })

        act(() => {
            ws.emitMessage({
                method: 'terminal.output',
                params: { terminalId: 'srv-term-1', data: btoa('hello') }
            })
        })
        expect(output).toHaveBeenCalledWith('hello')

        act(() => {
            result.current.disconnect()
        })
        expect(result.current.state).toEqual({ status: 'idle' })
        unmount()
    })

    it('reports timeout error if terminal.open never receives terminal.opened', () => {
        const { result, unmount } = renderHook(() =>
            useTerminalSocket({
                baseUrl: 'https://hub.example',
                token: 'tok-1',
                sessionId: 'sess-1',
                terminalId: 'term-1',
                mintStreamTicket: () => 'tk-test'
            })
        )

        act(() => {
            result.current.connect(80, 24)
        })
        expect(result.current.state).toEqual({ status: 'connecting' })

        act(() => {
            vi.advanceTimersByTime(TERMINAL_READY_TIMEOUT_MS + 10)
        })
        expect(result.current.state).toEqual({
            status: 'error',
            error: 'Terminal startup timed out.'
        })
        unmount()
    })

    it('fails immediately when credentials are missing', () => {
        const { result } = renderHook(() =>
            useTerminalSocket({
                baseUrl: 'https://hub.example',
                token: '',
                sessionId: 'sess-1',
                terminalId: 'term-1',
                mintStreamTicket: () => 'tk-test'
            })
        )
        act(() => {
            result.current.connect(80, 24)
        })
        expect(result.current.state).toEqual({
            status: 'error',
            error: 'Missing terminal credentials.'
        })
    })
})
