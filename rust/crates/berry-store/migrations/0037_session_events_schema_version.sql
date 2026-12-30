-- A-13 / S-17: persist each event's wire schema_version instead of re-labelling
-- every row with the current constant on read. Upcasting (when v2 arrives) needs
-- the original version the producer wrote; older rows default to 1.
ALTER TABLE `session_events`
    ADD COLUMN `schema_version` SMALLINT UNSIGNED NOT NULL DEFAULT 1 AFTER `event_id`;
