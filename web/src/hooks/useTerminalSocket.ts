import { useCallback, useEffect, useRef, useState } from 'react'
import {
    createCoreTerminalClient,
    type CoreTerminalClient,
    type CoreTerminalEvent
} from '@/core-bridge/terminal'

export const TERMINAL_RECONNECT_MAX_DELAY_MS = 30_000
export const TERMINAL_READY_TIMEOUT_MS = 15_000

type TerminalConnectionState =
    | { status: 'idle' }
    | { status: 'connecting' }
    | { status: 'connected' }
    | { status: 'error'; error: string }

type UseTerminalSocketOptions = {
    baseUrl: string
    token: string
    sessionId: string
    terminalId: string
    /** Optional auth refresh hook invoked when `/ws/v1/terminal` signals 401 / expired credentials. */
    onAuthError?: () => Promise<string | null>
    /** Optional stream-ticket minter override (tests inject a synchronous stub). */
    mintStreamTicket?: (path: string, sessionId?: string) => Promise<string | null> | string | null
}

function isDocumentHidden(): boolean {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden'
}

export function useTerminalSocket(options: UseTerminalSocketOptions): {
    state: TerminalConnectionState
    connect: (cols: number, rows: number) => void
    write: (data: string) => void
    resize: (cols: number, rows: number) => void
    disconnect: () => void
    onOutput: (handler: (data: string) => void) => void
    onExit: (handler: (code: number | null, signal: string | null) => void) => void
} {
    const [state, setState] = useState<TerminalConnectionState>({ status: 'idle' })
    const outputHandlerRef = useRef<(data: string) => void>(() => {})
    const exitHandlerRef = useRef<(code: number | null, signal: string | null) => void>(() => {})
    const sessionIdRef = useRef(options.sessionId)
    const terminalIdRef = useRef(options.terminalId)
    const tokenRef = useRef(options.token)
    const baseUrlRef = useRef(options.baseUrl)
    const onAuthErrorRef = useRef(options.onAuthError)
    onAuthErrorRef.current = options.onAuthError
    const mintStreamTicketRef = useRef(options.mintStreamTicket)
    mintStreamTicketRef.current = options.mintStreamTicket
    const readyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const pausedForBackgroundRef = useRef(false)
    const refreshingAuthRef = useRef(false)
    const coreClientRef = useRef<CoreTerminalClient | null>(null)

    const clearReadyTimer = useCallback(() => {
        if (readyTimerRef.current !== null) {
            clearTimeout(readyTimerRef.current)
            readyTimerRef.current = null
        }
    }, [])

    useEffect(() => {
        sessionIdRef.current = options.sessionId
        terminalIdRef.current = options.terminalId
        baseUrlRef.current = options.baseUrl
    }, [options.sessionId, options.terminalId, options.baseUrl])

    useEffect(() => {
        tokenRef.current = options.token
        const client = coreClientRef.current
        if (!client) return
        client.setToken(options.token)
        if (!options.token && client.isTransportOpen) {
            client.close()
            if (!pausedForBackgroundRef.current) setState({ status: 'idle' })
        }
    }, [options.token])

    useEffect(() => {
        if (typeof document === 'undefined' || typeof window === 'undefined') {
            return
        }
        const handleVisibilityChange = () => {
            const client = coreClientRef.current
            if (!client) return
            if (isDocumentHidden()) {
                if (!client.isTransportOpen) {
                    pausedForBackgroundRef.current = true
                    clearReadyTimer()
                    client.pause()
                }
                return
            }
            if (pausedForBackgroundRef.current || !client.isTransportOpen) {
                pausedForBackgroundRef.current = false
                client.resume()
            }
        }
        const handleOnline = () => {
            if (isDocumentHidden()) return
            const client = coreClientRef.current
            if (!client) return
            pausedForBackgroundRef.current = false
            client.resume()
        }
        document.addEventListener('visibilitychange', handleVisibilityChange)
        window.addEventListener('online', handleOnline)
        return () => {
            document.removeEventListener('visibilitychange', handleVisibilityChange)
            window.removeEventListener('online', handleOnline)
        }
    }, [clearReadyTimer])

    useEffect(() => {
        return () => {
            clearReadyTimer()
            const client = coreClientRef.current
            coreClientRef.current = null
            client?.dispose()
        }
    }, [clearReadyTimer])

    const setErrorState = useCallback((message: string) => {
        clearReadyTimer()
        setState({ status: 'error', error: message })
    }, [clearReadyTimer])

    const startReadyTimeout = useCallback(() => {
        clearReadyTimer()
        readyTimerRef.current = setTimeout(() => {
            readyTimerRef.current = null
            setState({ status: 'error', error: 'Terminal startup timed out.' })
        }, TERMINAL_READY_TIMEOUT_MS)
    }, [clearReadyTimer])

    const connect = useCallback((cols: number, rows: number) => {
        const token = tokenRef.current
        const sessionId = sessionIdRef.current
        const terminalId = terminalIdRef.current
        if (!token || !sessionId || !terminalId) {
            setErrorState('Missing terminal credentials.')
            return
        }
        pausedForBackgroundRef.current = false
        let client = coreClientRef.current
        const handleEvent = (event: CoreTerminalEvent) => {
            if (coreClientRef.current !== client) return
            switch (event.type) {
                case 'opening':
                    startReadyTimeout()
                    setState({ status: 'connecting' })
                    return
                case 'ready':
                    clearReadyTimer()
                    setState({ status: 'connected' })
                    return
                case 'output':
                    outputHandlerRef.current(event.data)
                    return
                case 'exit':
                    exitHandlerRef.current(event.code, event.signal)
                    setErrorState('Terminal exited.')
                    return
                case 'error':
                    setErrorState(event.message)
                    return
                case 'disconnect':
                    if (event.reason === 'io client disconnect') {
                        if (!pausedForBackgroundRef.current) setState({ status: 'idle' })
                        return
                    }
                    if (isDocumentHidden()) {
                        pausedForBackgroundRef.current = true
                        client?.pause()
                        return
                    }
                    setErrorState(`Disconnected: ${event.reason}`)
                    return
                case 'connect-error': {
                    setState({ status: 'error', error: event.message })
                    if (isDocumentHidden()) {
                        pausedForBackgroundRef.current = true
                        client?.pause()
                        return
                    }
                    if (onAuthErrorRef.current && !refreshingAuthRef.current) {
                        refreshingAuthRef.current = true
                        void onAuthErrorRef.current()
                            .then((refreshed) => {
                                if (coreClientRef.current !== client) return
                                if (typeof refreshed === 'string' && refreshed) {
                                    tokenRef.current = refreshed
                                    client?.setToken(refreshed)
                                }
                                if (!isDocumentHidden() && tokenRef.current) {
                                    setState({ status: 'connecting' })
                                    client?.reconnectNow()
                                } else {
                                    pausedForBackgroundRef.current = true
                                }
                            })
                            .catch(() => {})
                            .finally(() => {
                                refreshingAuthRef.current = false
                            })
                    }
                    return
                }
            }
        }
        if (!client) {
            client = createCoreTerminalClient({
                baseUrl: baseUrlRef.current,
                token,
                sessionId,
                terminalId,
                onEvent: handleEvent,
                ...(mintStreamTicketRef.current
                    ? { mintStreamTicket: (path, sid) => mintStreamTicketRef.current!(path, sid) }
                    : {})
            })
            coreClientRef.current = client
        } else {
            client.setToken(token)
            client.setSessionId(sessionId)
        }
        setState({ status: 'connecting' })
        startReadyTimeout()
        client.open(cols, rows)
    }, [clearReadyTimer, setErrorState, startReadyTimeout])

    const write = useCallback((data: string) => {
        coreClientRef.current?.write(data)
    }, [])

    const resize = useCallback((cols: number, rows: number) => {
        coreClientRef.current?.resize(cols, rows)
    }, [])

    const disconnect = useCallback(() => {
        clearReadyTimer()
        pausedForBackgroundRef.current = false
        const client = coreClientRef.current
        coreClientRef.current = null
        client?.close()
        setState({ status: 'idle' })
    }, [clearReadyTimer])

    const onOutput = useCallback((handler: (data: string) => void) => {
        outputHandlerRef.current = handler
    }, [])

    const onExit = useCallback((handler: (code: number | null, signal: string | null) => void) => {
        exitHandlerRef.current = handler
    }, [])

    return {
        state,
        connect,
        write,
        resize,
        disconnect,
        onOutput,
        onExit
    }
}
