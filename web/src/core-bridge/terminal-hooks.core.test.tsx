import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useTerminalSocket } from '@/hooks/useTerminalSocket'
import { useAgentTerminalSocket, AGENT_TERMINAL_DISABLED_CORE_MESSAGE } from '@/hooks/useAgentTerminalSocket'
import { FakeWebSocket } from './__fixtures__/test-doubles'
import { encodeTerminalInput } from './terminal'

function opened(terminalId: string, cols = 80, rows = 24): Record<string, unknown> {
    return { method: 'terminal.opened', params: { terminalId, sessionId: 's1', cols, rows, shell: null } }
}

function utf8Base64(text: string): string {
    return encodeTerminalInput(text)
}

describe('useTerminalSocket — core mode (/ws/v1/terminal)', () => {
    const sockets: FakeWebSocket[] = []

    beforeEach(() => {
        sockets.length = 0
        window.history.replaceState(null, '', '/?core=rust')
        sessionStorage.clear()
        class TestWebSocket extends FakeWebSocket {
            constructor(url: string) {
                super(url)
                sockets.push(this)
            }
        }
        vi.stubGlobal('WebSocket', TestWebSocket)
    })

    afterEach(() => {
        vi.useRealTimers()
        vi.unstubAllGlobals()
        window.history.replaceState(null, '', '/')
        sessionStorage.clear()
    })

    it('maps connect/write/resize/output/exit/error/disconnect onto the new terminal protocol', () => {
        const outputs: string[] = []
        const exits: Array<[number | null, string | null]> = []
        const { result, unmount } = renderHook(() => useTerminalSocket({
            baseUrl: 'http://hub.test',
            token: 'tok-1',
            sessionId: 's1',
            terminalId: 'term-legacy-1'
        }))
        act(() => result.current.onOutput((data) => outputs.push(data)))
        act(() => result.current.onExit((code, signal) => exits.push([code, signal])))
        act(() => result.current.connect(80, 24))
        expect(sockets).toHaveLength(1)
        expect(sockets[0]!.url).toBe('ws://hub.test/ws/v1/terminal?token=tok-1&sessionId=s1')
        expect(result.current.state).toEqual({ status: 'connecting' })

        act(() => {
            sockets[0]!.open()
            sockets[0]!.receive(opened('term_srv_1'))
        })
        expect(sockets[0]!.framesByMethod('terminal.open')).toEqual([
            { method: 'terminal.open', params: { sessionId: 's1', cols: 80, rows: 24, reattach: true } }
        ])
        expect(result.current.state).toEqual({ status: 'connected' })

        act(() => sockets[0]!.receive({ method: 'terminal.output', params: { terminalId: 'term_srv_1', data: utf8Base64('hello 😀') } }))
        expect(outputs).toEqual(['hello 😀'])

        act(() => result.current.write('ls\n'))
        const input = sockets[0]!.framesByMethod('terminal.input')[0] as { params: { terminalId: string; data: string } }
        expect(input.params).toEqual({ terminalId: 'term_srv_1', data: encodeTerminalInput('ls\n') })

        act(() => result.current.resize(120, 40))
        expect(sockets[0]!.framesByMethod('terminal.resize')).toEqual([
            { method: 'terminal.resize', params: { terminalId: 'term_srv_1', cols: 120, rows: 40 } }
        ])

        act(() => sockets[0]!.receive({ method: 'terminal.error', params: { terminalId: 'term_srv_1', code: 'terminal_failed', message: 'pty died' } }))
        expect(result.current.state).toEqual({ status: 'error', error: 'pty died' })

        act(() => sockets[0]!.receive({ method: 'terminal.exit', params: { terminalId: 'term_srv_1', exitCode: 0, signal: null } }))
        expect(exits).toEqual([[0, null]])
        expect(result.current.state).toEqual({ status: 'error', error: 'Terminal exited.' })

        // Retry opens a fresh terminal on the still-open socket.
        act(() => result.current.connect(100, 30))
        expect(sockets[0]!.framesByMethod('terminal.open')).toHaveLength(2)

        act(() => result.current.disconnect())
        expect(result.current.state).toEqual({ status: 'idle' })
        unmount()
    })

    it('times out when terminal.opened never arrives and sends terminal.close on disconnect', () => {
        vi.useFakeTimers()
        const { result, unmount } = renderHook(() => useTerminalSocket({
            baseUrl: 'http://hub.test',
            token: 'tok-1',
            sessionId: 's1',
            terminalId: 'term-legacy-1'
        }))
        act(() => result.current.connect(80, 24))
        expect(result.current.state).toEqual({ status: 'connecting' })
        act(() => sockets[0]!.open())
        act(() => { vi.advanceTimersByTime(14_999) })
        expect(result.current.state).toEqual({ status: 'connecting' })
        act(() => { vi.advanceTimersByTime(1) })
        expect(result.current.state).toEqual({ status: 'error', error: 'Terminal startup timed out.' })

        // The socket is still open; a disconnect cleans up (no terminalId was issued).
        act(() => result.current.disconnect())
        expect(result.current.state).toEqual({ status: 'idle' })
        unmount()
    })

    it('reconnects with backoff after a drop, re-opening via terminal.open', () => {
        vi.useFakeTimers()
        const { result, unmount } = renderHook(() => useTerminalSocket({
            baseUrl: 'http://hub.test',
            token: 'tok-1',
            sessionId: 's1',
            terminalId: 'term-legacy-1'
        }))
        act(() => result.current.connect(80, 24))
        act(() => {
            sockets[0]!.open()
            sockets[0]!.receive(opened('term_srv_1'))
        })
        expect(result.current.state).toEqual({ status: 'connected' })

        act(() => sockets[0]!.serverClose(1006, 'network down'))
        expect(result.current.state.status).toBe('error')
        expect((result.current.state as { error: string }).error).toContain('Disconnected:')

        act(() => { vi.advanceTimersByTime(2_000) })
        expect(sockets).toHaveLength(2)
        act(() => {
            sockets[1]!.open()
            sockets[1]!.receive(opened('term_srv_2'))
        })
        expect(sockets[1]!.framesByMethod('terminal.open')).toHaveLength(1)
        expect(result.current.state).toEqual({ status: 'connected' })
        unmount()
    })

    it('refreshes auth after a failed handshake using onAuthError', async () => {
        const onAuthError = vi.fn().mockResolvedValue('tok-refreshed')
        const { result, unmount } = renderHook(() => useTerminalSocket({
            baseUrl: 'http://hub.test',
            token: 'tok-expired',
            sessionId: 's1',
            terminalId: 'term-legacy-1',
            onAuthError
        }))
        act(() => result.current.connect(80, 24))
        act(() => sockets[0]!.serverClose(1006, ''))
        await act(async () => { await Promise.resolve(); await Promise.resolve() })
        expect(onAuthError).toHaveBeenCalledTimes(1)
        expect(sockets).toHaveLength(2)
        expect(sockets[1]!.url).toContain('token=tok-refreshed')
        unmount()
    })
})

describe('useAgentTerminalSocket — core mode safe degrade', () => {
    beforeEach(() => {
        window.history.replaceState(null, '', '/?core=rust')
        sessionStorage.clear()
    })
    afterEach(() => {
        vi.unstubAllGlobals()
        window.history.replaceState(null, '', '/')
        sessionStorage.clear()
    })

    it('never opens the legacy Socket.IO channel and reports the unsupported state', () => {
        const created: string[] = []
        class TrackingWebSocket {
            constructor(url: string) { created.push(url) }
        }
        vi.stubGlobal('WebSocket', TrackingWebSocket)
        const { result, unmount } = renderHook(() => useAgentTerminalSocket({
            baseUrl: 'http://hub.test',
            token: 'tok-1',
            sessionId: 's1'
        }))
        expect(result.current.state).toEqual({ status: 'idle' })

        act(() => result.current.connect())
        expect(result.current.state).toEqual({ status: 'error', error: AGENT_TERMINAL_DISABLED_CORE_MESSAGE })
        expect(created).toEqual([])

        // All controls are safe no-ops.
        act(() => {
            result.current.sendInput('ls\n')
            result.current.resize(80, 24)
            result.current.resubscribe()
            result.current.unsubscribe()
        })
        expect(created).toEqual([])

        act(() => result.current.disconnect())
        expect(result.current.state).toEqual({ status: 'idle' })
        unmount()
    })
})
