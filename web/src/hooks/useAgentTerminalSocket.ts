import { useCallback, useState } from 'react'

// Berry 2.1 (`2.1-W2-04`): legacy Socket.IO `/terminal` agent-PTY attach is
// removed. Protocol v1 `/ws/v1/terminal` serves fresh interactive shells via
// `useTerminalSocket`; agent-PTY attach degrades safely to an explicit status.

export const AGENT_TERMINAL_DISABLED_CORE_MESSAGE = 'Agent terminal is unavailable in Rust core mode.'

export const AGENT_TERMINAL_RECONNECT_MAX_DELAY_MS = 30_000

type AgentTerminalConnectionState =
    | { status: 'idle' }
    | { status: 'connecting' }
    | { status: 'connected' }
    | { status: 'error'; error: string }

type UseAgentTerminalSocketOptions = {
    baseUrl: string
    token: string
    sessionId: string
    onAuthError?: () => Promise<string | null>
}

export function useAgentTerminalSocket(_options: UseAgentTerminalSocketOptions): {
    state: AgentTerminalConnectionState
    connect: () => void
    disconnect: () => void
    resubscribe: () => void
    unsubscribe: () => void
    onOutput: (handler: (data: string) => void) => void
    resize: (cols: number, rows: number) => void
    sendInput: (data: string) => void
} {
    const [state, setState] = useState<AgentTerminalConnectionState>({ status: 'idle' })

    const connect = useCallback(() => {
        setState({ status: 'error', error: AGENT_TERMINAL_DISABLED_CORE_MESSAGE })
    }, [])

    const disconnect = useCallback(() => {
        setState({ status: 'idle' })
    }, [])

    const noop = useCallback(() => {}, [])
    const noopOutput = useCallback((_handler: (data: string) => void) => {}, [])
    const noopResize = useCallback((_cols: number, _rows: number) => {}, [])
    const noopInput = useCallback((_data: string) => {}, [])

    return {
        state,
        connect,
        disconnect,
        resubscribe: noop,
        unsubscribe: noop,
        onOutput: noopOutput,
        resize: noopResize,
        sendInput: noopInput
    }
}
