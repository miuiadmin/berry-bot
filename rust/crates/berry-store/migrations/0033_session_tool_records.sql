-- 0033: a session's tool records, one row per tool call.
--
-- The session state projection (`session_state`) kept its tool records — the
-- newest 200 calls with their input and output — as one facet of its row. In a
-- long session that facet was nearly all of a megabyte-sized row, and every
-- tool, usage and turn event of the session read the row and wrote it back. A
-- tool call is a row of its own here, read when a snapshot of the state is;
-- the projection row keeps the rest.
--
-- The records every projection row holds are moved here. The `tools` column
-- of `session_state` is left as it is and is neither read nor written from
-- now on: a hub rolled back to before this reads it as it was at the upgrade.

CREATE TABLE `session_tool_records` (
    `session_id` VARCHAR(64) NOT NULL,
    `call_id` VARCHAR(191) NOT NULL,
    `position` BIGINT NOT NULL,
    `status` VARCHAR(32) NOT NULL DEFAULT '',
    `record` LONGTEXT NOT NULL,
    PRIMARY KEY (`session_id`, `call_id`),
    KEY `idx_session_tool_records_order` (`session_id`, `position`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO `session_tool_records` (`session_id`, `call_id`, `position`, `status`, `record`)
SELECT `st`.`session_id`, `jt`.`call_id`, `jt`.`pos`, COALESCE(`jt`.`status`, ''), `jt`.`record`
FROM `session_state` `st`
JOIN JSON_TABLE(
    CASE
        WHEN `st`.`tools` IS NOT NULL AND JSON_VALID(`st`.`tools`) AND JSON_TYPE(`st`.`tools`) = 'ARRAY'
        THEN `st`.`tools`
        ELSE '[]'
    END,
    '$[*]' COLUMNS (
        `pos` FOR ORDINALITY,
        `call_id` VARCHAR(191) PATH '$.callId',
        `status` VARCHAR(32) PATH '$.status',
        `record` JSON PATH '$'
    )
) `jt`
WHERE `jt`.`call_id` IS NOT NULL AND `jt`.`call_id` <> '';
