-- The leftover-prompt sweep (`mark_orphaned_queued_messages`) runs at hub
-- start and every minute: it marks user prompts that still read `queued` with
-- no durable queue row as `lost`. Without an index for its predicate that
-- UPDATE walked the whole `messages` table (140 MB on production, ~1 s slow
-- query on every pass). This index narrows it to prompts actually in flight.
CREATE INDEX idx_messages_queued_user ON messages (`role`, `delivery_state`, `invoked_at`);
