-- 0014: deleted_sessions — tombstones for sessions removed on this hub.
--
-- A session deleted here (by a person, or by the archived-session purge)
-- stays deleted: an import of the old installation, which still has it,
-- must not bring it back. `deleted_messages` is the same idea one level
-- down; those rows go with the session's, this one stays.

CREATE TABLE `deleted_sessions` (
    `session_id` VARCHAR(64) NOT NULL,
    `deleted_at` BIGINT NOT NULL,
    PRIMARY KEY (`session_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
