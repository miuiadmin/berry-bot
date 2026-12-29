import { describe, expect, it } from 'vitest'
import { isTranscriptEventType, noteTranscriptEvent, noteTranscriptEventsFromSnapshot, transcriptSeqOf, transcriptSeqIn } from './transcript'

describe('transcript content classification', () => {
    it('counts conversation content and leaves live progress out', () => {
        // Content: what a person reads in the transcript — the hub's content list.
        for (const type of ['message.settled', 'notice', 'command.completed', 'artifact.image', 'artifact.diff', 'error.occurred', 'context.compaction.completed', 'plan.updated', 'goal.updated', 'permission.requested', 'question.requested']) {
            expect(isTranscriptEventType(type), type).toBe(true)
        }
        // Live progress and status: no new reading, no unread mark (a workflow-mode
        // session used to turn unread on every subagent / workflow update).
        for (const type of ['background.started', 'background.updated', 'background.finished', 'background.lost', 'subagent.started', 'subagent.updated', 'subagent.completed', 'workflow.started', 'workflow.updated', 'workflow.completed', 'thinking.settled', 'tool.started', 'message.delta', 'usage.updated', 'turn.ended']) {
            expect(isTranscriptEventType(type), type).toBe(false)
        }
    })

    it('a workflow update does not move the content revision; a settled message does', () => {
        const owner = {}
        noteTranscriptEvent(owner, 'sess-1', 1, 10)
        noteTranscriptEvent(owner, 'sess-1', 1, 40)
        expect(transcriptSeqIn(owner, 'sess-1', 1)).toBe(40)
        noteTranscriptEventsFromSnapshot(owner, 'sess-2', [
            { epoch: 1, seq: 5, payload: { type: 'workflow.updated' } },
            { epoch: 1, seq: 8, payload: { type: 'subagent.updated' } },
            { epoch: 1, seq: 9, payload: { type: 'background.updated' } },
            { epoch: 1, seq: 12, payload: { type: 'message.settled' } },
            { epoch: 1, seq: 13, payload: { type: 'workflow.completed' } },
        ])
        expect(transcriptSeqOf(owner, 'sess-2')).toBe(12)
    })
})
