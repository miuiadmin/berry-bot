/**
 * Which session the user last opened from the list. Its row keeps the pressed
 * highlight after returning from the session page (iOS-style selection
 * memory) until another session is opened, so the row just left is easy to
 * find again. Persisted so a reload keeps the mark, like the sort choice.
 */
const STORAGE_KEY = 'berry-last-opened-session'

export function readLastOpenedSessionId(): string | null {
    try {
        if (typeof localStorage === 'undefined') return null
        const value = localStorage.getItem(STORAGE_KEY)
        const trimmed = value?.trim()
        return trimmed ? trimmed : null
    } catch {
        return null
    }
}

export function rememberLastOpenedSessionId(sessionId: string): void {
    try {
        if (typeof localStorage === 'undefined' || !sessionId.trim()) return
        localStorage.setItem(STORAGE_KEY, sessionId)
    } catch {
        // fail-silent: the highlight is a convenience, never a blocker
    }
}