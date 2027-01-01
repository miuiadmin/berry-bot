-- P10 / 2.2-W1-08: model discovery is gone (platform configuration is the only
-- source of truth) and every model starts shown.
--
-- * Drop rows the old `/v1/models` discovery pipeline created (`origin` =
--   'discovered'); collected models are re-filed by the next `hub.collect`.
-- * Any remaining model the old default left hidden is switched on
--   (`shownInPicker: true`), without touching `tickChosen`.
-- * Bump the catalog revision so pickers and clients refetch the cleaned list.
DELETE FROM `catalog_models`
WHERE JSON_UNQUOTE(JSON_EXTRACT(`model_json`, '$.origin')) = 'discovered';

UPDATE `catalog_models`
SET `model_json` = JSON_SET(`model_json`, '$.shownInPicker', CAST('true' AS JSON))
WHERE JSON_UNQUOTE(JSON_EXTRACT(`model_json`, '$.shownInPicker')) = 'false';

UPDATE `catalog_state`
SET `revision` = `revision` + 1;
