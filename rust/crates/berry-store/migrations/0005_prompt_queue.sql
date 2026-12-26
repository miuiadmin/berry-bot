-- 0005: durable per-session prompt queue (M3 B3b).
-- Prompts posted while a turn is active are persisted here so the queue
-- survives a hub restart. FIFO order is the AUTO_INCREMENT `queue_id`;
-- `(session_id, client_message_id)` is unique so re-posting the same client
-- message id while queued returns the existing row instead of inserting a
-- duplicate.

CREATE TABLE `session_prompt_queue` (
    `queue_id` BIGINT NOT NULL AUTO_INCREMENT,
    `session_id` VARCHAR(64) NOT NULL,
    `client_message_id` VARCHAR(128) NOT NULL,
    `command_id` VARCHAR(128) NOT NULL,
    `prompt` LONGTEXT NOT NULL,
    `cwd` VARCHAR(1024) NULL,
    `enqueued_at` BIGINT NOT NULL,
    PRIMARY KEY (`queue_id`),
    UNIQUE KEY `uq_prompt_queue_client` (`session_id`, `client_message_id`),
    KEY `idx_prompt_queue_session` (`session_id`, `queue_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;