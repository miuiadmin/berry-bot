import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { ComposerStatusCapsules } from './ComposerStatusCapsules'

afterEach(() => cleanup())

describe('ComposerStatusCapsules', () => {
    it('shows completed todo progress and file changes like ZCode', () => {
        const todos = Array.from({ length: 7 }, (_, index) => ({
            id: String(index),
            content: `task ${index}`,
            status: 'completed' as const,
            priority: 'medium' as const,
        }))
        render(
            <I18nProvider>
                <ComposerStatusCapsules
                    todos={todos}
                    fileChanges={{ files: 2, added: 11, removed: 2, paths: ['a.ts', 'b.ts'] }}
                />
            </I18nProvider>
        )
        const todo = screen.getByTestId('composer-todo-capsule')
        expect(todo).toHaveTextContent('Completed')
        expect(todo).toHaveTextContent('7/7')
        const files = screen.getByTestId('composer-files-capsule')
        expect(files).toHaveTextContent('2 files changed')
        expect(files).toHaveTextContent('+11')
        expect(files).toHaveTextContent('-2')
        expect(files).toHaveAttribute('title', 'a.ts\nb.ts')
    })

    it('renders nothing when there is no todo list and no file change', () => {
        const { container } = render(
            <I18nProvider>
                <ComposerStatusCapsules todos={[]} fileChanges={{ files: 0, added: 0, removed: 0 }} />
            </I18nProvider>
        )
        expect(container.querySelector('[data-testid="composer-status-capsules"]')).toBeNull()
    })
})
