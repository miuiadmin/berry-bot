-- 0022_session_active_turn.sql
--
-- The session's live turn, on the session row itself: the hub dispatches a
-- prompt with the identity it assigned (`active_turn_id`), the turn's own
-- `turn.started` writes when it began (`active_turn_started_at`), and the
-- command still waiting for the runner's `accepted` receipt
-- (`dispatched_command_id`). `active_prompt_message_id` is the projected
-- user message the turn runs. They are written in the same transaction as
-- the `turn.started` / `turn.ended` event and cleared together by
-- `turn.ended`.
--
-- Nullable and additive: the previous build ignores these columns and runs
-- against the migrated database.
ALTER TABLE `sessions`
    ADD COLUMN `active_turn_id` VARCHAR(128) NULL,
    ADD COLUMN `active_turn_started_at` BIGINT NULL,
    ADD COLUMN `dispatched_command_id` VARCHAR(128) NULL,
    ADD COLUMN `active_prompt_message_id` VARCHAR(64) NULL;
