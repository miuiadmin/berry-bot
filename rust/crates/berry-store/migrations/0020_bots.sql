-- 0020: bots — a long-running agent its owner talks to (G-05, H-15), the
-- ledger of its work, and the receipts that bring a worker's reply back.
--
-- A bot is one home-chat session that carries the bot's tools, plus a record
-- that says which session that is (`home_chat_session_id`, unique). The
-- columns are the old hub's, so its bots come over as they were.
--
-- * `state`          : `creating` (the home chat is being opened), `active`,
--                      `paused` (its owner stopped it; its schedules are held),
--                      `archived` (it stopped being a bot; its conversations
--                      are kept), `failed` (why: `last_error`).
-- * `name`           : identifies a live bot in its namespace. Uniqueness
--                      among live bots (`creating`/`active`/`paused`) is the
--                      hub's rule, not an index: a failed or archived bot
--                      releases its name. The collation is case-insensitive.
-- * `paused_tasks`   : a JSON array of the home chat's schedules as they were
--                      when the bot was paused (`id`, `fingerprint`,
--                      `nextRunAt`), to put back on resume.
--
-- `bot_items` is the ledger: one item per deliverable and per decision.
-- `number` counts per bot from 1 (what owner and bot refer to it by);
-- `status` is `planned` | `working` | `waiting` | `needs_you` | `done` |
-- `canceled` (the last two are final); `ask` is a JSON question while the
-- item waits on the owner; `snoozed_until` hides it until then;
-- `worker_session_id` is the session doing it.
--
-- `bot_item_events` is an item's log: one row per change, `seq` counting from
-- 1, written in the same transaction as the change.
--
-- `session_receipts`: "tell session A when session B ends the turn its
-- message started" — the way a bot that opened a worker learns the worker
-- replied without polling. `state` is `pending` | `delivering` | `delivered`
-- | `failed` | `expired`; `outcome` is the JSON of what was found when it
-- settled. Unique per (child, parent, message).

CREATE TABLE `bots` (
    `id` VARCHAR(64) NOT NULL,
    `namespace` VARCHAR(64) NOT NULL,
    `name` VARCHAR(64) NOT NULL,
    `purpose` VARCHAR(500) NOT NULL DEFAULT '',
    `machine_id` VARCHAR(64) NOT NULL,
    `home_dir` VARCHAR(1024) NOT NULL,
    `agent` VARCHAR(32) NOT NULL,
    `model` VARCHAR(128) NULL,
    `permission_mode` VARCHAR(64) NULL,
    `home_chat_session_id` VARCHAR(64) NULL,
    `state` VARCHAR(16) NOT NULL,
    `last_error` VARCHAR(1024) NULL,
    `paused_tasks` MEDIUMTEXT NOT NULL,
    `created_at` BIGINT NOT NULL,
    `updated_at` BIGINT NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uq_bots_home_chat` (`home_chat_session_id`),
    KEY `idx_bots_namespace_state` (`namespace`, `state`),
    KEY `idx_bots_namespace_name` (`namespace`, `name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `bot_items` (
    `id` VARCHAR(64) NOT NULL,
    `bot_id` VARCHAR(64) NOT NULL,
    `session_id` VARCHAR(64) NOT NULL,
    `number` INT NOT NULL,
    `title` VARCHAR(200) NOT NULL,
    `status` VARCHAR(16) NOT NULL,
    `detail` MEDIUMTEXT NOT NULL,
    `ask` MEDIUMTEXT NULL,
    `snoozed_until` BIGINT NULL,
    `worker_session_id` VARCHAR(64) NULL,
    `created_at` BIGINT NOT NULL,
    `updated_at` BIGINT NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uq_bot_items_number` (`bot_id`, `number`),
    KEY `idx_bot_items_status` (`bot_id`, `status`),
    KEY `idx_bot_items_worker` (`worker_session_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `bot_item_events` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `item_id` VARCHAR(64) NOT NULL,
    `seq` INT NOT NULL,
    `kind` VARCHAR(16) NOT NULL,
    `actor` VARCHAR(8) NOT NULL,
    `text` MEDIUMTEXT NOT NULL,
    `created_at` BIGINT NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uq_bot_item_events_seq` (`item_id`, `seq`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `session_receipts` (
    `id` VARCHAR(64) NOT NULL,
    `namespace` VARCHAR(64) NOT NULL,
    `child_session_id` VARCHAR(64) NOT NULL,
    `parent_session_id` VARCHAR(64) NOT NULL,
    `task_local_id` VARCHAR(128) NOT NULL,
    `kind` VARCHAR(16) NOT NULL,
    `state` VARCHAR(16) NOT NULL,
    `outcome` MEDIUMTEXT NULL,
    `created_at` BIGINT NOT NULL,
    `delivered_at` BIGINT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uq_session_receipts_task` (`child_session_id`, `parent_session_id`, `task_local_id`),
    KEY `idx_session_receipts_parent` (`parent_session_id`, `state`),
    KEY `idx_session_receipts_child` (`child_session_id`, `state`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
