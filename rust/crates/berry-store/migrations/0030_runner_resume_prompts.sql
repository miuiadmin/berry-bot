-- 0030: turns cut by a `resume` runner upgrade.
--
-- When a runner upgrade cuts running turns (mode `resume`), what each turn
-- was asked to do is kept here until that machine's runner reports the build
-- the upgrade asked for (`runner.hello` carrying that build's sha256) — a hub
-- restart between the cut and the runner coming back must not lose them.
-- Rows older than the resume window are pruned; a row is consumed when its
-- prompt is sent again.

CREATE TABLE `runner_resume_prompts` (
    `resume_id` BIGINT NOT NULL AUTO_INCREMENT,
    `machine_id` VARCHAR(64) NOT NULL,
    `session_id` VARCHAR(64) NOT NULL,
    `message_id` VARCHAR(128) NULL,
    `prompt` LONGTEXT NOT NULL,
    `attachments` LONGTEXT NULL,
    `target_sha256` VARCHAR(80) NOT NULL,
    `created_at` BIGINT NOT NULL,
    PRIMARY KEY (`resume_id`),
    KEY `idx_runner_resume_machine` (`machine_id`, `target_sha256`, `created_at`),
    KEY `idx_runner_resume_session` (`session_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
