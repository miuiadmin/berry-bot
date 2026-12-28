-- 0026_session_product_columns.sql
--
-- Product concepts that lived in the free-form `sessions.metadata` pocket get
-- their own columns (review §4.1 item 9): the list no longer parses JSON to
-- sort/filter global pins, effort is a typed value the hub can read without
-- guessing between two key names, and the agent's own session id is one
-- column keyed by the agent that owns it.
--
-- Expand only: nullable / defaulted columns, old builds ignore them. The
-- metadata keys stay mirrored for the old Web's projections until the
-- contract step.
ALTER TABLE `sessions`
    ADD COLUMN `global_pinned` TINYINT(1) NOT NULL DEFAULT 0,
    ADD COLUMN `reasoning_effort` VARCHAR(64) NULL,
    ADD COLUMN `native_session_id` VARCHAR(191) NULL,
    ADD COLUMN `native_session_agent` VARCHAR(64) NULL;

UPDATE `sessions` SET `global_pinned` = 1
WHERE metadata IS NOT NULL AND JSON_VALID(metadata)
  AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.globalPinned')) = 'true';

UPDATE `sessions` SET `reasoning_effort` = COALESCE(
    NULLIF(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.modelReasoningEffort')), 'null'), ''),
    NULLIF(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.effort')), 'null'), '')
)
WHERE metadata IS NOT NULL AND JSON_VALID(metadata)
  AND (JSON_EXTRACT(metadata, '$.modelReasoningEffort') IS NOT NULL
       OR JSON_EXTRACT(metadata, '$.effort') IS NOT NULL);

-- The native id key is per agent (`claudeSessionId`, `dshSessionId`, …).
UPDATE `sessions` SET
    `native_session_id` = JSON_UNQUOTE(JSON_EXTRACT(metadata, CONCAT('$."', agent, 'SessionId"'))),
    `native_session_agent` = agent
WHERE agent IS NOT NULL AND agent REGEXP '^[A-Za-z0-9_-]{1,32}$'
  AND metadata IS NOT NULL AND JSON_VALID(metadata)
  AND JSON_TYPE(JSON_EXTRACT(metadata, CONCAT('$."', agent, 'SessionId"'))) = 'STRING'
  AND JSON_UNQUOTE(JSON_EXTRACT(metadata, CONCAT('$."', agent, 'SessionId"'))) <> '';

UPDATE `sessions` SET
    `native_session_id` = JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.nativeSessionId')),
    `native_session_agent` = agent
WHERE native_session_id IS NULL
  AND metadata IS NOT NULL AND JSON_VALID(metadata)
  AND JSON_TYPE(JSON_EXTRACT(metadata, '$.nativeSessionId')) = 'STRING'
  AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.nativeSessionId')) <> '';
