-- 0050_turn_jobs_command_id.sql
-- Berry 2.2 W1-03: link a TurnJob to the hub command that offered it, so
-- runner command receipts (`accepted`/`duplicate`) can reconcile the exact
-- ledger row without scanning by session/lease.

ALTER TABLE `turn_jobs`
    ADD COLUMN `command_id` VARCHAR(128) NULL AFTER `prompt_message_id`,
    ADD KEY `idx_turn_jobs_command` (`command_id`);
