-- 0044: file relay, delivery metadata, TTL expiration and chunked upload purpose (P10 / 2.2-W2-07).
--
-- Purely additive migration: older berry-hub binaries ignore these columns on
-- rollback (`hub-rollback.sh`) because every column has a safe default or NULL.

ALTER TABLE `files`
    ADD COLUMN `purpose` VARCHAR(32) NOT NULL DEFAULT 'user_upload',
    ADD COLUMN `source_machine_id` VARCHAR(64) NULL,
    ADD COLUMN `title` VARCHAR(255) NULL,
    ADD COLUMN `expires_at` BIGINT NULL,
    ADD COLUMN `pinned` TINYINT(1) NOT NULL DEFAULT 0,
    ADD KEY `idx_files_expires` (`pinned`, `expires_at`),
    ADD KEY `idx_files_session_purpose` (`session_id`, `purpose`, `created_at`);

ALTER TABLE `file_uploads`
    ADD COLUMN `purpose` VARCHAR(32) NOT NULL DEFAULT 'user_upload',
    ADD COLUMN `source_machine_id` VARCHAR(64) NULL,
    ADD COLUMN `title` VARCHAR(255) NULL,
    ADD COLUMN `expires_at` BIGINT NULL;
