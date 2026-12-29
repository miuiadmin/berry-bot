-- The highest turn number handed out per session, so a restarted hub does
-- not have to read every `turn_<n>` row in `session_events` (a large session
-- holds hundreds of thousands) to seed the next turn's id. The log remains
-- the truth for a session with no row yet (first use after this migration).
CREATE TABLE `session_turn_counters` (
  `session_id` VARCHAR(64) NOT NULL,
  `last_number` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  PRIMARY KEY (`session_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
