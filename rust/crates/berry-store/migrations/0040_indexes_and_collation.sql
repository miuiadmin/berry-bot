-- Berry 2.1 Wave 0 (`2.1-W0-02`): hot-path & retention indexes + 0038 collation alignment.
--
-- All targeted tables are <= 75 MB on live production (NO DDL on the multi-GB
-- `session_events` table), keeping online migration well under 3s inside
-- `hub-swap.sh`'s 30s health gate.
--
-- Primary P0 fix: `sessions(dispatched_command_id)` eliminates the InnoDB
-- full-table clustered lock taken by `Store::accept_dispatched_command`
-- (`SELECT ... FROM sessions WHERE dispatched_command_id = ? FOR UPDATE`).

ALTER TABLE `sessions`
    ADD KEY `idx_sessions_dispatched_command` (`dispatched_command_id`),
    ADD KEY `idx_sessions_active_turn` (`active_turn_id`);

ALTER TABLE `session_tool_records`
    ADD KEY `idx_session_tool_records_status` (`session_id`, `status`);

ALTER TABLE `telemetry_events`
    ADD KEY `idx_telemetry_received_at` (`received_at`),
    ADD KEY `idx_telemetry_type_received` (`event_type`, `received_at`);

ALTER TABLE `commands`
    ADD KEY `idx_commands_updated_at` (`updated_at`);

ALTER TABLE `notice_outbox`
    ADD KEY `idx_outbox_state_created` (`state`, `created_at`);

ALTER TABLE `notification_deliveries`
    ADD KEY `idx_delivery_first_try` (`first_try_at`);

ALTER TABLE `notice_acks`
    ADD KEY `idx_notice_acks_acked_at` (`acked_at`);

ALTER TABLE `notification_state`
    ADD KEY `idx_notification_state_last_sent` (`last_sent_at`);

ALTER TABLE `model_call_audit`
    ADD KEY `idx_model_call_audit_caller_id` (`caller`, `id`);

ALTER TABLE `model_usage_daily`
    CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci,
    ADD KEY `idx_usage_daily_day_ns` (`day`, `namespace`);

ALTER TABLE `model_budgets`
    CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `session_task_runs`
    ADD KEY `idx_session_task_runs_recorded` (`recorded_at`);

ALTER TABLE `runner_resume_prompts`
    ADD KEY `idx_runner_resume_created` (`created_at`);

ALTER TABLE `file_uploads`
    ADD KEY `idx_file_uploads_status_updated` (`status`, `updated_at`),
    ADD KEY `idx_file_uploads_session` (`session_id`);
