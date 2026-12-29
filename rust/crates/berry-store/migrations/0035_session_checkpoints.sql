-- Berry 2.0 Wave 2: periodic session checkpoints for O(delta) projection rebuild
-- on large (100k-1M seq) sessions without replaying from seq=0 (Constitution G5).
CREATE TABLE IF NOT EXISTS session_checkpoints (
    session_id       VARCHAR(128) NOT NULL PRIMARY KEY,
    epoch            BIGINT       NOT NULL DEFAULT 0,
    through_seq      BIGINT       NOT NULL DEFAULT 0,
    content_revision BIGINT       NOT NULL DEFAULT 0,
    turn_json        JSON         NOT NULL,
    updated_at       BIGINT       NOT NULL,
    INDEX idx_session_checkpoints_updated (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
