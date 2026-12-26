-- 0008: files / attachments / chunked uploads / scratchlist (F-01..F-05).
--
-- Extends the baseline `files` table with namespace scoping, ownership and
-- status/metadata columns. The `files` row is metadata only: bytes live in
-- content-addressed blobs on the hub filesystem (`BERRY_BLOB_DIR/<sha[..2]>/<sha>`)
-- and `storage_key` holds the SHA-256 content key. Filenames are never used
-- as filesystem paths.
--
-- `file_uploads` + `file_upload_chunks` back the chunked upload API. Chunk
-- bytes are staged under `BERRY_BLOB_DIR/uploads/<upload_id>/<index>.part`.
--
-- `session_scratchlist` is a per-session singleton draft (content + attachment
-- references validated against `files`).
--
-- `session_prompt_queue.attachments` persists the validated attachment refs
-- of a queued prompt so a later dispatch can hand them to the runner.

ALTER TABLE `files`
    ADD COLUMN `namespace` VARCHAR(64) NOT NULL DEFAULT 'default',
    ADD COLUMN `user_id` VARCHAR(64) NULL,
    ADD COLUMN `status` VARCHAR(16) NOT NULL DEFAULT 'complete',
    ADD COLUMN `metadata` LONGTEXT NULL,
    ADD COLUMN `updated_at` BIGINT NOT NULL DEFAULT 0,
    ADD KEY `idx_files_namespace` (`namespace`, `created_at`),
    ADD KEY `idx_files_sha256` (`sha256`),
    ADD KEY `idx_files_user` (`user_id`);

ALTER TABLE `session_prompt_queue`
    ADD COLUMN `attachments` LONGTEXT NULL;

CREATE TABLE `file_uploads` (
    `id` VARCHAR(64) NOT NULL,
    `namespace` VARCHAR(64) NOT NULL DEFAULT 'default',
    `user_id` VARCHAR(64) NULL,
    `session_id` VARCHAR(64) NULL,
    `filename` VARCHAR(255) NOT NULL,
    `mime` VARCHAR(128) NOT NULL,
    `size` BIGINT NULL,
    `sha256` VARCHAR(64) NULL,
    `chunk_size` INT NOT NULL,
    `total_chunks` INT NULL,
    `received_chunks` INT NOT NULL DEFAULT 0,
    `received_bytes` BIGINT NOT NULL DEFAULT 0,
    `status` VARCHAR(16) NOT NULL DEFAULT 'uploading',
    `created_at` BIGINT NOT NULL,
    `updated_at` BIGINT NOT NULL,
    PRIMARY KEY (`id`),
    KEY `idx_file_uploads_namespace` (`namespace`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `file_upload_chunks` (
    `upload_id` VARCHAR(64) NOT NULL,
    `chunk_index` INT NOT NULL,
    `size` INT NOT NULL,
    `sha256` VARCHAR(64) NOT NULL,
    `created_at` BIGINT NOT NULL,
    PRIMARY KEY (`upload_id`, `chunk_index`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `session_scratchlist` (
    `id` VARCHAR(64) NOT NULL,
    `session_id` VARCHAR(64) NOT NULL,
    `namespace` VARCHAR(64) NOT NULL DEFAULT 'default',
    `content` LONGTEXT NOT NULL,
    `attachments` LONGTEXT NOT NULL,
    `updated_at` BIGINT NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uq_session_scratchlist_session` (`session_id`),
    KEY `idx_session_scratchlist_namespace` (`namespace`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;