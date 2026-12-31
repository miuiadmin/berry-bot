import { Fragment, memo, useEffect, useRef } from 'react'
import type { Suggestion } from '@/hooks/useActiveSuggestions'

interface AutocompleteProps {
    suggestions: readonly Suggestion[]
    selectedIndex: number
    onSelect: (index: number) => void
    /** Localized labels for suggestion groups (commands / skills …). */
    groupLabels?: Record<string, string>
    /** Info-line under the list (shown while the query is only the trigger prefix). */
    footerHint?: string | null
}

/**
 * ZCode-style suggestion panel: one rounded menu-like card above the composer
 * with optional group headings, compact rows (label + single-line description),
 * selected-row highlight and an optional info footer.
 */
export const Autocomplete = memo(function Autocomplete(props: AutocompleteProps) {
    const { suggestions, selectedIndex, onSelect } = props
    const listRef = useRef<HTMLDivElement>(null)

    useEffect(() => {
        if (selectedIndex < 0 || selectedIndex >= suggestions.length) return
        const listEl = listRef.current
        if (!listEl) return
        const selectedEl = listEl.querySelector<HTMLButtonElement>(
            `[data-suggestion-index="${selectedIndex}"]`
        )
        selectedEl?.scrollIntoView({ block: 'nearest' })
    }, [selectedIndex, suggestions.length])

    if (suggestions.length === 0) {
        return null
    }

    return (
        <div
            role="listbox"
            aria-label="Suggestions"
            className="mb-1 flex flex-col overflow-hidden rounded-2xl border border-[var(--z-border)] bg-[var(--z-menu)] shadow-xs"
        >
            <div ref={listRef} className="berry-hide-scrollbar max-h-56 overflow-y-auto px-1 py-1 [overflow-anchor:none]">
                {suggestions.map((suggestion, index) => {
                    const previous = index > 0 ? suggestions[index - 1] : null
                    const groupsWithLabels = Boolean(props.groupLabels && suggestion.group && props.groupLabels[suggestion.group])
                    const showGroupHeader = groupsWithLabels && suggestion.group !== previous?.group
                    const selected = index === selectedIndex
                    return (
                        <Fragment key={suggestion.key}>
                            {showGroupHeader && suggestion.group ? (
                                <div className="flex h-8 items-center px-3 text-ui-base font-semibold text-[var(--z-fg-subtle)]">
                                    {props.groupLabels?.[suggestion.group] ?? suggestion.group}
                                </div>
                            ) : null}
                            <button
                                type="button"
                                role="option"
                                aria-selected={selected}
                                data-suggestion-index={index}
                                data-suggestion-group={suggestion.group}
                                aria-expanded={suggestion.action?.expanded}
                                className={`flex h-8 w-full cursor-pointer items-center gap-3 rounded-xl px-3 text-left text-ui-base transition-colors ${
                                    selected
                                        ? 'bg-[var(--z-selected)] text-[var(--z-fg)]'
                                        : 'text-[var(--z-fg)] hover:bg-[var(--z-hover)]'
                                }`}
                                onClick={() => onSelect(index)}
                                onMouseDown={(event) => event.preventDefault()} // Prevent blur on textarea
                            >
                                <span className="min-w-0 max-w-[40%] shrink-0 truncate font-medium">
                                    {suggestion.action ? (
                                        <span aria-hidden="true">{suggestion.action.expanded ? '▾ ' : '▸ '}</span>
                                    ) : null}
                                    {suggestion.label}
                                </span>
                                {suggestion.description ? (
                                    <span className="min-w-0 flex-1 truncate text-ui-base text-[var(--z-fg-subtlest)]">
                                        {suggestion.description}
                                    </span>
                                ) : null}
                            </button>
                        </Fragment>
                    )
                })}
            </div>
            {props.footerHint ? (
                <div className="flex items-center gap-2 border-t border-[var(--z-border)] px-4 py-3 text-ui-base text-[var(--z-fg-subtle)]">
                    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4 shrink-0 text-[var(--z-fg)]">
                        <circle cx="12" cy="12" r="10" />
                        <path d="M12 16v-4M12 8h.01" />
                    </svg>
                    <span>{props.footerHint}</span>
                </div>
            ) : null}
        </div>
    )
})