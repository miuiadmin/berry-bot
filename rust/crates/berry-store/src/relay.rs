//! Session relay tokens and the record of the calls that went through the
//! hub's model relay (E-08).
//!
//! A token is stored hashed only (sha256, hex); the hub mints the value once
//! and hands it to the session's runner with the prompt. Each token is bound
//! to one session, the machine that session runs on, and the gateways the
//! session's launch plan reaches through the hub.

use berry_protocol::ModelCallAuditRow;
use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::{Result, Store};

/// A session relay token as stored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayTokenRow {
    pub token_hash: String,
    pub session_id: String,
    pub machine_id: String,
    pub namespace: String,
    /// `claude:src_…` / `dsh:src_…`.
    pub gateways: Vec<String>,
    pub command_id: Option<String>,
    pub issued_at: i64,
    pub last_used_at: i64,
    pub revoked_at: Option<i64>,
}

/// A token to store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewRelayToken {
    pub token_hash: String,
    pub session_id: String,
    pub machine_id: String,
    pub namespace: String,
    pub gateways: Vec<String>,
    pub command_id: Option<String>,
    pub issued_at: i64,
}

fn token_from_row(row: &MySqlRow) -> Result<RelayTokenRow> {
    let raw: String = row.try_get("gateways_json")?;
    Ok(RelayTokenRow {
        token_hash: row.try_get("token_hash")?,
        session_id: row.try_get("session_id")?,
        machine_id: row.try_get("machine_id")?,
        namespace: row.try_get("namespace")?,
        gateways: serde_json::from_str(&raw)?,
        command_id: row.try_get("command_id")?,
        issued_at: row.try_get("issued_at")?,
        last_used_at: row.try_get("last_used_at")?,
        revoked_at: row.try_get("revoked_at")?,
    })
}

const TOKEN_COLUMNS: &str = "token_hash, session_id, machine_id, namespace, gateways_json, command_id, issued_at, last_used_at, revoked_at";

fn call_from_row(row: &MySqlRow) -> Result<ModelCallAuditRow> {
    Ok(ModelCallAuditRow {
        at: row.try_get("at_ms")?,
        session_id: row.try_get("session_id")?,
        caller: row.try_get("caller")?,
        provider: row.try_get("provider")?,
        gateway: row.try_get("gateway")?,
        model: row.try_get("model")?,
        outcome: row.try_get("outcome")?,
        reason: row.try_get("reason")?,
        reason_code: row.try_get("reason_code")?,
        status: row.try_get("status")?,
        bytes_in: row.try_get("bytes_in")?,
        bytes_out: row.try_get("bytes_out")?,
        ms: row.try_get("ms")?,
        first_byte_ms: row.try_get("first_byte_ms")?,
        input_tokens: row.try_get("input_tokens")?,
        output_tokens: row.try_get("output_tokens")?,
        cache_read_tokens: row.try_get("cache_read_tokens")?,
        cache_write_tokens: row.try_get("cache_write_tokens")?,
        reasoning_tokens: row.try_get("reasoning_tokens")?,
        cost_usd_micros: row.try_get("cost_usd_micros")?,
        usage_source: row.try_get("usage_source")?,
    })
}

impl Store {
    pub async fn insert_relay_token(&self, token: &NewRelayToken) -> Result<()> {
        let gateways = serde_json::to_string(&token.gateways)?;
        sqlx::query(
            "INSERT INTO relay_tokens (token_hash, session_id, machine_id, namespace, gateways_json, command_id, issued_at, last_used_at, revoked_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
        )
        .bind(&token.token_hash)
        .bind(&token.session_id)
        .bind(&token.machine_id)
        .bind(&token.namespace)
        .bind(&gateways)
        .bind(token.command_id.as_deref())
        .bind(token.issued_at)
        .bind(token.issued_at)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// A session's tokens, newest first.
    pub async fn relay_tokens_for_session(&self, session_id: &str) -> Result<Vec<RelayTokenRow>> {
        let sql = format!(
            "SELECT {TOKEN_COLUMNS} FROM relay_tokens WHERE session_id = ? ORDER BY issued_at DESC"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(token_from_row).collect()
    }

    pub async fn relay_token_by_hash(&self, hash: &str) -> Result<Option<RelayTokenRow>> {
        let sql = format!("SELECT {TOKEN_COLUMNS} FROM relay_tokens WHERE token_hash = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(hash)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(token_from_row).transpose()
    }

    /// Note that a token was used (its idle lifetime starts again).
    pub async fn touch_relay_token(&self, hash: &str, now: i64) -> Result<()> {
        sqlx::query("UPDATE relay_tokens SET last_used_at = ? WHERE token_hash = ?")
            .bind(now)
            .bind(hash)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Revoke one token.
    pub async fn revoke_relay_token(&self, hash: &str, now: i64) -> Result<()> {
        sqlx::query(
            "UPDATE relay_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
        )
        .bind(now)
        .bind(hash)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Revoke every token of a session (it ended, was archived or deleted).
    pub async fn revoke_relay_tokens_for_session(&self, session_id: &str, now: i64) -> Result<u64> {
        let result = sqlx::query(
            "UPDATE relay_tokens SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL",
        )
        .bind(now)
        .bind(session_id)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected())
    }

    /// Revoke every live token of a namespace (`logout-all`).
    pub async fn revoke_relay_tokens_for_namespace(
        &self,
        namespace: &str,
        now: i64,
    ) -> Result<u64> {
        let result = sqlx::query(
            "UPDATE relay_tokens SET revoked_at = ? WHERE namespace = ? AND revoked_at IS NULL",
        )
        .bind(now)
        .bind(namespace)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected())
    }

    /// Revoke every token (the catalog was switched off).
    pub async fn revoke_all_relay_tokens(&self, now: i64) -> Result<u64> {
        let result = sqlx::query("UPDATE relay_tokens SET revoked_at = ? WHERE revoked_at IS NULL")
            .bind(now)
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected())
    }

    /// Delete tokens that were revoked, or idle-expired, before `before`.
    pub async fn prune_relay_tokens(&self, before: i64) -> Result<u64> {
        let result = sqlx::query(
            "DELETE FROM relay_tokens WHERE (revoked_at IS NOT NULL AND revoked_at < ?) \
             OR (revoked_at IS NULL AND last_used_at < ?)",
        )
        .bind(before)
        .bind(before)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected())
    }

    pub async fn insert_model_call(&self, call: &ModelCallAuditRow) -> Result<()> {
        sqlx::query(
            "INSERT INTO model_call_audit (at_ms, session_id, caller, provider, gateway, model, outcome, reason, reason_code, status, bytes_in, bytes_out, ms, first_byte_ms, \
               input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd_micros, usage_source) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(call.at)
        .bind(call.session_id.as_deref())
        .bind(call.caller.as_deref())
        .bind(call.provider.as_deref())
        .bind(&call.gateway)
        .bind(call.model.as_deref())
        .bind(&call.outcome)
        .bind(call.reason.as_deref())
        .bind(&call.reason_code)
        .bind(call.status)
        .bind(call.bytes_in)
        .bind(call.bytes_out)
        .bind(call.ms)
        .bind(call.first_byte_ms)
        .bind(call.input_tokens)
        .bind(call.output_tokens)
        .bind(call.cache_read_tokens)
        .bind(call.cache_write_tokens)
        .bind(call.reasoning_tokens)
        .bind(call.cost_usd_micros)
        .bind(call.usage_source.as_deref())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// The newest calls, newest first; only those of `machine`'s sessions when
    /// it is given.
    pub async fn recent_model_calls(
        &self,
        limit: i64,
        machine: Option<&str>,
    ) -> Result<Vec<ModelCallAuditRow>> {
        let limit = limit.clamp(1, 500);
        let rows = match machine.map(str::trim).filter(|m| !m.is_empty()) {
            Some(machine) => {
                sqlx::query(
                    "SELECT at_ms, session_id, caller, provider, gateway, model, outcome, reason, reason_code, status, bytes_in, bytes_out, ms, first_byte_ms, \
                            input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd_micros, usage_source \
                     FROM model_call_audit WHERE caller = ? ORDER BY id DESC LIMIT ?",
                )
                .bind(machine)
                .bind(limit)
                .fetch_all(&self.pool)
                .await?
            }
            None => {
                sqlx::query(
                    "SELECT at_ms, session_id, caller, provider, gateway, model, outcome, reason, reason_code, status, bytes_in, bytes_out, ms, first_byte_ms, \
                            input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd_micros, usage_source \
                     FROM model_call_audit ORDER BY id DESC LIMIT ?",
                )
                .bind(limit)
                .fetch_all(&self.pool)
                .await?
            }
        };
        rows.iter().map(call_from_row).collect()
    }

    /// Delete calls recorded before `before`.
    pub async fn prune_model_calls(&self, before: i64) -> Result<u64> {
        let result = sqlx::query("DELETE FROM model_call_audit WHERE at_ms < ?")
            .bind(before)
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected())
    }
}
