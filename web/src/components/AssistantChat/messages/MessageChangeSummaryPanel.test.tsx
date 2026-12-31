import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { MessageChangeSummaryPanel } from './MessageChangeSummaryPanel'

afterEach(() => cleanup())

const summary = {
    files: 2,
    added: 11,
    removed: 2,
    paths: ['src/a.ts', 'docs/notes.md'],
    entries: [
        { path: 'src/a.ts', added: 9, removed: 0 },
        { path: 'docs/notes.md', added: 2, removed: 2 },
    ],
}

describe('MessageChangeSummaryPanel', () => {
    it('shows the collapsed turn summary and expands per-file rows with stats', () => {
        render(<I18nProvider><MessageChangeSummaryPanel summary={summary} sessionId="session-1" /></I18nProvider>)
        const card = screen.getByTestId('message-change-summary')
        expect(card).toHaveTextContent('2 files changed')
        expect(card).toHaveTextContent('+11')
        expect(card).toHaveTextContent('-2')
        expect(screen.queryByTestId('message-change-file')).toBeNull()

        const toggle = screen.getByTestId('message-change-summary-toggle')
        expect(toggle).toHaveAttribute('aria-expanded', 'false')
        fireEvent.click(toggle)
        expect(toggle).toHaveAttribute('aria-expanded', 'true')
        const rows = screen.getAllByTestId('message-change-file')
        expect(rows).toHaveLength(2)
        expect(rows[0]).toHaveTextContent('a.ts')
        expect(rows[0]).toHaveTextContent('src')
        expect(rows[0]).toHaveTextContent('+9')
        expect(rows[1]).toHaveTextContent('notes.md')
        expect(rows[1]).toHaveTextContent('+2')
        expect(rows[1]).toHaveTextContent('-2')
    })

    it('links each file to review diff or open the file preview', () => {
        const onOpenFile = vi.fn()
        render(
            <I18nProvider>
                <MessageChangeSummaryPanel summary={summary} sessionId="session-1" onOpenFile={onOpenFile} />
            </I18nProvider>
        )
        fireEvent.click(screen.getByTestId('message-change-summary-toggle'))
        const row = screen.getAllByTestId('message-change-file')[0]!
        fireEvent.click(within(row).getByText('Review'))
        expect(onOpenFile).toHaveBeenCalledWith('src/a.ts', 'diff')
        fireEvent.click(within(row).getByText('Open'))
        expect(onOpenFile).toHaveBeenCalledWith('src/a.ts', 'file')
    })

    it('falls back to plain file links when no open callback is provided', () => {
        render(<I18nProvider><MessageChangeSummaryPanel summary={summary} sessionId="session-1" /></I18nProvider>)
        fireEvent.click(screen.getByTestId('message-change-summary-toggle'))
        const links = screen.getAllByTestId('message-change-file')[0]!.querySelectorAll('a')
        expect(links[0]?.getAttribute('href')).toMatch(/^\/sessions\/session-1\/file\?path=/)
        expect(links[1]?.getAttribute('href')).toMatch(/origin=chat/)
    })

    it('renders nothing without changed files', () => {
        const { container } = render(
            <I18nProvider>
                <MessageChangeSummaryPanel summary={{ files: 0, added: 0, removed: 0, paths: [], entries: [] }} />
            </I18nProvider>
        )
        expect(container.firstChild).toBeNull()
    })
})
