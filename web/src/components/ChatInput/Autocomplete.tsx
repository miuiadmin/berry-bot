import { memo, useMemo } from 'react'
import type { Suggestion } from '@/hooks/useActiveSuggestions'
import { SuggestionMenu, type SuggestionSection } from '@/components/AssistantChat/composer/SuggestionMenu'

interface AutocompleteProps {
    suggestions: readonly Suggestion[]
    selectedIndex: number
    onSelect: (index: number) => void
    /** Localized labels for suggestion groups (commands / skills …). */
    groupLabels?: Record<string, string>
    /** Info-line under the list (shown while the query is only the trigger prefix). */
    footerHint?: string | null
    /** Optional localized listbox aria-label. */
    ariaLabel?: string
    loading?: boolean
    loadingMessage?: string
    error?: string | null
    empty?: boolean
    emptyMessage?: string
}

/**
 * Backward-compatible wrapper around the shared SuggestionMenu: takes a flat
 * suggestion list (with optional `group` ids) and renders it as a grouped menu.
 */
export const Autocomplete = memo(function Autocomplete(props: AutocompleteProps) {
    const { suggestions, groupLabels } = props
    const sections = useMemo<SuggestionSection[]>(() => {
        const result: SuggestionSection[] = []
        for (const suggestion of suggestions) {
            const id = suggestion.group ?? 'default'
            const title = suggestion.group ? groupLabels?.[suggestion.group] : undefined
            const last = result[result.length - 1]
            if (last && last.id === id) {
                last.items.push(suggestion)
            } else {
                result.push({ id, title, items: [suggestion] })
            }
        }
        return result
    }, [suggestions, groupLabels])

    return (
        <SuggestionMenu
            sections={sections}
            selectedIndex={props.selectedIndex}
            onSelect={props.onSelect}
            footerHint={props.footerHint}
            ariaLabel={props.ariaLabel}
            loading={props.loading}
            loadingMessage={props.loadingMessage}
            error={props.error}
            empty={props.empty}
            emptyMessage={props.emptyMessage}
        />
    )
})
