import { useState, useCallback, useEffect, useLayoutEffect, useRef } from 'react'

export interface Suggestion {
    key: string
    text: string
    label: string
    description?: string
    content?: string  // Expanded content for Codex user prompts
    source?: 'builtin' | 'user' | 'plugin' | 'project'
    /** Optional section id for the suggestion panel (e.g. commands / skills). */
    group?: string
    /** When set, rich composer inserts an inline session atom instead of `text`. */
    sessionMention?: { id: string; title: string }
    /** An interactive row that changes the menu instead of inserting text. */
    action?: { expanded: boolean; onSelect: () => void }
    /** Disabled rows are skipped by keyboard navigation and cannot be selected. */
    disabled?: boolean
    /** Mark the row the unified ranking picks as the default keyboard highlight. */
    defaultSelected?: boolean
}

export type SuggestionSectionStatus = 'loading' | 'error' | 'empty'

export interface SuggestionSectionState {
    status: SuggestionSectionStatus
    message?: string
}

/** Grouped rows rendered by the suggestion panel; `state` renders a state row. */
export interface SuggestionSectionData {
    id: string
    title?: string
    items: Suggestion[]
    state?: SuggestionSectionState
}

export type SuggestionStatus = 'idle' | 'loading' | 'ready' | 'error'

export interface SuggestionMeta {
    status: SuggestionStatus
    error: string | null
    sections: SuggestionSectionData[]
    /** True while the current query is dismissed (Esc / blur) until the token changes. */
    dismissed: boolean
    /** Dismiss the panel for the current query signature. */
    dismiss: () => void
}

export interface SuggestionRequestContext {
    /** Replace the results for this query; stale requests are ignored. */
    publish: (suggestions: Suggestion[]) => void
    /** Replace the results with grouped sections carrying loading/error/empty state rows. */
    publishSections?: (sections: SuggestionSectionData[]) => void
    signal: AbortSignal
}

export type SuggestionHandler = (query: string, context: SuggestionRequestContext) => Promise<Suggestion[]>

interface SuggestionInput {
    query: string | null
    handler: SuggestionHandler
    clampSelection: boolean
    autoSelectFirst: boolean
    allowEmptyQuery: boolean
    version: number
}

interface SuggestionOptions {
    clampSelection?: boolean   // Legacy option; matching suggestion keys are always preserved before clamping
    autoSelectFirst?: boolean  // If true, automatically select first item when suggestions appear
    wrapAround?: boolean       // If true, wrap around when reaching top/bottom
    allowEmptyQuery?: boolean  // If true, allow empty string queries
}

/**
 * A simple value sync class that processes the latest value
 * Ensures only the most recent query is processed
 */
class ValueSync<T> {
    private latestValue: T | undefined
    private hasValue = false
    private processing = false
    private stopped = false
    private command: (value: T) => Promise<void>

    constructor(command: (value: T) => Promise<void>) {
        this.command = command
    }

    setValue(value: T) {
        if (this.stopped) {
            // Reset stopped state - this handles React Strict Mode re-mounting
            this.stopped = false
        }
        this.latestValue = value
        this.hasValue = true
        if (!this.processing) {
            this.processing = true
            this.doSync()
        }
    }

    stop() {
        this.stopped = true
    }

    private async doSync() {
        while (this.hasValue && !this.stopped) {
            const value = this.latestValue!
            this.hasValue = false
            try {
                await this.command(value)
            } catch (e) {
                console.error('ValueSync error:', e)
            }
        }
        this.processing = false
    }
}

interface SuggestionRequest {
    input: SuggestionInput
    generation: number
}

interface SuggestionState {
    suggestions: Suggestion[]
    selected: number
    /** True once the user has moved the highlight themselves. */
    navigated: boolean
    input: SuggestionInput | null
    status: SuggestionStatus
    error: string | null
    sections: SuggestionSectionData[]
}

const EMPTY_META_STATE: Omit<SuggestionState, 'input'> = {
    suggestions: [],
    selected: -1,
    navigated: false,
    status: 'idle',
    error: null,
    sections: [],
}

/** Group flat suggestions by contiguous `group` runs, preserving order and indices. */
function deriveSections(suggestions: readonly Suggestion[]): SuggestionSectionData[] {
    const sections: SuggestionSectionData[] = []
    for (const suggestion of suggestions) {
        const id = suggestion.group ?? 'default'
        const last = sections[sections.length - 1]
        if (last && last.id === id) {
            last.items.push(suggestion)
        } else {
            sections.push({ id, items: [suggestion] })
        }
    }
    return sections
}

function pickDefaultIndex(suggestions: readonly Suggestion[]): number {
    const preferred = suggestions.findIndex((suggestion) => suggestion.defaultSelected && !suggestion.disabled)
    if (preferred !== -1) return preferred
    return suggestions.findIndex((suggestion) => !suggestion.disabled)
}

/** Nearest selectable row to `from` (clamped into range); -1 when every row is disabled. */
function nearestEnabledIndex(suggestions: readonly Suggestion[], from: number): number {
    if (suggestions.length === 0) return -1
    const start = Math.max(0, Math.min(from, suggestions.length - 1))
    if (!suggestions[start]?.disabled) return start
    for (let i = start; i >= 0; i--) {
        if (!suggestions[i]?.disabled) return i
    }
    for (let i = start + 1; i < suggestions.length; i++) {
        if (!suggestions[i]?.disabled) return i
    }
    return -1
}

/**
 * Next selectable index moving by `delta` (-1 up / +1 down).
 * `wrap` cycles through enabled rows (skipping disabled ones); otherwise the
 * selection clamps at the first/last enabled boundary.
 */
function stepEnabledIndex(
    suggestions: readonly Suggestion[],
    selected: number,
    delta: -1 | 1,
    wrap: boolean
): number {
    const enabled: number[] = []
    for (let i = 0; i < suggestions.length; i++) {
        if (!suggestions[i]?.disabled) enabled.push(i)
    }
    if (enabled.length === 0) return selected

    if (wrap) {
        if (selected < 0) return delta > 0 ? enabled[0] : enabled[enabled.length - 1]
        const position = enabled.indexOf(selected)
        if (position === -1) {
            if (delta > 0) return enabled.find((i) => i > selected) ?? enabled[0]
            for (let i = enabled.length - 1; i >= 0; i--) {
                if (enabled[i] < selected) return enabled[i]
            }
            return enabled[enabled.length - 1]
        }
        return enabled[(position + delta + enabled.length) % enabled.length]
    }

    if (selected < 0) return enabled[0]
    const position = enabled.indexOf(selected)
    if (position === -1) {
        if (delta > 0) {
            return enabled.find((i) => i > selected) ?? enabled[enabled.length - 1]
        }
        for (let i = enabled.length - 1; i >= 0; i--) {
            if (enabled[i] < selected) return enabled[i]
        }
        return enabled[0]
    }
    return enabled[Math.min(enabled.length - 1, Math.max(0, position + delta))]
}

/**
 * Hook that manages autocomplete suggestions based on an active word query.
 * Returns: [suggestions, selectedIndex, moveUp, moveDown, clear, meta]
 */
export function useActiveSuggestions(
    query: string | null,
    handler: SuggestionHandler,
    options: SuggestionOptions = {}
) {
    const {
        clampSelection = true,
        autoSelectFirst = true,
        wrapAround = true,
        allowEmptyQuery = false
    } = options

    const latestInputRef = useRef<SuggestionInput>({
        query,
        handler,
        clampSelection,
        autoSelectFirst,
        allowEmptyQuery,
        version: 0,
    })

    // Commit the active input before passive request effects or any settled promise
    // can publish. A layout effect avoids leaking an abandoned concurrent render.
    useLayoutEffect(() => {
        const latestInput = latestInputRef.current
        if (
            latestInput.query !== query
            || latestInput.handler !== handler
            || latestInput.clampSelection !== clampSelection
            || latestInput.autoSelectFirst !== autoSelectFirst
            || latestInput.allowEmptyQuery !== allowEmptyQuery
        ) {
            latestInputRef.current = {
                query,
                handler,
                clampSelection,
                autoSelectFirst,
                allowEmptyQuery,
                version: latestInput.version + 1,
            }
        }
    }, [query, handler, clampSelection, autoSelectFirst, allowEmptyQuery])

    // State for suggestions
    const [state, setState] = useState<SuggestionState>({
        ...EMPTY_META_STATE,
        input: null,
    })

    // Dismissal is remembered per query signature (the active trigger token,
    // e.g. "/he"): a background handler identity change republishes the same
    // query but must not reopen a panel the user already closed.
    const [dismissedQuery, setDismissedQuery] = useState<string | null>(null)

    const moveUp = useCallback(() => {
        setState((prev) => {
            if (prev.suggestions.length === 0) return prev
            const next = stepEnabledIndex(prev.suggestions, prev.selected, -1, wrapAround)
            if (next === prev.selected && prev.navigated) return prev
            return { ...prev, navigated: true, selected: next }
        })
    }, [wrapAround])

    const moveDown = useCallback(() => {
        setState((prev) => {
            if (prev.suggestions.length === 0) return prev
            const next = stepEnabledIndex(prev.suggestions, prev.selected, 1, wrapAround)
            if (next === prev.selected && prev.navigated) return prev
            return { ...prev, navigated: true, selected: next }
        })
    }, [wrapAround])

    const generationRef = useRef(0)
    const abortRef = useRef<AbortController | null>(null)

    const clear = useCallback(() => {
        generationRef.current += 1
        abortRef.current?.abort()
        const dismissed = latestInputRef.current.query
        if (dismissed !== null) setDismissedQuery(dismissed)
        setState({ ...EMPTY_META_STATE, input: null })
    }, [])

    const syncRef = useRef<ValueSync<SuggestionRequest> | null>(null)
    useEffect(() => {
        const sync = new ValueSync<SuggestionRequest>(async ({ input, generation }) => {
            const { query: nextQuery, handler: requestHandler } = input
            if (nextQuery === null || (!allowEmptyQuery && nextQuery === '')) return

            const controller = new AbortController()
            abortRef.current = controller

            const isCurrentRequest = () => {
                const latest = latestInputRef.current
                return generation === generationRef.current
                    && input.version === latest.version
                    && nextQuery === latest.query
            }

            // ValueSync serializes work, but a previous request can still finish after a
            // newer query has been queued. Only the current query generation may publish.
            const publishResult = (
                suggestions: Suggestion[],
                explicitSections?: SuggestionSectionData[]
            ) => {
                if (!isCurrentRequest() || controller.signal.aborted) return
                const sections = explicitSections ?? deriveSections(suggestions)

                setState((prev) => {
                    // React may defer this updater until another query is current.
                    if (!isCurrentRequest()) return prev

                    // Only a highlight the user moved is worth keeping, and only for
                    // the query they moved it in. Otherwise Enter must take the best
                    // match, not whatever happened to be highlighted a keystroke ago.
                    if (!prev.navigated || prev.input?.query !== input.query) {
                        const selected = autoSelectFirst ? pickDefaultIndex(suggestions) : -1
                        return {
                            suggestions,
                            selected,
                            navigated: false,
                            input,
                            status: 'ready',
                            error: null,
                            sections,
                        }
                    }

                    const previousKey = prev.suggestions[prev.selected]?.key
                    const newIndex = suggestions.findIndex(s => s.key === previousKey)
                    if (newIndex !== -1 && !suggestions[newIndex]?.disabled) {
                        // Preserve the user's logical selection across a refreshed or reordered list.
                        return {
                            suggestions,
                            selected: newIndex,
                            navigated: true,
                            input,
                            status: 'ready',
                            error: null,
                            sections,
                        }
                    }

                    if (newIndex !== -1) {
                        // The selected row turned disabled: move to the nearest selectable row.
                        const next = nearestEnabledIndex(suggestions, newIndex)
                        return {
                            suggestions,
                            selected: next,
                            navigated: true,
                            input,
                            status: 'ready',
                            error: null,
                            sections,
                        }
                    }

                    // The selected key disappeared: clamp the index to the new list.
                    const clampedSelection = Math.min(prev.selected, suggestions.length - 1)
                    let selected: number
                    if (clampedSelection < 0) {
                        selected = suggestions.length > 0 && autoSelectFirst ? pickDefaultIndex(suggestions) : clampedSelection
                    } else {
                        selected = nearestEnabledIndex(suggestions, clampedSelection)
                    }
                    return {
                        suggestions,
                        selected,
                        navigated: true,
                        input,
                        status: 'ready',
                        error: null,
                        sections,
                    }
                })
            }

            const publishError = (error: unknown) => {
                if (!isCurrentRequest() || controller.signal.aborted) return
                const message = error instanceof Error ? error.message : String(error)
                setState((prev) => {
                    if (!isCurrentRequest()) return prev
                    return {
                        suggestions: [],
                        selected: -1,
                        navigated: false,
                        input,
                        status: 'error',
                        error: message,
                        sections: [],
                    }
                })
            }

            const publish = (suggestions: Suggestion[]) => {
                publishResult(suggestions)
            }
            const publishSections = (sections: SuggestionSectionData[]) => {
                const flat: Suggestion[] = []
                for (const section of sections) {
                    for (const item of section.items) flat.push(item)
                }
                publishResult(flat, sections)
            }

            try {
                const result = await requestHandler(nextQuery, {
                    publish,
                    publishSections,
                    signal: controller.signal,
                })
                publishResult(result)
            } catch (error) {
                publishError(error)
            }
        })

        syncRef.current = sync

        return () => {
            sync.stop()
            abortRef.current?.abort()
            generationRef.current += 1
            if (syncRef.current === sync) {
                syncRef.current = null
            }
        }
    }, [clampSelection, autoSelectFirst, allowEmptyQuery])

    useEffect(() => {
        abortRef.current?.abort()
        const generation = ++generationRef.current
        const latestInput = latestInputRef.current
        syncRef.current?.setValue({
            input: latestInput,
            generation,
        })
    }, [query, handler, clampSelection, autoSelectFirst, allowEmptyQuery])

    const latestInput = latestInputRef.current
    const currentInputVersion = latestInput.query === query
        && latestInput.handler === handler
        && latestInput.clampSelection === clampSelection
        && latestInput.autoSelectFirst === autoSelectFirst
        && latestInput.allowEmptyQuery === allowEmptyQuery
        ? latestInput.version
        : latestInput.version + 1

    const stateMatchesInput = state.input !== null
        && state.input.query === query
        && state.input.handler === handler
        && state.input.clampSelection === clampSelection
        && state.input.autoSelectFirst === autoSelectFirst
        && state.input.allowEmptyQuery === allowEmptyQuery
        && state.input.version === currentInputVersion

    const activeQuery = query !== null && (allowEmptyQuery || query !== '')
    const dismissed = activeQuery && dismissedQuery === query

    if (!activeQuery || dismissed) {
        const meta: SuggestionMeta = {
            status: 'idle',
            error: null,
            sections: [],
            dismissed,
            dismiss: clear,
        }
        return [[], -1, moveUp, moveDown, clear, meta] as const
    }

    // Hide published suggestions as soon as a new input renders. Keep the old state
    // internally so the replacement result can still preserve selection by key.
    if (!stateMatchesInput) {
        const meta: SuggestionMeta = {
            status: 'loading',
            error: null,
            sections: [],
            dismissed: false,
            dismiss: clear,
        }
        return [[], -1, moveUp, moveDown, clear, meta] as const
    }

    const selected = state.selected >= state.suggestions.length ? -1 : state.selected
    const meta: SuggestionMeta = {
        status: state.status,
        error: state.error,
        sections: state.sections.length > 0 ? state.sections : deriveSections(state.suggestions),
        dismissed: false,
        dismiss: clear,
    }

    // Return state suggestions
    return [state.suggestions, selected, moveUp, moveDown, clear, meta] as const
}
