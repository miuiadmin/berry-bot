-- P12 / 2.2-W2-02: signed `tar.zst` runner packages (berry-runner + berry CLI
-- in one archive). Raw executable builds keep the old rows untouched; these
-- nullable columns are additive so an older hub can still run on the schema.
--
-- * `sha256`/`size` remain the runner executable's identity (what a machine
--   compares its own binary against).
-- * `package_sha256`/`package_size` describe the downloaded archive blob.
-- * `ota_manifest` is the raw signed JSON envelope served as
--   `X-Berry-Ota-Manifest`.

ALTER TABLE `runner_builds`
    ADD COLUMN `package_format` VARCHAR(16) NULL AFTER `size`,
    ADD COLUMN `package_sha256` CHAR(64) NULL AFTER `package_format`,
    ADD COLUMN `package_size` BIGINT NULL AFTER `package_sha256`,
    ADD COLUMN `ota_manifest` MEDIUMTEXT NULL AFTER `package_size`;
