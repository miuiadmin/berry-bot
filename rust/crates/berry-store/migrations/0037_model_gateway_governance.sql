-- Track 3-D: model gateway governance — per-call usage on the audit table,
-- daily usage aggregates for budgets/reports, and budget rows.

ALTER TABLE model_call_audit
  ADD COLUMN input_tokens BIGINT NULL,
  ADD COLUMN output_tokens BIGINT NULL,
  ADD COLUMN cache_read_tokens BIGINT NULL,
  ADD COLUMN cache_write_tokens BIGINT NULL,
  ADD COLUMN reasoning_tokens BIGINT NULL,
  ADD COLUMN cost_usd_micros BIGINT NULL,
  ADD COLUMN usage_source VARCHAR(16) NULL;

-- Daily usage aggregated per (day, namespace, session, agent, source, model).
-- `usage_key` is the SHA-256 of those fields (keeps the PK small and lets one
-- atomic upsert add a call's tokens).
CREATE TABLE model_usage_daily (
  usage_key CHAR(64) NOT NULL,
  day CHAR(10) NOT NULL,
  namespace VARCHAR(128) NOT NULL DEFAULT '',
  session_id VARCHAR(128) NOT NULL DEFAULT '',
  agent VARCHAR(16) NOT NULL,
  source_id VARCHAR(64) NOT NULL,
  model VARCHAR(256) NOT NULL,
  calls BIGINT NOT NULL DEFAULT 0,
  input_tokens BIGINT NOT NULL DEFAULT 0,
  output_tokens BIGINT NOT NULL DEFAULT 0,
  cache_read_tokens BIGINT NOT NULL DEFAULT 0,
  cache_write_tokens BIGINT NOT NULL DEFAULT 0,
  reasoning_tokens BIGINT NOT NULL DEFAULT 0,
  cost_usd_micros BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (usage_key),
  KEY idx_usage_daily_day (day),
  KEY idx_usage_daily_day_session (day, session_id),
  KEY idx_usage_daily_day_source (day, source_id),
  KEY idx_usage_daily_day_model (day, model(64))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE model_budgets (
  id VARCHAR(48) NOT NULL,
  scope_kind VARCHAR(16) NOT NULL,
  scope_id VARCHAR(256) NOT NULL DEFAULT '',
  window_kind VARCHAR(8) NOT NULL,
  soft_usd_micros BIGINT NULL,
  hard_usd_micros BIGINT NULL,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_model_budget_scope (scope_kind, scope_id, window_kind)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
