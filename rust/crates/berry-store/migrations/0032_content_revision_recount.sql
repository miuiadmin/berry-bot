-- The content revision (`transcript_seq`) now counts conversation content only:
-- message.settled, notice, command.completed, artifact.*, error.occurred,
-- context.compaction.*, plan.*, goal.*, permission.*, question.*. Background,
-- subagent and workflow progress events no longer move it, so a conversation
-- the person has read does not turn unread again because a background job
-- reported progress (2026-12-29). Recompute the stored revision from the log
-- so existing rows agree with the new definition.
UPDATE sessions s
SET s.transcript_seq = COALESCE((
    SELECT MAX(e.seq)
    FROM session_events e
    WHERE e.session_id = s.id
      AND e.epoch = s.epoch
      AND e.event_type IN (
        'message.settled', 'notice', 'command.completed', 'artifact.image',
        'artifact.diff', 'error.occurred', 'context.compaction.started',
        'context.compaction.summary', 'context.compaction.completed',
        'context.compaction.failed', 'plan.updated', 'plan.removed',
        'goal.command', 'goal.updated', 'goal.cleared',
        'permission.requested', 'permission.resolved', 'permission.cancelled',
        'question.requested', 'question.resolved', 'question.cancelled'
      )
), 0);
