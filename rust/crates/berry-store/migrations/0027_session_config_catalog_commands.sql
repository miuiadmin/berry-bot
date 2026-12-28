-- Session projection additions for the polished BerryEvent model:
-- configuration snapshot, command/tool/skill catalog, and recorded command runs.
ALTER TABLE session_state
  ADD COLUMN `config` LONGTEXT NULL,
  ADD COLUMN `catalog` LONGTEXT NULL,
  ADD COLUMN `commands` LONGTEXT NULL;
