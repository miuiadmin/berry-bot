-- Session drafts: what the page's composer keeps for a session before it is
-- sent. Several per session; `attachments` is a JSON array of AttachmentRef
-- (`fileId`, `filename`, `mime`, `size`) naming files of `files`.
--
-- * Deleted with its session (`delete_session_in_tx`).
-- * `session_scratchlist` (F-03) stays as it was: the single draft of the
--   earlier protocol.

CREATE TABLE `session_drafts` (
    `id` VARCHAR(64) NOT NULL,
    `session_id` VARCHAR(64) NOT NULL,
    `content` LONGTEXT NOT NULL,
    `attachments` LONGTEXT NULL,
    `created_at` BIGINT NOT NULL,
    `updated_at` BIGINT NOT NULL,
    PRIMARY KEY (`id`),
    KEY `idx_session_drafts_session` (`session_id`, `created_at`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
