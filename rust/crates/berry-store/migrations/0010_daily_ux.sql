-- 0010: daily UX parity (B-07 title lock, B-08 archive purge, B-09 read state,
-- B-10 pin, B-04 message deletion tombstones).
--
-- * `sessions.pinned` / `pinned_at`: per-session pin flag (B-10). Pinned
--   sessions sort first in `GET /api/v1/sessions`.
-- * `sessions.title_locked`: set when a user manually renames a session
--   (B-07); automatic title suggestions never overwrite a locked title and
--   cleared titles release the lock so automatic generation may resume.
-- * `session_read_state`: per-caller read watermark (`last_read_seq`).
--   `reader` is `user:<userId>` for user tokens and `admin` for the static
--   admin token, so different callers keep independent read state.
-- * `deleted_messages`: tombstones for messages removed from the
--   `messages`/`message_search` projection (B-04). The event log
--   (`session_events`) is append-only and never rewritten.

ALTER TABLE `sessions`
    ADD COLUMN `pinned` TINYINT(1) NOT NULL DEFAULT 0,
    ADD COLUMN `pinned_at` BIGINT NULL,
    ADD COLUMN `title_locked` TINYINT(1) NOT NULL DEFAULT 0,
    ADD KEY `idx_sessions_pinned_updated` (`namespace`, `pinned`, `updated_at`);

CREATE TABLE `session_read_state` (
    `session_id` VARCHAR(64) NOT NULL,
    `namespace` VARCHAR(64) NOT NULL DEFAULT 'default',
    `reader` VARCHAR(128) NOT NULL,
    `user_id` VARCHAR(64) NULL,
    `last_read_seq` BIGINT NOT NULL DEFAULT 0,
    `last_read_at` BIGINT NOT NULL,
    PRIMARY KEY (`session_id`, `reader`),
    KEY `idx_session_read_state_reader` (`reader`),
    KEY `idx_session_read_state_namespace` (`namespace`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `deleted_messages` (
    `session_id` VARCHAR(64) NOT NULL,
    `message_id` VARCHAR(64) NOT NULL,
    `seq` BIGINT NOT NULL,
    `deleted_at` BIGINT NOT NULL,
    PRIMARY KEY (`session_id`, `message_id`),
    KEY `idx_deleted_messages_seq` (`session_id`, `seq`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
