-- Berry store initial schema (MySQL 8, utf8mb4).
-- One clean baseline: no legacy SQLite migration ladder is carried over.

CREATE TABLE `users` (
    `id` VARCHAR(64) NOT NULL,
    `namespace` VARCHAR(64) NOT NULL DEFAULT 'default',
    `name` VARCHAR(191) NULL,
    `created_at` BIGINT NOT NULL,
    PRIMARY KEY (`id`),
    KEY `idx_users_namespace` (`namespace`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `auth_tokens` (
    `id` VARCHAR(64) NOT NULL,
    `subject_kind` VARCHAR(16) NOT NULL,
    `subject_id` VARCHAR(64) NOT NULL,
    `token_hash` VARCHAR(128) NOT NULL,
    `scopes` VARCHAR(255) NOT NULL DEFAULT '',
    `expires_at` BIGINT NULL,
    `revoked_at` BIGINT NULL,
    `created_at` BIGINT NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uq_auth_tokens_hash` (`token_hash`),
    KEY `idx_auth_tokens_subject` (`subject_kind`, `subject_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `machines` (
    `id` VARCHAR(64) NOT NULL,
    `namespace` VARCHAR(64) NOT NULL DEFAULT 'default',
    `name` VARCHAR(191) NULL,
    `runner_version` VARCHAR(64) NULL,
    `capabilities` LONGTEXT NULL,
    `online_state` VARCHAR(16) NOT NULL DEFAULT 'offline',
    `last_seen_at` BIGINT NULL,
    `metadata` LONGTEXT NULL,
    `created_at` BIGINT NOT NULL,
    `updated_at` BIGINT NOT NULL,
    PRIMARY KEY (`id`),
    KEY `idx_machines_namespace` (`namespace`),
    KEY `idx_machines_online` (`online_state`, `last_seen_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `sessions` (
    `id` VARCHAR(64) NOT NULL,
    `namespace` VARCHAR(64) NOT NULL DEFAULT 'default',
    `machine_id` VARCHAR(64) NULL,
    `tag` VARCHAR(191) NULL,
    `agent` VARCHAR(64) NULL,
    `model` VARCHAR(191) NULL,
    `cwd` VARCHAR(1024) NULL,
    `status` VARCHAR(32) NOT NULL DEFAULT 'active',
    `title` VARCHAR(512) NULL,
    `metadata` LONGTEXT NULL,
    `epoch` BIGINT NOT NULL DEFAULT 0,
    `last_seq` BIGINT NOT NULL DEFAULT 0,
    `last_event_at` BIGINT NULL,
    `created_at` BIGINT NOT NULL,
    `updated_at` BIGINT NOT NULL,
    PRIMARY KEY (`id`),
    KEY `idx_sessions_namespace` (`namespace`),
    KEY `idx_sessions_machine` (`machine_id`),
    KEY `idx_sessions_tag` (`tag`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Per (session, epoch) high-water mark for seq allocation. Locked FOR UPDATE
-- inside the append transaction; the single owner of event ordering.
CREATE TABLE `session_event_heads` (
    `session_id` VARCHAR(64) NOT NULL,
    `epoch` BIGINT NOT NULL,
    `last_seq` BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (`session_id`, `epoch`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `session_events` (
    `session_id` VARCHAR(64) NOT NULL,
    `epoch` BIGINT NOT NULL,
    `seq` BIGINT NOT NULL,
    `event_id` VARCHAR(128) NOT NULL,
    `event_type` VARCHAR(64) NOT NULL,
    `turn_id` VARCHAR(128) NULL,
    `channel` VARCHAR(16) NOT NULL,
    `origin` VARCHAR(16) NOT NULL DEFAULT 'live',
    `source_seq` BIGINT NULL,
    `timestamp` BIGINT NOT NULL,
    `ingested_at` BIGINT NOT NULL,
    `source_json` LONGTEXT NULL,
    `parent_event_id` VARCHAR(128) NULL,
    `correlation_id` VARCHAR(128) NULL,
    `payload` LONGTEXT NOT NULL,
    PRIMARY KEY (`session_id`, `epoch`, `seq`),
    UNIQUE KEY `uq_session_events_event` (`session_id`, `event_id`),
    KEY `idx_session_events_source_seq` (`session_id`, `epoch`, `source_seq`),
    KEY `idx_session_events_type` (`session_id`, `event_type`),
    KEY `idx_session_events_turn` (`session_id`, `turn_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `messages` (
    `id` VARCHAR(64) NOT NULL,
    `session_id` VARCHAR(64) NOT NULL,
    `seq` BIGINT NOT NULL,
    `local_id` VARCHAR(128) NULL,
    `role` VARCHAR(16) NULL,
    `content` LONGTEXT NOT NULL,
    `created_at` BIGINT NOT NULL,
    `invoked_at` BIGINT NULL,
    `delivery_state` VARCHAR(32) NOT NULL DEFAULT 'queued',
    PRIMARY KEY (`id`),
    UNIQUE KEY `uq_messages_local` (`session_id`, `local_id`),
    KEY `idx_messages_session_seq` (`session_id`, `seq`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `session_state` (
    `session_id` VARCHAR(64) NOT NULL,
    `goal` LONGTEXT NULL,
    `plan` LONGTEXT NULL,
    `background` LONGTEXT NULL,
    `subagents` LONGTEXT NULL,
    `usage` LONGTEXT NULL,
    `pending_permissions` LONGTEXT NULL,
    `status` LONGTEXT NULL,
    `updated_at` BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (`session_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `turns` (
    `turn_id` VARCHAR(128) NOT NULL,
    `session_id` VARCHAR(64) NOT NULL,
    `started_at` BIGINT NULL,
    `ended_at` BIGINT NULL,
    `outcome` VARCHAR(32) NULL,
    `stop_reason` VARCHAR(64) NULL,
    `usage` LONGTEXT NULL,
    PRIMARY KEY (`turn_id`),
    KEY `idx_turns_session` (`session_id`, `started_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `commands` (
    `command_id` VARCHAR(128) NOT NULL,
    `session_id` VARCHAR(64) NULL,
    `kind` VARCHAR(32) NOT NULL,
    `state` VARCHAR(32) NOT NULL,
    `error` LONGTEXT NULL,
    `created_at` BIGINT NOT NULL,
    `updated_at` BIGINT NOT NULL,
    PRIMARY KEY (`command_id`),
    KEY `idx_commands_session` (`session_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `devices` (
    `id` VARCHAR(64) NOT NULL,
    `user_id` VARCHAR(64) NULL,
    `platform` VARCHAR(32) NOT NULL,
    `push_token` VARCHAR(512) NOT NULL,
    `created_at` BIGINT NOT NULL,
    PRIMARY KEY (`id`),
    KEY `idx_devices_user` (`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `files` (
    `id` VARCHAR(64) NOT NULL,
    `session_id` VARCHAR(64) NULL,
    `name` VARCHAR(255) NULL,
    `mime` VARCHAR(128) NULL,
    `size` BIGINT NULL,
    `sha256` VARCHAR(128) NULL,
    `storage_key` VARCHAR(512) NULL,
    `created_at` BIGINT NOT NULL,
    PRIMARY KEY (`id`),
    KEY `idx_files_session` (`session_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
