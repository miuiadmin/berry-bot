import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { WorkflowNoticeEvent } from '@/chat/types'
import { I18nProvider } from '@/lib/i18n-context'
import { WorkflowNoticeCard } from './WorkflowNoticeCard'

function workflow(overrides: Partial<WorkflowNoticeEvent> = {}): WorkflowNoticeEvent {
    return {
        type: 'workflow',
        workflowId: 'wf-call_123',
        name: 'release-check',
        status: 'backgrounded',
        phases: [
            { index: 0, title: 'lint', status: 'completed' },
            { index: 1, title: 'test', status: 'running' },
        ],
        ...overrides,
    }
}

function show(event: WorkflowNoticeEvent) {
    return render(<I18nProvider><WorkflowNoticeCard event={event} /></I18nProvider>)
}

describe('WorkflowNoticeCard', () => {
    it('renders a backgrounded workflow as a compact notice card with localized status and progress', () => {
        const { container } = show(workflow())
        const card = container.querySelector('[data-notice-card="true"]')
        expect(card).not.toBeNull()
        expect(card).toHaveAttribute('data-notice-tone', 'info')
        expect(card).toHaveAttribute('data-state', 'backgrounded')
        expect(card).toHaveTextContent('release-check')
        expect(card).toHaveTextContent('In background · 1/2 phases')
        expect(screen.queryByTestId('workflow-notice-details')).toBeNull()

        const toggle = screen.getByRole('button', { name: 'Expand workflow details' })
        expect(toggle).toHaveAttribute('aria-expanded', 'false')
        fireEvent.click(toggle)
        expect(toggle).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByTestId('workflow-notice-details')).toBeInTheDocument()
        expect(screen.getAllByTestId('workflow-notice-phase')).toHaveLength(2)
        expect(screen.getByText('lint')).toBeInTheDocument()
        expect(screen.getByText('wf-call_123')).toBeInTheDocument()
    })

    it('opens failed workflows by default and exposes the error with the error tone', () => {
        const { container } = show(workflow({ status: 'failed', error: 'phase test crashed' }))
        const card = container.querySelector('[data-notice-card="true"]')
        expect(card).toHaveAttribute('data-notice-tone', 'error')
        expect(card).toHaveTextContent('Failed · 1/2 phases')
        expect(screen.getByTestId('workflow-notice-error')).toHaveTextContent('phase test crashed')
    })

    it('uses the success tone for completed workflows and shows the result when expanded', () => {
        const { container } = show(workflow({ status: 'completed', returnValue: 'all green' }))
        const card = container.querySelector('[data-notice-card="true"]')
        expect(card).toHaveAttribute('data-notice-tone', 'success')
        expect(card).toHaveTextContent('Completed · 1/2 phases')
        fireEvent.click(screen.getByRole('button', { name: 'Expand workflow details' }))
        expect(screen.getByTestId('workflow-notice-result')).toHaveTextContent('all green')
    })

    it('uses the localized workflow label instead of the raw id when the record has no name', () => {
        const { container } = show(workflow({
            name: undefined,
            phases: [{ index: 0, title: '', status: 'pending' }],
        }))
        const card = container.querySelector('[data-notice-card="true"]')
        expect(card).toHaveTextContent('Workflow')
        expect(card).toHaveTextContent('In background · 0/1 phases')
        expect(card).not.toHaveTextContent('wf-call_123')
        fireEvent.click(screen.getByRole('button', { name: 'Expand workflow details' }))
        expect(screen.getByText('Phase 1')).toBeInTheDocument()
        expect(screen.getByText('wf-call_123')).toBeInTheDocument()
    })
})