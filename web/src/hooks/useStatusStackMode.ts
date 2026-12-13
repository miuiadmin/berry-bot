import { useCallback, useSyncExternalStore } from 'react'

/**
 * How the top status column sits on the page.
 *
 * `inline` — the column takes its space above the page (what the 2026-12-11 audit settled on: a block in a column
 * can never cover another block, and the route header is never underneath one).
 *
 * `float` — the column is one `fixed` overlay and the page keeps its full height. The blocks still stack in a column,
 * so they cannot cover each other, but the column does cover the first few lines of whatever route is open. That is
 * the price of not moving the page down every time the connection strip appears, and it is the reader's call:
 * `StatusStack` renders both from this one preference.
 *
 * The default stays `inline` because the overlap bug the column was built to fix is the worse of the two.
 *
 * **One shared snapshot, not one `useState` per reader.** The preference has three readers in the same document (the
 * signed-in shell, the signed-out shell around the update card, and the settings page that changes it), and a
 * `storage` event only fires in *other* documents — so a `useState` per caller left the column where it was until the
 * page was reloaded, which is the one thing a switch must not do. Same shape as `useConciseChatMode`.
 */
export type StatusStackMode = 'inline' | 'float'

export const DEFAULT_STATUS_STACK_MODE: StatusStackMode = 'inline'

export const STATUS_STACK_MODE_STORAGE_KEY = 'hapi-status-stack-mode'

export function getStatusStackModeOptions(): ReadonlyArray<{ value: StatusStackMode; labelKey: string }> {
    return [
        { value: 'inline', labelKey: 'settings.display.statusStackMode.inline' },
        { value: 'float', labelKey: 'settings.display.statusStackMode.float' },
    ]
}

function isBrowser(): boolean {
    return typeof window !== 'undefined' && typeof document !== 'undefined'
}

function safeGetItem(key: string): string | null {
    if (!isBrowser()) {
        return null
    }
    try {
        return localStorage.getItem(key)
    } catch {
        return null
    }
}

function persistPreference(mode: StatusStackMode): void {
    if (!isBrowser()) {
        return
    }
    try {
        if (mode === DEFAULT_STATUS_STACK_MODE) {
            localStorage.removeItem(STATUS_STACK_MODE_STORAGE_KEY)
        } else {
            localStorage.setItem(STATUS_STACK_MODE_STORAGE_KEY, mode)
        }
    } catch {
        // Keep the in-memory value when storage is unavailable (Safari private mode throws on write).
    }
}

/** Anything that is not a known mode reads as the default, so a stale value cannot leave the column unstyled. */
export function parseStatusStackMode(raw: string | null): StatusStackMode {
    if (raw === 'inline' || raw === 'float') {
        return raw
    }
    return DEFAULT_STATUS_STACK_MODE
}

export function getInitialStatusStackMode(): StatusStackMode {
    return parseStatusStackMode(safeGetItem(STATUS_STACK_MODE_STORAGE_KEY))
}

// The one snapshot every reader in this document sees.
let currentValue: StatusStackMode = getInitialStatusStackMode()
const listeners = new Set<() => void>()

function setCurrentValue(mode: StatusStackMode): void {
    if (mode === currentValue) {
        return
    }
    currentValue = mode
    for (const listener of listeners) {
        listener()
    }
}

function handleStorage(event: StorageEvent): void {
    if (event.key !== STATUS_STACK_MODE_STORAGE_KEY) {
        return
    }
    // Another tab is another shell: the column has to move with it, or the two tabs disagree about the top edge.
    setCurrentValue(parseStatusStackMode(event.newValue))
}

function subscribe(listener: () => void): () => void {
    if (listeners.size === 0 && isBrowser()) {
        window.addEventListener('storage', handleStorage)
    }
    listeners.add(listener)
    return () => {
        listeners.delete(listener)
        if (listeners.size === 0 && isBrowser()) {
            window.removeEventListener('storage', handleStorage)
        }
    }
}

function getSnapshot(): StatusStackMode {
    return currentValue
}

export function useStatusStackMode(): {
    statusStackMode: StatusStackMode
    setStatusStackMode: (mode: StatusStackMode) => void
} {
    const statusStackMode = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

    const setStatusStackMode = useCallback((mode: StatusStackMode) => {
        // In-memory first, so a storage that refuses the write is still a switch that works.
        setCurrentValue(mode)
        persistPreference(mode)
    }, [])

    return { statusStackMode, setStatusStackMode }
}

/** Tests only: the snapshot outlives a `localStorage.clear()`, so a suite has to put it back. */
export function resetStatusStackModeForTests(): void {
    currentValue = DEFAULT_STATUS_STACK_MODE
}
