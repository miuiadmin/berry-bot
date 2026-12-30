-- W5-6 (E3): durable notification outbox, delivery ledger, dedupe state and acks.
-- Expand-only: additive tables; old binaries ignore them and rollback keeps them.

CREATE TABLE IF NOT EXISTS notice_outbox (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  notice_id VARCHAR(191) NOT NULL,
  dedupe_key VARCHAR(191) NOT NULL,
  session_id VARCHAR(64) NULL,
  code VARCHAR(96) NOT NULL,
  channel VARCHAR(32) NOT NULL,
  target VARCHAR(191) NOT NULL DEFAULT '',
  payload_json LONGTEXT NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'pending',
  attempts INT NOT NULL DEFAULT 0,
  next_attempt_at BIGINT NULL,
  last_error VARCHAR(512) NULL,
  payload_hash CHAR(64) NULL,
  created_at BIGINT NOT NULL,
  sent_at BIGINT NULL,
  acked_at BIGINT NULL,
  UNIQUE KEY uq_notice_channel_target (notice_id, channel, target),
  KEY idx_outbox_due (state, next_attempt_at),
  KEY idx_outbox_session (session_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS notification_deliveries (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  notice_id VARCHAR(191) NOT NULL,
  sink VARCHAR(32) NOT NULL,
  target VARCHAR(191) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL,
  attempts INT NOT NULL DEFAULT 0,
  last_error VARCHAR(512) NULL,
  http_status INT NULL,
  first_try_at BIGINT NULL,
  sent_at BIGINT NULL,
  UNIQUE KEY uq_delivery (notice_id, sink, target),
  KEY idx_delivery_notice (notice_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS notification_state (
  dedupe_key VARCHAR(191) PRIMARY KEY,
  last_sent_at BIGINT NOT NULL,
  count INT NOT NULL DEFAULT 1,
  cooldown_until BIGINT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS notice_acks (
  user_id VARCHAR(64) NOT NULL,
  notice_id VARCHAR(191) NOT NULL,
  acked_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, notice_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
