-- Berry 2.1 (`2.1-W1-02`): reclaim ~33 MB (90.4%) of dead legacy JSON bloat in
-- `session_state.tools`. Tool records migrated to `session_tool_records` on
-- 2026-12-29 and `session_state.tools` has zero readers; clearing it shrinks
-- hot `session_state` rows immediately without dropping the column (safe for
-- zero-downtime rollback).
UPDATE session_state
SET `tools` = NULL
WHERE `tools` IS NOT NULL;
