import { describe, expect, it } from 'vitest'
import {
    workflowNoticeEvent,
    workflowNoticeSummary,
} from '@/chat/workflowNotice'

describe('workflowNoticeEvent', () => {
    it('projects a camelCase protocol record into a structured event', () => {
        const event = workflowNoticeEvent({
            workflowId: 'wf-1',
            name: 'release-check',
            status: 'running',
            phases: [
                { index: 0, title: 'lint', status: 'completed' },
                { index: 1, title: 'test', status: 'in_progress', detail: 'running suite' },
            ],
            background: true,
        }, 'workflow.updated')
        expect(event).toEqual({
            type: 'workflow',
            workflowId: 'wf-1',
            name: 'release-check',
            status: 'running',
            phases: [
                { index: 0, title: 'lint', status: 'completed' },
                { index: 1, title: 'test', status: 'running', detail: 'running suite' },
            ],
            background: true,
        })
    })

    it('accepts snake_case records and falls back to the event type for status', () => {
        const event = workflowNoticeEvent({
            workflow_id: 'wf-2',
            description: 'nightly sweep',
            phases: [{ title: 'scan' }],
            return_value: 'ok',
        }, 'workflow.completed')
        expect(event).toEqual({
            type: 'workflow',
            workflowId: 'wf-2',
            description: 'nightly sweep',
            status: 'completed',
            phases: [{ index: 0, title: 'scan' }],
            returnValue: 'ok',
        })
    })

    it('keeps failure details and rejects records without an id', () => {
        expect(workflowNoticeEvent({ status: 'failed' }, 'workflow.failed')).toBeNull()
        const failed = workflowNoticeEvent({
            workflowId: 'wf-3',
            name: 'deploy',
            status: 'failed',
            error: 'boom',
        }, 'workflow.failed')
        expect(failed).toEqual({
            type: 'workflow',
            workflowId: 'wf-3',
            name: 'deploy',
            status: 'failed',
            phases: [],
            error: 'boom',
        })
    })
})

describe('workflowNoticeSummary', () => {
    it('keeps the legacy readable sentence for outlines and compact contexts', () => {
        const event = workflowNoticeEvent({
            workflowId: 'wf-1',
            name: 'release-check',
            status: 'backgrounded',
            phases: [
                { index: 0, title: 'lint', status: 'completed' },
                { index: 1, title: 'test', status: 'pending' },
            ],
        }, 'workflow.backgrounded')
        expect(event).not.toBeNull()
        expect(workflowNoticeSummary(event!)).toBe('Workflow "release-check" backgrounded (1/2 phases)')
    })

    it('falls back to the id and appends the error', () => {
        expect(workflowNoticeSummary({
            type: 'workflow',
            workflowId: 'wf-raw',
            status: 'failed',
            phases: [],
            error: 'boom',
        })).toBe('Workflow "wf-raw" failed — boom')
    })
})