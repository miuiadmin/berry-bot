-- 0048_turn_jobs.sql
-- Berry 2.2 W1-03: durable turn admission ledger (TurnJob).
--
-- One row per prompt attempt. The pure reducer in `berry-domain::admission`
-- computes each transition; this table stores the fenced result. A generated
-- `active_session_id` unique key makes "at most one leased/accepted/running/
-- cancelling job per session" a database invariant, not an in-memory rule.
--
-- Additive only: the legacy `session_prompt_queue` / `sessions.active_turn_*`
-- columns stay readable during the expand/dual-read window.

CREATE TABLE `turn_jobs` (
    `job_id` VARCHAR(128) NOT NULL,
    `session_id` VARCHAR(64) NOT NULL,
    `prompt_message_id` VARCHAR(64) NULL,
    `job_class` VARCHAR(16) NOT NULL DEFAULT 'interactive',
    `turn_id` VARCHAR(128) NULL,
    `attempt` INT NOT NULL DEFAULT 0,
    `revision` BIGINT NOT NULL DEFAULT 0,
    `phase` VARCHAR(16) NOT NULL,
    `blocked_by` VARCHAR(32) NULL,
    `lease_id` VARCHAR(128) NULL,
    `conn_id` BIGINT NULL,
    `leased_at_ms` BIGINT NULL,
    `lease_expires_at_ms` BIGINT NULL,
    `accepted_at_ms` BIGINT NULL,
    `started_at_ms` BIGINT NULL,
    `last_progress_at_ms` BIGINT NULL,
    `cancel_requested_at_ms` BIGINT NULL,
    `ended_at_ms` BIGINT NULL,
    `outcome` VARCHAR(16) NULL,
    `error_code` VARCHAR(128) NULL,
    `queued_at_ms` BIGINT NOT NULL,
    `first_leased_at_ms` BIGINT NULL,
    `created_at_ms` BIGINT NOT NULL,
    `updated_at_ms` BIGINT NOT NULL,
    `active_session_id` VARCHAR(64) GENERATED ALWAYS AS (
        CASE WHEN `phase` IN ('leased', 'accepted', 'running', 'cancelling')
             THEN `session_id` ELSE NULL END
    ) STORED,
    PRIMARY KEY (`job_id`),
    UNIQUE KEY `uq_turn_jobs_active_session` (`active_session_id`),
    UNIQUE KEY `uq_turn_jobs_prompt` (`session_id`, `prompt_message_id`),
    KEY `idx_turn_jobs_session_phase` (`session_id`, `phase`, `queued_at_ms`),
    KEY `idx_turn_jobs_phase_lease` (`phase`, `lease_expires_at_ms`),
    KEY `idx_turn_jobs_updated` (`updated_at_ms`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
