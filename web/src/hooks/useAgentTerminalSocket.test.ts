import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import {
    AGENT_TERMINAL_DISABLED_CORE_MESSAGE,
    useAgentTerminalSocket
} from './useAgentTerminalSocket'

describe('useAgentTerminalSocket (Berry 2.1 Rust-core safe degrade)', () => {
    it('starts idle, reports explicit disabled message on connect, and resets on disconnect', () => {
        const { result } = renderHook(() =>
            useAgentTerminalSocket({
                baseUrl: 'https://hub.example',
                token: 'tok-1',
                sessionId: 'sess-1'
            })
        )

        expect(result.current.state).toEqual({ status: 'idle' })

        act(() => {
            result.current.connect()
        })
        expect(result.current.state).toEqual({
            status: 'error',
            error: AGENT_TERMINAL_DISABLED_CORE_MESSAGE
        })

        // All secondary operations remain safe no-ops.
        act(() => {
            result.current.resubscribe()
            result.current.unsubscribe()
            result.current.resize(120, 40)
            result.current.sendInput('ls\n')
            result.current.disconnect()
        })
        expect(result.current.state).toEqual({ status: 'idle' })
    })
})
