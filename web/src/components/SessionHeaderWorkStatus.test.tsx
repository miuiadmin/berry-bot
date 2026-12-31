import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { SessionHeaderWorkStatus } from './SessionHeaderWorkStatus'

afterEach(() => cleanup())

describe('SessionHeaderWorkStatus', () => {
    it('shows todo progress and latest-turn file changes in the session top bar', () => {
        const todos = Array.from({ length: 7 }, (_, index) => ({
            id: String(index),
            content: `task ${index}`,
            status: 'completed' as const,
            priority: 'medium' as const,
        }))
        render(
            <I18nProvider>
                <SessionHeaderWorkStatus
                    todos={todos}
                    fileChanges={{ files: 2, added: 11, removed: 2, paths: ['a.ts', 'b.ts'], entries: [{ path: 'a.ts', added: 9, removed: 0 }, { path: 'b.ts', added: 2, removed: 2 }] }}
                />
            </I18nProvider>
        )
        const todo = screen.getByTestId('session-header-todos')
        expect(todo).toHaveTextContent('Completed')
        expect(todo).toHaveTextContent('7/7')
        const files = screen.getByTestId('session-header-files')
        expect(files).toHaveTextContent('2 files changed')
        expect(files).toHaveTextContent('+11')
        expect(files).toHaveTextContent('−2')
        expect(files).toHaveAttribute('title', 'a.ts\nb.ts')
    })

    it('renders nothing when there is no todo list and no file change', () => {
        const { container } = render(
            <I18nProvider>
                <SessionHeaderWorkStatus todos={[]} fileChanges={{ files: 0, added: 0, removed: 0, paths: [], entries: [] }} />
            </I18nProvider>
        )
        expect(container.querySelector('[data-testid="session-header-work-status"]')).toBeNull()
    })
})
