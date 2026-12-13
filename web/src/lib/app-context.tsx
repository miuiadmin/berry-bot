import { createContext, useContext, type ReactNode } from 'react'
import type { ApiClient } from '@/api/client'

type AppContextValue = {
    api: ApiClient
    token: string
    /** Logical Hub origin (credentials, cache identity, companion pairing). */
    baseUrl: string
    /** Active transport origin (REST / SSE / WS) when multi-origin failover is active; defaults to `baseUrl`. */
    transportOrigin?: string
    titleSuggestionAvailable?: boolean
    onAuthError?: () => Promise<string | null>
}

/** Exported for reading the context where it may be absent; `useAppContext` is for the components that need it. */
export const AppContext = createContext<AppContextValue | null>(null)

export function AppContextProvider(props: {
    value: AppContextValue
    children: ReactNode
}) {
    return (
        <AppContext.Provider value={props.value}>
            {props.children}
        </AppContext.Provider>
    )
}

export function useHubClock() {
    return useContext(AppContext)?.api.hubClock
}

export function useAppContext(): AppContextValue {
    const context = useContext(AppContext)
    if (!context) {
        throw new Error('AppContext is not available')
    }
    return context
}
