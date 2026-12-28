-- A scheduled send — a one-shot task the old Web makes for a message its
-- person asked to send at a time of their own — keeps the client id the page
-- sent it under. A page that lost the create's answer asks the hub by that id
-- before it would send the message again, and a repeated create is the same
-- task, not a second one. Loop tasks carry none.
ALTER TABLE `session_tasks`
  ADD COLUMN `client_local_id` VARCHAR(128) NULL,
  ADD KEY `idx_session_tasks_client` (`session_id`, `client_local_id`);
