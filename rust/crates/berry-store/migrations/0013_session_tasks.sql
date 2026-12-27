-- 0013: session tasks — the prompts a session sends itself (C-06, H-14).
--
-- A task belongs to one session and prompts it on a schedule: `repeat`
-- every `interval_ms` from `start_at`, or `at` once at `start_at`. `items_json`
-- is a JSON array of prompt strings; a run takes the first (the old hub's
-- loop tasks carry one). The columns are the old hub's, so its tasks come
-- over as they were.
--
-- * `state`           : `active` or `paused`.
-- * `next_run_at`     : when a run is next due; `NULL` while paused, or
--                       while a run of the task's own is still unsettled.
-- * `pending_*`       : the prompt the task last sent and the session has
--                       not settled yet (`pending_local_id` is its client id
--                       in `messages`).
-- * `deadline_at`     : how long the hub waits for the runner to take that
--                       prompt before it is taken back (the task then waits
--                       with a reason a person can clear).
-- * `waiting_reason`  : why an active task is not running (`machine_offline`,
--                       `session_archived`, `cancel_unconfirmed`, …).
-- * `session_task_runs`: one row per dispatch — what was sent, when it was
--                       taken, and how it ended.

CREATE TABLE `session_tasks` (
    `id` VARCHAR(64) NOT NULL,
    `namespace` VARCHAR(64) NOT NULL DEFAULT 'default',
    `session_id` VARCHAR(64) NOT NULL,
    `kind` VARCHAR(16) NOT NULL,
    `state` VARCHAR(16) NOT NULL,
    `items_json` MEDIUMTEXT NOT NULL,
    `interval_ms` BIGINT NULL,
    `max_runs` BIGINT NULL,
    `run_count` BIGINT NOT NULL DEFAULT 0,
    `next_run_at` BIGINT NULL,
    `start_at` BIGINT NULL,
    `pending_local_id` VARCHAR(128) NULL,
    `pending_session_id` VARCHAR(64) NULL,
    `pending_since` BIGINT NULL,
    `last_run_at` BIGINT NULL,
    `last_consumed_at` BIGINT NULL,
    `last_error` VARCHAR(1024) NULL,
    `waiting_reason` VARCHAR(64) NULL,
    `deadline_at` BIGINT NULL,
    `created_at` BIGINT NOT NULL,
    `updated_at` BIGINT NOT NULL,
    PRIMARY KEY (`id`),
    KEY `idx_session_tasks_session` (`session_id`),
    KEY `idx_session_tasks_due` (`state`, `next_run_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `session_task_runs` (
    `id` VARCHAR(128) NOT NULL,
    `namespace` VARCHAR(64) NOT NULL DEFAULT 'default',
    `session_id` VARCHAR(64) NOT NULL,
    `task_id` VARCHAR(64) NOT NULL,
    `task_kind` VARCHAR(16) NOT NULL,
    `run_number` BIGINT NULL,
    `local_id` VARCHAR(128) NULL,
    `outcome` VARCHAR(32) NULL,
    `scheduled_for` BIGINT NULL,
    `recorded_at` BIGINT NOT NULL,
    `taken_at` BIGINT NULL,
    `detail` VARCHAR(1024) NULL,
    `preview` VARCHAR(256) NULL,
    PRIMARY KEY (`id`),
    KEY `idx_session_task_runs_task` (`task_id`, `recorded_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
