-- 0018_session_manual_unread.sql
--
-- Manual unread ("标为未读") + a monotonic read-state version per caller.
-- `version` starts above the value the old Web previously synthesized
-- (epoch * 1e9 + last_read_seq) so existing client caches accept the new one;
-- every write bumps it. `manual_unread` keeps a row unread until the reader
-- marks it read.
ALTER TABLE `session_read_state` ADD COLUMN `manual_unread` TINYINT NOT NULL DEFAULT 0;
ALTER TABLE `session_read_state` ADD COLUMN `version` BIGINT NOT NULL DEFAULT 0;

UPDATE `session_read_state` rs
JOIN `sessions` s ON s.id = rs.session_id
SET rs.version = s.epoch * 1000000000 + rs.last_read_seq + 1;
