-- Builds of the runner the hub hands to its machines: what the page's
-- "upgrade the runner" sends a machine to. One row per build put on the hub;
-- a platform's newest build is the one its machines are brought to. The
-- bytes are a blob (`sha256`), so one content is stored once whatever it is
-- named.
--
-- * The blob stays when the row goes: blobs are shared and swept on their own.

CREATE TABLE `runner_builds` (
    `id` VARCHAR(64) NOT NULL,
    `platform` VARCHAR(32) NOT NULL,
    `version` VARCHAR(64) NOT NULL,
    `sha256` CHAR(64) NOT NULL,
    `size` BIGINT NOT NULL,
    `created_at` BIGINT NOT NULL,
    PRIMARY KEY (`id`),
    KEY `idx_runner_builds_platform` (`platform`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
