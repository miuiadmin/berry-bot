-- 0051_turn_jobs_seq.sql
-- Berry 2.2 W1-03: stable FIFO ordering for the durable turn ledger.
--
-- `queued_at_ms` alone can tie for prompts enqueued in the same millisecond,
-- and `job_id` is a random hub id. This auto-increment column records true
-- insertion order so the hub scheduler selects queue heads deterministically.

ALTER TABLE `turn_jobs`
    ADD COLUMN `job_seq` BIGINT NOT NULL AUTO_INCREMENT AFTER `job_id`,
    ADD UNIQUE KEY `uq_turn_jobs_seq` (`job_seq`);
