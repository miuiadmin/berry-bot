-- 0004: push device registration. `devices` gains a client-chosen `device_id`,
-- an `updated_at` timestamp and a deterministic `sha256(push_token)` hex hash.
-- Push tokens may be up to 512 characters, which cannot be indexed directly
-- under InnoDB's key byte budget with utf8mb4; uniqueness is therefore keyed
-- on `(platform, token_hash)` instead.
--
-- Columns inherit the table's `utf8mb4_unicode_ci` collation so comparisons
-- against the other tables stay consistent.

ALTER TABLE `devices`
    ADD COLUMN `token_hash` VARCHAR(64) NULL AFTER `push_token`,
    ADD COLUMN `device_id` VARCHAR(128) NULL AFTER `token_hash`,
    ADD COLUMN `updated_at` BIGINT NULL AFTER `created_at`,
    ADD UNIQUE KEY `uq_devices_platform_token` (`platform`, `token_hash`);
