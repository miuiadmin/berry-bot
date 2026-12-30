-- Berry 2.1 Wave 1 (`2.1-W1-02`):
--   1. Expand `session_checkpoints` with versioned `projection_json` so
--      `Store::rebuild_session_state` runs in O(Delta-seq) instead of rescanning
--      the entire `session_events` log.
--   2. Add `session_epoch_cuts` inheritance pointers so fork/rewind/delete can
--      track epoch cutoffs without duplicating millions of rows.
--   3. Add `session_state_blobs` vertical-split storage for heavy facets
--      (`diffs`, `subagent_live_text`, `terminal_history`, `artifacts`) to keep
--      hot `session_state` rows compact (< 16 KB target).
--
-- All operations touch tiny/new tables (< 1s online; zero DDL on `session_events`).

ALTER TABLE `session_checkpoints`
    ADD COLUMN `projection_version` INT NOT NULL DEFAULT 1,
    ADD COLUMN `projection_json` LONGTEXT NULL;

CREATE TABLE IF NOT EXISTS `session_epoch_cuts` (
    `session_id`        VARCHAR(64) NOT NULL,
    `epoch`             BIGINT      NOT NULL,
    `parent_session_id` VARCHAR(64) NOT NULL,
    `parent_epoch`      BIGINT      NOT NULL,
    `cutoff_seq`        BIGINT      NOT NULL,
    `operation`         VARCHAR(16) NOT NULL,
    `created_at`        BIGINT      NOT NULL,
    PRIMARY KEY (`session_id`, `epoch`),
    KEY `idx_epoch_cuts_parent` (`parent_session_id`, `parent_epoch`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `session_state_blobs` (
    `session_id`   VARCHAR(64)  NOT NULL,
    `facet`        VARCHAR(32)  NOT NULL,
    `item_key`     VARCHAR(191) NOT NULL,
    `payload_json` LONGTEXT     NOT NULL,
    `updated_at`   BIGINT       NOT NULL,
    PRIMARY KEY (`session_id`, `facet`, `item_key`),
    KEY `idx_state_blobs_updated` (`updated_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
