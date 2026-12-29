-- 0036: widen session_tool_records.call_id from VARCHAR(191) to VARCHAR(512)
-- (A-09 / D11): prevents MySQL 'Data too long' failures on long upstream tool
-- call ids (> 191 chars) while staying within InnoDB's 3072-byte composite PK
-- limit under utf8mb4: (64 + 512) * 4 = 2304 bytes.

ALTER TABLE `session_tool_records`
    MODIFY COLUMN `call_id` VARCHAR(512) NOT NULL;
