-- 0017_session_transcript_seq.sql
--
-- Where a session's visible transcript last changed, in the journal's seq
-- space (the same space as last_seq / read_state.last_read_seq). The old Web
-- marks a session unread when its content revision is past the read watermark;
-- this column lets that revision ignore streaming-only events (thinking
-- deltas, tool ticks, usage) that are not new reading.
ALTER TABLE `sessions` ADD COLUMN `transcript_seq` BIGINT NOT NULL DEFAULT 0;

UPDATE `sessions` s SET `transcript_seq` = COALESCE((
    SELECT MAX(e.seq) FROM `session_events` e
    WHERE e.session_id = s.id AND e.epoch = s.epoch AND e.event_type IN (
        'message.settled', 'notice', 'artifact.image', 'artifact.diff',
        'error.occurred', 'error.retry', 'error.resolved',
        'context.compaction.started', 'context.compaction.summary',
        'context.compaction.completed', 'context.compaction.failed',
        'plan.updated', 'plan.removed',
        'goal.command', 'goal.updated', 'goal.cleared',
        'background.started', 'background.updated', 'background.finished',
        'background.lost', 'background.attention',
        'subagent.started', 'subagent.updated', 'subagent.completed',
        'subagent.failed', 'subagent.cancelled',
        'workflow.started', 'workflow.updated', 'workflow.backgrounded',
        'workflow.completed', 'workflow.failed', 'workflow.cancelled', 'workflow.removed',
        'permission.requested', 'permission.resolved', 'permission.cancelled',
        'question.requested', 'question.resolved', 'question.cancelled'
    )
), 0);
