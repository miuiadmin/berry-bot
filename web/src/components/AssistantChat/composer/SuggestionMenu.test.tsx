import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SuggestionMenu } from './SuggestionMenu'

afterEach(cleanup)

const item = (label: string, key = label) => ({ key, text: label, label })

describe('SuggestionMenu', () => {
    it('renders grouped sections with a localized listbox and activedescendant', () => {
        const onSelect = vi.fn()
        render(
            <SuggestionMenu
                ariaLabel="建议"
                id="sug"
                sections={[
                    { id: 'commands', title: 'Commands', items: [item('/plan'), item('/review')] },
                    { id: 'skills', title: 'Skills', items: [item('$deploy')] },
                ]}
                selectedIndex={1}
                onSelect={onSelect}
                footerHint="Choose capability"
            />,
        )
        const listbox = screen.getByRole('listbox', { name: '建议' })
        expect(listbox).toHaveAttribute('aria-activedescendant', 'sug-option-1')
        expect(screen.getByText('Commands')).toBeInTheDocument()
        expect(screen.getByText('Skills')).toBeInTheDocument()
        const selected = screen.getByText('/review').closest('button')!
        expect(selected).toHaveAttribute('aria-selected', 'true')
        fireEvent.click(screen.getByText('$deploy'))
        expect(onSelect).toHaveBeenCalledWith(2)
        expect(screen.getByText('Choose capability')).toBeInTheDocument()
    })

    it('shows loading, error and empty state rows when there are no items', () => {
        const { rerender } = render(
            <SuggestionMenu sections={[]} selectedIndex={-1} onSelect={() => {}} loading loadingMessage="正在加载建议…" />,
        )
        expect(screen.getByRole('listbox')).toHaveAttribute('aria-busy', 'true')
        expect(screen.getByText('正在加载建议…')).toBeInTheDocument()

        rerender(
            <SuggestionMenu sections={[]} selectedIndex={-1} onSelect={() => {}} error="无法加载建议" />,
        )
        expect(screen.getByText('无法加载建议')).toBeInTheDocument()
        expect(screen.getByRole('listbox')).not.toHaveAttribute('aria-busy')

        rerender(
            <SuggestionMenu sections={[]} selectedIndex={-1} onSelect={() => {}} empty emptyMessage="没有匹配的建议" />,
        )
        expect(screen.getByText('没有匹配的建议')).toBeInTheDocument()
    })

    it('renders nothing when there is no content and no state to show', () => {
        const { container } = render(<SuggestionMenu sections={[]} selectedIndex={-1} onSelect={() => {}} />)
        expect(container.firstChild).toBeNull()
    })
})