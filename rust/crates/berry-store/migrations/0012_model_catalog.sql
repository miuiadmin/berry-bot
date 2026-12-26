-- 0012: model catalog and model relay (E-07, E-08, H-12).
--
-- * `model_sources`     : the gateways (address, protocols, merge history),
--                         one JSON record each, plus the gateway's key sealed
--                         by the hub (`api_key_enc`); the store never opens it.
-- * `catalog_models`     : the models of the gateways, one JSON record each.
-- * `catalog_machines`   : what each machine uses for each agent, as its
--                         runner told the hub (no keys in it).
-- * `catalog_state`      : the catalog's revision (bumped when content
--                         changes, so pickers refetch) and its off switch.
-- * `relay_tokens`       : session relay tokens, stored hashed; each is bound
--                         to one session, its machine and a set of gateways.
-- * `model_call_audit`   : one row per call (or refusal) through the relay;
--                         never a key, a token, or anything that was said.
--
-- The catalog is one owner's (the `default` namespace); ids are unique
-- across the table.

CREATE TABLE `model_sources` (
    `id` VARCHAR(16) NOT NULL,
    `namespace` VARCHAR(64) NOT NULL DEFAULT 'default',
    `source_json` LONGTEXT NOT NULL,
    `api_key_enc` LONGBLOB NULL,
    `created_at` BIGINT NOT NULL,
    `updated_at` BIGINT NOT NULL,
    PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `catalog_models` (
    `id` VARCHAR(16) NOT NULL,
    `namespace` VARCHAR(64) NOT NULL DEFAULT 'default',
    `source_id` VARCHAR(16) NOT NULL,
    `model_json` LONGTEXT NOT NULL,
    `created_at` BIGINT NOT NULL,
    `updated_at` BIGINT NOT NULL,
    PRIMARY KEY (`id`),
    KEY `idx_catalog_models_source` (`source_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `catalog_machines` (
    `machine_id` VARCHAR(128) NOT NULL,
    `namespace` VARCHAR(64) NOT NULL DEFAULT 'default',
    `record_json` LONGTEXT NOT NULL,
    `collected_at` BIGINT NOT NULL,
    `updated_at` BIGINT NOT NULL,
    PRIMARY KEY (`machine_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `catalog_state` (
    `id` TINYINT NOT NULL DEFAULT 1,
    `namespace` VARCHAR(64) NOT NULL DEFAULT 'default',
    `revision` BIGINT NOT NULL DEFAULT 1,
    `updated_at` BIGINT NOT NULL DEFAULT 0,
    `disabled` TINYINT(1) NOT NULL DEFAULT 0,
    -- machine ids the owner forgot while they were away: not listed until back
    `forgotten_json` MEDIUMTEXT NOT NULL,
    PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `relay_tokens` (
    `token_hash` CHAR(64) NOT NULL,
    `session_id` VARCHAR(64) NOT NULL,
    `machine_id` VARCHAR(128) NOT NULL,
    `namespace` VARCHAR(64) NOT NULL DEFAULT 'default',
    `gateways_json` LONGTEXT NOT NULL,
    `command_id` VARCHAR(128) NULL,
    `issued_at` BIGINT NOT NULL,
    `last_used_at` BIGINT NOT NULL,
    `revoked_at` BIGINT NULL,
    PRIMARY KEY (`token_hash`),
    KEY `idx_relay_tokens_session` (`session_id`, `last_used_at`),
    KEY `idx_relay_tokens_last_used` (`last_used_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `model_call_audit` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `at_ms` BIGINT NOT NULL,
    `session_id` VARCHAR(128) NULL,
    `caller` VARCHAR(128) NULL,
    `provider` VARCHAR(128) NULL,
    `gateway` VARCHAR(128) NOT NULL,
    `model` VARCHAR(256) NULL,
    `outcome` VARCHAR(16) NOT NULL,
    `reason` VARCHAR(256) NULL,
    `reason_code` VARCHAR(64) NOT NULL,
    `status` INT NULL,
    `bytes_in` BIGINT NOT NULL DEFAULT 0,
    `bytes_out` BIGINT NOT NULL DEFAULT 0,
    `ms` BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (`id`),
    KEY `idx_model_call_audit_at` (`at_ms`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
