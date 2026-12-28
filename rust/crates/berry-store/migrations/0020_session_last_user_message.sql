-- 0020_session_last_user_message.sql
--
-- The old hub's `lastUserMessageAt`: when the user last sent a message in a
-- session. The session list orders by it (`lastUserMessageAt ?? createdAt`),
-- so only the user's own input moves a row — agent output, tool calls and
-- liveness never do. Absent (NULL) before any user input.
--
-- Backfilled from the projected messages already held: the latest user-role
-- row's original creation time per session (imported history keeps the time
-- it was written at).
ALTER TABLE `sessions` ADD COLUMN `last_user_message_at` BIGINT NULL;

UPDATE `sessions` s
JOIN (
    SELECT session_id, MAX(created_at) AS last_user_message_at
    FROM messages
    WHERE role = 'user'
    GROUP BY session_id
) m ON m.session_id = s.id
SET s.last_user_message_at = m.last_user_message_at
WHERE s.last_user_message_at IS NULL OR s.last_user_message_at < m.last_user_message_at;