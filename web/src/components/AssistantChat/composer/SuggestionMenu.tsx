import { memo, useEffect, useId, useRef, useState, type CSSProperties } from 'react'
import type { Suggestion, SuggestionSectionData } from '@/hooks/useActiveSuggestions'

/** A section rendered inside the suggestion panel. */
export type SuggestionSection = SuggestionSectionData

export interface SuggestionMenuProps {
    /** Grouped rows, in display order. Flat indices follow the item order across sections. */
    sections: readonly SuggestionSection[]
    /** Flat index of the highlighted/selected suggestion (-1 for none). */
    selectedIndex: number
    onSelect: (index: number) => void
    /** Optional pointer hover callback with the flat index of the hovered row. */
    onHover?: (index: number) => void
    /** Info-line under the list (shown while the query is only the trigger prefix). */
    footerHint?: string | null
    /** Localized accessible name for the listbox. */
    ariaLabel?: string
    /** Optional base id; option rows are `${id}-option-${index}` (aria-activedescendant). */
    id?: string
    /** Show a loading state row when there are no items yet. */
    loading?: boolean
    loadingMessage?: string
    /** Error state row text (shown when there are no items). */
    error?: string | null
    /** Show an empty state row when there are no items. */
    empty?: boolean
    emptyMessage?: string
}

const SCROLL_FADE_MASK = 'linear-gradient(to bottom, transparent 0, #000 24px, #000 calc(100% - 24px), transparent 100%)'

/**
 * ZCode-style suggestion panel shared by `/`, `@`, `$` menus: one rounded
 * menu card with grouped sections, compact rows (label + single-line
 * description), loading/error/empty state rows, scroll fades and an optional
 * info footer.
 */
export const SuggestionMenu = memo(function SuggestionMenu(props: SuggestionMenuProps) {
    const {
        sections,
        selectedIndex,
        onSelect,
        onHover,
        ariaLabel = 'Suggestions',
        loading = false,
        loadingMessage,
        error = null,
        empty = false,
        emptyMessage,
    } = props
    const listRef = useRef<HTMLDivElement>(null)
    const generatedId = useId()
    const listId = props.id ?? `suggestion-list-${generatedId}`
    const [scrollable, setScrollable] = useState(false)

    let itemCount = 0
    let hasSectionState = false
    for (const section of sections) {
        itemCount += section.items.length
        if (section.state) hasSectionState = true
    }
    const showFallbackState = itemCount === 0 && !hasSectionState && (loading || error !== null || empty)
    const visible = itemCount > 0 || hasSectionState || showFallbackState

    useEffect(() => {
        if (selectedIndex < 0 || selectedIndex >= itemCount) return
        const listEl = listRef.current
        if (!listEl) return
        const selectedEl = listEl.querySelector<HTMLElement>(
            `[data-suggestion-index="${selectedIndex}"]`
        )
        selectedEl?.scrollIntoView?.({ block: 'nearest' })
    }, [selectedIndex, itemCount])

    // Track overflow so the 24px top/bottom fade mask only applies when the
    // list actually scrolls (short lists must stay fully opaque).
    useEffect(() => {
        if (!visible) return
        const listEl = listRef.current
        if (!listEl) return
        const update = () => {
            setScrollable(listEl.scrollHeight > listEl.clientHeight + 1)
        }
        update()
        if (typeof ResizeObserver === 'undefined') return
        const observer = new ResizeObserver(update)
        observer.observe(listEl)
        return () => observer.disconnect()
    }, [visible, itemCount, hasSectionState, showFallbackState])

    if (!visible) {
        return null
    }

    const selectedOptionId = selectedIndex >= 0 && selectedIndex < itemCount
        ? `${listId}-option-${selectedIndex}`
        : undefined

    const listStyle: CSSProperties | undefined = scrollable
        ? { maskImage: SCROLL_FADE_MASK, WebkitMaskImage: SCROLL_FADE_MASK }
        : undefined

    let runningIndex = 0

    return (
        <div
            className="mb-1 flex flex-col overflow-hidden rounded-2xl border border-[var(--z-border)] bg-[var(--z-menu)] shadow-xs"
        >
            <div
                ref={listRef}
                id={listId}
                role="listbox"
                aria-label={ariaLabel}
                aria-activedescendant={selectedOptionId}
                aria-busy={loading || undefined}
                tabIndex={-1}
                style={listStyle}
                className="berry-hide-scrollbar max-h-56 overflow-y-auto px-1 py-[3px] [overflow-anchor:none] focus:outline-none"
            >
                {showFallbackState ? (
                    <StateRow
                        status={loading ? 'loading' : error !== null ? 'error' : 'empty'}
                        message={loading ? loadingMessage : error !== null ? error : emptyMessage}
                    />
                ) : null}
                {sections.map((section) => {
                    const sectionKey = `${section.id}-${runningIndex}`
                    const showHeader = Boolean(section.title) && (section.items.length > 0 || Boolean(section.state))
                    return (
                        <div key={sectionKey} role="group" aria-label={section.title || undefined}>
                            {showHeader ? (
                                <div
                                    role="presentation"
                                    className="flex h-8 items-center px-3 text-ui-base font-semibold uppercase tracking-wide text-[var(--z-fg-subtle)]"
                                >
                                    {section.title}
                                </div>
                            ) : null}
                            {section.state ? (
                                <StateRow status={section.state.status} message={section.state.message} />
                            ) : null}
                            {section.items.map((suggestion) => {
                                const index = runningIndex
                                runningIndex += 1
                                const selected = index === selectedIndex
                                const disabled = Boolean(suggestion.disabled)
                                return (
                                    <button
                                        key={suggestion.key}
                                        id={`${listId}-option-${index}`}
                                        type="button"
                                        role="option"
                                        aria-selected={selected}
                                        aria-disabled={disabled || undefined}
                                        disabled={disabled}
                                        data-suggestion-index={index}
                                        data-suggestion-group={suggestion.group}
                                        aria-expanded={suggestion.action?.expanded}
                                        className={`flex h-8 w-full items-center gap-3 rounded-xl px-3 text-left text-ui-base transition-colors ${
                                            disabled
                                                ? 'cursor-not-allowed opacity-50'
                                                : selected
                                                    ? 'cursor-pointer bg-[var(--z-selected)] text-[var(--z-fg)]'
                                                    : 'cursor-pointer text-[var(--z-fg)] hover:bg-[var(--z-hover)]'
                                        }`}
                                        onClick={() => {
                                            if (disabled) return
                                            onSelect(index)
                                        }}
                                        onMouseEnter={() => {
                                            if (!disabled) onHover?.(index)
                                        }}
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
                                )
                            })}
                        </div>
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

function StateRow({ status, message }: { status: 'loading' | 'error' | 'empty'; message?: string }) {
    const fallback = status === 'loading'
        ? 'Loading suggestions…'
        : status === 'error'
            ? "Couldn't load suggestions"
            : 'No matching suggestions'
    return (
        <div
            role={status === 'error' ? 'alert' : 'status'}
            aria-live="polite"
            data-suggestion-state={status}
            className={`flex h-10 items-center gap-2 px-3 text-ui-base ${
                status === 'error' ? 'text-[var(--z-destructive)]' : 'text-[var(--z-fg-subtle)]'
            }`}
        >
            {status === 'loading' ? (
                <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none"
                >
                    <path d="M12 3a9 9 0 1 0 9 9" />
                </svg>
            ) : null}
            {status === 'error' ? (
                <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4 shrink-0">
                    <circle cx="12" cy="12" r="10" />
                    <path d="M12 8v4M12 16h.01" />
                </svg>
            ) : null}
            <span className="min-w-0 flex-1 truncate">{message || fallback}</span>
        </div>
    )
}
