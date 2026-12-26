-- 0002: multi-user auth. `users` gains a unique username + argon2 password
-- hash; `auth_tokens` gains an optional namespace for scoped lookup and an
-- index on `expires_at` for cleanup / expiry checks.

ALTER TABLE `users`
    ADD COLUMN `username` VARCHAR(191) NULL AFTER `namespace`,
    ADD COLUMN `password_hash` VARCHAR(255) NULL AFTER `username`,
    ADD UNIQUE KEY `uq_users_username` (`username`);

ALTER TABLE `auth_tokens`
    ADD COLUMN `namespace` VARCHAR(64) NULL AFTER `subject_id`,
    ADD INDEX `idx_auth_tokens_expires` (`expires_at`);