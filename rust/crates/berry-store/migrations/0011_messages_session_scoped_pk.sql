-- 0011_messages_session_scoped_pk.sql
--
-- Regression fix (W1.5 real-browser smoke, 2026-12-27):
-- Per-session runner stream ids are deterministic (`msg-turn_1`, ...), so two
-- sessions in one hub produce the same projected message id. The original
-- global PRIMARY KEY (id) made `INSERT ... ON DUPLICATE KEY UPDATE` overwrite
-- another session's assistant row and hide the new session's message.
-- Scope the primary key by session: `(session_id, id)`. Every query already
-- filters by session_id (get/list/delete/search join); `uq_messages_local`
-- and `idx_messages_session_seq` remain valid.
ALTER TABLE `messages`
    DROP PRIMARY KEY,
    ADD PRIMARY KEY (`session_id`, `id`);
