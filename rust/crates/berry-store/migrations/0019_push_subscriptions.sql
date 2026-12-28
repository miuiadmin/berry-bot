-- Web Push: the browsers that asked to be woken by this hub (RFC 8030).
-- One row per push subscription; `devices` above it holds the native push
-- tokens (FCM / APNs) and stays as it was.
--
-- The push service's endpoint is long and differs per service, so the row is
-- keyed on the hex SHA-256 of it, as `devices` is keyed on its token's hash.
-- `user_id` is `NULL` for a subscription made with the admin token.
-- `failures` counts the sends the push service refused in a row; a send it
-- answers 404 or 410 for removes the row (the browser is gone).

CREATE TABLE `push_subscriptions` (
    `endpoint_hash` CHAR(64) NOT NULL,
    `endpoint` TEXT NOT NULL,
    `namespace` VARCHAR(64) NOT NULL,
    `user_id` VARCHAR(64) NULL,
    `p256dh` VARCHAR(255) NOT NULL,
    `auth` VARCHAR(255) NOT NULL,
    `created_at` BIGINT NOT NULL,
    `updated_at` BIGINT NOT NULL,
    `last_success_at` BIGINT NULL,
    `failures` INT NOT NULL DEFAULT 0,
    PRIMARY KEY (`endpoint_hash`),
    KEY `idx_push_subscriptions_namespace` (`namespace`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
