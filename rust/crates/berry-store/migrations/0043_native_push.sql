-- 0043: native push (FCM / APNs) — per-device E2E key + namespace.
--
-- `push_key` is the device-generated 32-byte AES-256-GCM key, base64
-- (standard alphabet, padded, 44 chars). The hub encrypts every notification
-- payload with it (`berry-push-v1`, AAD = ASCII "berry-push-v1") so neither
-- Google/Apple nor the optional relay can read the content. NULL rows are
-- web-only / legacy devices and receive no native push.
--
-- `namespace` pins a device to the namespace it registered from (the caller's
-- namespace at registration; `default` for the static admin token). Native
-- push for a session only goes to devices of that session's namespace.

ALTER TABLE `devices`
    ADD COLUMN `push_key` VARCHAR(64) NULL AFTER `push_token`,
    ADD COLUMN `namespace` VARCHAR(64) NULL AFTER `user_id`,
    ADD KEY `idx_devices_namespace` (`namespace`);
