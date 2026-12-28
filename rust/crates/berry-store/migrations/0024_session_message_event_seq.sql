-- 0024_session_message_event_seq.sql
--
-- A projected message's place on the session timeline, in the journal's seq
-- space (the same (epoch, seq) as session_events / last_seq / read_state):
-- the `message.settled` event for an answer, the `turn.started` event for a
-- prompt the runner took (the same moment `invoked_at` records), the
-- `prompt.queued` event for a prompt still waiting. The timeline endpoint
-- pages messages, tool calls and thinking blocks together with one
-- (epoch, seq) cursor using this column.
--
-- Additive: a nullable column and an index. The previous build ignores it
-- (rows it projects simply have `event_seq = NULL`; the timeline falls back
-- to locating such rows by their timestamp).
ALTER TABLE `messages`
    ADD COLUMN `event_seq` BIGINT NULL,
    ADD KEY `idx_messages_session_event_seq` (`session_id`, `event_seq`);

-- Answers: the settled event carries the message's timestamp (projection
-- sets created_at = event.timestamp). Restrict to the session's current epoch.
UPDATE `messages` m
JOIN `session_events` e
  ON e.session_id = m.session_id
 AND e.event_type = 'message.settled'
 AND e.timestamp = m.created_at
JOIN `sessions` s
  ON s.id = m.session_id AND s.epoch = e.epoch
SET m.event_seq = e.seq
WHERE m.role = 'assistant' AND m.event_seq IS NULL;

-- User prompts the runner took: invoked_at is the turn.started timestamp.
UPDATE `messages` m
JOIN `session_events` e
  ON e.session_id = m.session_id
 AND e.event_type = 'turn.started'
 AND e.timestamp = m.invoked_at
JOIN `sessions` s
  ON s.id = m.session_id AND s.epoch = e.epoch
SET m.event_seq = e.seq
WHERE m.role = 'user' AND m.event_seq IS NULL AND m.invoked_at IS NOT NULL;

-- User prompts still waiting in the queue (or cancelled before a turn):
-- their enqueue event names the client message id.
UPDATE `messages` m
JOIN `session_events` e
  ON e.session_id = m.session_id
 AND e.event_type = 'prompt.queued'
 AND JSON_UNQUOTE(JSON_EXTRACT(e.payload, '$.clientMessageId')) = m.id
JOIN `sessions` s
  ON s.id = m.session_id AND s.epoch = e.epoch
SET m.event_seq = e.seq
WHERE m.role = 'user' AND m.event_seq IS NULL;