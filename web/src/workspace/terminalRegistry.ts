/**
 * Module-level keep-alive registry for workspace terminal tabs.
 *
 * Each terminal tab owns a detached host element that xterm renders into
 * (through a React portal). When the tab is hidden (inactive tab, collapsed
 * pane, closed overlay) the host is moved into a detached stash element and
 * only the DOM moves — the PTY socket, xterm instance and scrollback stay
 * alive. Only closing the tab (or the session being torn down) releases it.
 */
type TerminalRegistryEntry = {
    host: HTMLDivElement
    stash: HTMLDivElement
    attached: boolean
}

const entries = new Map<string, TerminalRegistryEntry>()

export function acquireTerminalHost(tabId: string): HTMLDivElement {
    const existing = entries.get(tabId)
    if (existing) return existing.host
    const host = document.createElement('div')
    host.className = 'h-full w-full'
    host.dataset.terminalHost = tabId
    const stash = document.createElement('div')
    stash.dataset.terminalStash = tabId
    entries.set(tabId, { host, stash, attached: false })
    return host
}

export function attachTerminalHost(tabId: string, wrapper: HTMLElement | null, visible: boolean): void {
    const entry = entries.get(tabId)
    if (!entry || !wrapper) return
    if (visible) {
        if (entry.host.parentElement !== wrapper) wrapper.appendChild(entry.host)
        entry.attached = true
        return
    }
    if (entry.host.parentElement !== entry.stash) entry.stash.appendChild(entry.host)
    entry.attached = false
}

export function releaseTerminalHost(tabId: string): void {
    const entry = entries.get(tabId)
    if (!entry) return
    entry.host.remove()
    entry.stash.remove()
    entries.delete(tabId)
}

export function isTerminalHostAttached(tabId: string): boolean {
    return entries.get(tabId)?.attached ?? false
}

export function hasTerminalHost(tabId: string): boolean {
    return entries.has(tabId)
}

/** Detached stash element for tests: proves the DOM survived a hide. */
export function getTerminalStashForTests(tabId: string): HTMLElement | null {
    return entries.get(tabId)?.stash ?? null
}

export function __resetTerminalRegistryForTests(): void {
    for (const tabId of [...entries.keys()]) releaseTerminalHost(tabId)
    entries.clear()
}
