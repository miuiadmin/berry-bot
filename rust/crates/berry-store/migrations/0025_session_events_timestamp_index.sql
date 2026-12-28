-- The ingestion-lag alert looks at the last few minutes of events by the
-- producer timestamp; without an index leading with `timestamp` that range
-- scan walked the whole log every minute (2.5–3 s, slow-query warning each
-- time). A plain timestamp index keeps the check cheap; the table's other
-- indexes all lead with session_id or event_type.
CREATE INDEX idx_session_events_timestamp ON session_events (`timestamp`);
