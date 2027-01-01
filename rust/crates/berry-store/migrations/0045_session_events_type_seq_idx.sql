-- Composite covering index for timeline, unread-batch, reasoning-settled, and
-- active-stream reads (`WHERE session_id = ? AND epoch = ? AND event_type IN (...)
-- AND seq ... ORDER BY seq DESC/ASC`). Eliminates ~2.2s LONGTEXT scans on large
-- active sessions that previously triggered mobile nginx 499 aborts.
CREATE INDEX idx_session_events_session_epoch_type_seq
    ON session_events (session_id, epoch, event_type, seq);
