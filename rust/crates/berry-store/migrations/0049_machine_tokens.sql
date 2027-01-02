-- `2.2-W0-02`: per-machine runner credentials bound immutably to
-- `(machine_id, namespace)`, stored only as SHA-256 hashes. Revocable per
-- machine; additive for the dual → per_machine rollout.
CREATE TABLE IF NOT EXISTS `machine_tokens` (
    `id` VARCHAR(64) NOT NULL,
    `namespace` VARCHAR(64) NOT NULL DEFAULT 'default',
    `machine_id` VARCHAR(128) NOT NULL,
    `token_hash` CHAR(64) NOT NULL,
    `created_at` BIGINT NOT NULL,
    `revoked_at` BIGINT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uq_machine_tokens_hash` (`token_hash`),
    KEY `idx_machine_tokens_machine` (`machine_id`, `namespace`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
