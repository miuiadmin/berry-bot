-- 0006: usage aggregation index (M-09).
--
-- `Store::aggregate_usage` filters `session_events` by
-- `event_type = 'usage.updated'` (optionally plus a timestamp window and/or a
-- session filter) across every session; the legacy
-- `idx_session_events_type (session_id, event_type)` leads with `session_id`
-- and cannot serve a type-first scan. This index leads with `event_type`, then
-- `timestamp` (range scans / MIN/MAX), then `session_id` (covering filter for
-- count/session-scoped queries).

CREATE INDEX `idx_session_events_type_ts`
    ON `session_events` (`event_type`, `timestamp`, `session_id`);