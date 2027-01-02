-- 0052_file_share_links.sql
-- Berry 2.2 W2-07 / P11 Phase 3: time-limited, revocable public share links
-- for delivered files (`file_share_links`).
--
-- Purely additive migration: older berry-hub binaries ignore this table on
-- rollback and keep serving existing `files` rows unchanged.
--
-- The plaintext share token is returned once by `POST /api/v1/files/{id}/share`
-- and never persisted: `token_hash` is the lowercase hex SHA-256 of the token.
-- Expiry, revocation and `max_downloads` are enforced on every `GET /s/{token}`.

CREATE TABLE `file_share_links` (
    `id` VARCHAR(64) NOT NULL,
    `file_id` VARCHAR(64) NOT NULL,
    `namespace` VARCHAR(64) NOT NULL,
    `created_by_user_id` VARCHAR(64) NULL,
    `token_hash` VARCHAR(64) NOT NULL,
    `expires_at` BIGINT NOT NULL,
    `max_downloads` INT NULL,
    `download_count` INT NOT NULL DEFAULT 0,
    `revoked_at` BIGINT NULL,
    `created_at` BIGINT NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uq_file_share_token_hash` (`token_hash`),
    KEY `idx_file_share_file` (`file_id`),
    KEY `idx_file_share_expires` (`expires_at`),
    KEY `idx_file_share_namespace` (`namespace`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
