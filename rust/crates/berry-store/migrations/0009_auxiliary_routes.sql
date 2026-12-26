-- 0009: auxiliary routes (G-10..G-15) tables.
--
-- * `hub_settings`  : whitelisted hub-wide key/value settings (JSON), no secrets.
-- * `hub_audit`     : append-only audit log for admin mutations (settings, prune).
-- * `bind_codes`    : one-time device-binding codes (stored hashed, short TTL,
--                     single use; redeeming issues a new user auth token).
-- * `observations`  : hub-side activity / observation stream (session created,
--                     turn started/ended, machine online/offline, file uploaded).
-- * `telemetry_events` : lightweight client-reported telemetry events
--                     (batch ingest + admin aggregate summary).

CREATE TABLE `hub_settings` (
    `setting_key` VARCHAR(64) NOT NULL,
    `value_json` LONGTEXT NOT NULL,
    `updated_by` VARCHAR(64) NULL,
    `updated_at` BIGINT NOT NULL,
    PRIMARY KEY (`setting_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `hub_audit` (
    `id` VARCHAR(64) NOT NULL,
    `actor` VARCHAR(128) NOT NULL,
    `action` VARCHAR(64) NOT NULL,
    `target` VARCHAR(255) NOT NULL,
    `detail` LONGTEXT NULL,
    `created_at` BIGINT NOT NULL,
    PRIMARY KEY (`id`),
    KEY `idx_hub_audit_created` (`created_at`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `bind_codes` (
    `code_hash` CHAR(64) NOT NULL,
    `namespace` VARCHAR(64) NOT NULL DEFAULT 'default',
    `user_id` VARCHAR(64) NOT NULL,
    `created_at` BIGINT NOT NULL,
    `expires_at` BIGINT NOT NULL,
    `used_at` BIGINT NULL,
    `used_by_token_id` VARCHAR(64) NULL,
    PRIMARY KEY (`code_hash`),
    KEY `idx_bind_codes_namespace` (`namespace`, `created_at`),
    KEY `idx_bind_codes_expires` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `observations` (
    `seq` BIGINT NOT NULL AUTO_INCREMENT,
    `id` VARCHAR(64) NOT NULL,
    `namespace` VARCHAR(64) NOT NULL DEFAULT 'default',
    `session_id` VARCHAR(64) NULL,
    `machine_id` VARCHAR(64) NULL,
    `kind` VARCHAR(64) NOT NULL,
    `summary` VARCHAR(512) NULL,
    `payload` LONGTEXT NULL,
    `created_at` BIGINT NOT NULL,
    PRIMARY KEY (`seq`),
    UNIQUE KEY `uq_observations_id` (`id`),
    KEY `idx_observations_namespace` (`namespace`, `created_at`),
    KEY `idx_observations_session` (`session_id`, `seq`),
    KEY `idx_observations_machine` (`machine_id`, `seq`),
    KEY `idx_observations_kind` (`kind`, `seq`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `telemetry_events` (
    `id` VARCHAR(64) NOT NULL,
    `namespace` VARCHAR(64) NOT NULL DEFAULT 'default',
    `user_id` VARCHAR(64) NULL,
    `event_type` VARCHAR(64) NOT NULL,
    `name` VARCHAR(128) NOT NULL,
    `value` DOUBLE NULL,
    `ts` BIGINT NOT NULL,
    `attributes` LONGTEXT NULL,
    `received_at` BIGINT NOT NULL,
    PRIMARY KEY (`id`),
    KEY `idx_telemetry_ns_ts` (`namespace`, `ts`),
    KEY `idx_telemetry_type_ts` (`event_type`, `ts`),
    KEY `idx_telemetry_name_ts` (`name`, `ts`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
