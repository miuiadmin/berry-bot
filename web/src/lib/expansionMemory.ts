// Session-scoped expansion memory, mirroring ZCode's toolLayoutOpenState:
// a module-level map that survives route/session switches within the page
// lifetime (not localStorage) so a reader's opened panels and tool details
// stay open when they come back. Keys include the session id and a stable
// element id; callers only remember explicit user toggles, never momentary
// auto-open states.
const openState = new Map<string, boolean>()
const selectionState = new Map<string, string | null>()

export function rememberedOpen(key: string | null | undefined): boolean | undefined {
    return key ? openState.get(key) : undefined
}

export function rememberOpen(key: string | null | undefined, open: boolean): void {
    if (key) openState.set(key, open)
}

export function rememberedSelection(key: string | null | undefined): string | null | undefined {
    return key ? selectionState.get(key) : undefined
}

export function rememberSelection(key: string | null | undefined, value: string | null): void {
    if (key) selectionState.set(key, value)
}

/** Vitest cleanup; production keeps the map for the page lifetime like ZCode. */
export function resetExpansionMemoryForTests(): void {
    openState.clear()
    selectionState.clear()
}
