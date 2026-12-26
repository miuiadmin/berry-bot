-- 0007: session modes (D-03) + full session_state projection (B-11 / D-04..D-12).
--
-- `sessions.permission_mode` / `sessions.interaction_mode` hold the session's
-- effective modes (canonical legacy `shared/src/modes.ts` vocabulary). They
-- are updated by `POST /api/v1/sessions/{id}/mode` and kept in sync when a
-- `session.mode.changed` event is appended.
--
-- `session_state` is the persisted projection of each session's current-epoch
-- event log. The original columns (goal / plan / background / subagents /
-- usage / pending_permissions) are kept; the additional columns hold the rest
-- of the projected state (`workflows`, `questions`, `goal_commands`, folded
-- `errors` / `notices`, `compactions`, `prompts`, `waiting`, `mode`, `turns`,
-- `active_turn`, `usage_round_summaries`, `rate_limit`, `state`).

ALTER TABLE `sessions`
    ADD COLUMN `permission_mode` VARCHAR(32) NULL,
    ADD COLUMN `interaction_mode` VARCHAR(32) NULL;

ALTER TABLE `session_state`
    ADD COLUMN `workflows` LONGTEXT NULL,
    ADD COLUMN `questions` LONGTEXT NULL,
    ADD COLUMN `goal_commands` LONGTEXT NULL,
    ADD COLUMN `errors` LONGTEXT NULL,
    ADD COLUMN `notices` LONGTEXT NULL,
    ADD COLUMN `compactions` LONGTEXT NULL,
    ADD COLUMN `prompts` LONGTEXT NULL,
    ADD COLUMN `waiting` LONGTEXT NULL,
    ADD COLUMN `mode` LONGTEXT NULL,
    ADD COLUMN `turns` LONGTEXT NULL,
    ADD COLUMN `active_turn` LONGTEXT NULL,
    ADD COLUMN `usage_round_summaries` LONGTEXT NULL,
    ADD COLUMN `rate_limit` LONGTEXT NULL,
    ADD COLUMN `state` LONGTEXT NULL,
    ADD COLUMN `tools` LONGTEXT NULL,
    ADD COLUMN `images` LONGTEXT NULL,
    ADD COLUMN `diffs` LONGTEXT NULL;