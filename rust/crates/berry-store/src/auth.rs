//! Auth repository: users (`username` + password hash) and hashed bearer
//! tokens (`auth_tokens`). The store never stores plaintext tokens or
//! passwords; callers pass in the already-hashed values.

use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::models::{TokenRow, UserRow, UserRowWithHash};
use crate::store::{gen_id, now_ms};
use crate::{Result, Store, StoreError};

fn is_duplicate_key(err: &sqlx::Error) -> bool {
    match err {
        sqlx::Error::Database(db) => {
            db.is_unique_violation() || db.code().as_deref() == Some("1062")
        }
        _ => false,
    }
}

fn row_to_user(row: &MySqlRow) -> Result<UserRow> {
    Ok(UserRow {
        id: row.try_get("id")?,
        namespace: row.try_get("namespace")?,
        username: row.try_get("username")?,
        created_at: row.try_get("created_at")?,
    })
}

fn row_to_user_with_hash(row: &MySqlRow) -> Result<UserRowWithHash> {
    Ok(UserRowWithHash {
        id: row.try_get("id")?,
        namespace: row.try_get("namespace")?,
        username: row.try_get("username")?,
        password_hash: row.try_get("password_hash")?,
        created_at: row.try_get("created_at")?,
    })
}

fn row_to_token(row: &MySqlRow) -> Result<TokenRow> {
    Ok(TokenRow {
        id: row.try_get("id")?,
        subject_kind: row.try_get("subject_kind")?,
        subject_id: row.try_get("subject_id")?,
        namespace: row.try_get("namespace")?,
        token_hash: row.try_get("token_hash")?,
        scopes: row.try_get("scopes")?,
        expires_at: row.try_get("expires_at")?,
        revoked_at: row.try_get("revoked_at")?,
        created_at: row.try_get("created_at")?,
    })
}

const USER_COLUMNS: &str = "id, namespace, COALESCE(username, '') AS username, created_at";
const USER_WITH_HASH_COLUMNS: &str =
    "id, namespace, COALESCE(username, '') AS username, password_hash, created_at";
const TOKEN_COLUMNS: &str = "id, subject_kind, subject_id, namespace, token_hash, scopes, expires_at, revoked_at, created_at";

/// Outcome of the atomic first-user bootstrap helper
/// [`Store::create_first_user_if_none`].
#[derive(Debug, Clone)]
pub enum FirstUserOutcome {
    /// The caller created the first user (namespace chosen by the caller; the
    /// hub always passes `"default"` for the anonymous bootstrap path).
    Created(UserRow),
    /// A user already existed when the bootstrap lock was acquired; nothing
    /// was inserted.
    AlreadyExists,
}

/// MySQL named lock protecting the anonymous first-user bootstrap path.
/// Named locks are server-wide, so every hub instance sharing a MySQL server
/// serializes here.
const AUTH_BOOTSTRAP_LOCK: &str = "berry_auth_bootstrap";
/// Seconds to wait for the bootstrap lock before failing the request.
const AUTH_BOOTSTRAP_LOCK_TIMEOUT_SECS: u64 = 5;

/// Insert the first user when none exists, on `conn` (caller already holds
/// [`AUTH_BOOTSTRAP_LOCK`] on this exact connection). The count check, INSERT
/// and lookup run on the same connection so the lock stays held across the
/// whole check-then-act.
async fn insert_first_user_locked(
    conn: &mut sqlx::MySqlConnection,
    namespace: &str,
    username: &str,
    password_hash: &str,
) -> Result<FirstUserOutcome> {
    let count_row = sqlx::query("SELECT CAST(COUNT(*) AS SIGNED) AS n FROM users")
        .fetch_one(&mut *conn)
        .await?;
    let count: i64 = count_row.try_get("n")?;
    if count > 0 {
        return Ok(FirstUserOutcome::AlreadyExists);
    }

    let id = gen_id("usr");
    let now = now_ms();
    let res = sqlx::query(
        "INSERT INTO users (id, namespace, name, username, password_hash, created_at) \
         VALUES (?, ?, NULL, ?, ?, ?)",
    )
    .bind(&id)
    .bind(namespace)
    .bind(username)
    .bind(password_hash)
    .bind(now)
    .execute(&mut *conn)
    .await;
    match res {
        Ok(_) => {}
        Err(err) if is_duplicate_key(&err) => {
            return Ok(FirstUserOutcome::AlreadyExists);
        }
        Err(err) => return Err(err.into()),
    }
    let sql = format!("SELECT {USER_COLUMNS} FROM users WHERE id = ?");
    let row = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(&id)
        .fetch_optional(&mut *conn)
        .await?;
    let row =
        row.ok_or_else(|| StoreError::Conflict(format!("user {id} vanished after insert")))?;
    Ok(FirstUserOutcome::Created(row_to_user(&row)?))
}

impl Store {
    /// Number of user rows (used to gate unauthenticated first-user register).
    pub async fn count_users(&self) -> Result<i64> {
        let row = sqlx::query("SELECT CAST(COUNT(*) AS SIGNED) AS n FROM users")
            .fetch_one(&self.pool)
            .await?;
        Ok(row.try_get("n")?)
    }

    /// Atomically create the first user in `namespace` if no user exists yet.
    ///
    /// Acquires the MySQL named lock `berry_auth_bootstrap` on one dedicated
    /// connection (`pool.acquire()`), then on that same connection re-checks
    /// `COUNT(*) FROM users == 0` and inserts. The lock is released on that
    /// connection before returning (the connection is discarded if the release
    /// itself fails so the lock cannot leak back into the pool). Concurrent
    /// callers serialize on the lock: exactly one gets
    /// [`FirstUserOutcome::Created`], the rest get
    /// [`FirstUserOutcome::AlreadyExists`]. Callers (the hub) pass
    /// `namespace = "default"` for the anonymous bootstrap path.
    pub async fn create_first_user_if_none(
        &self,
        namespace: &str,
        username: &str,
        password_hash: &str,
    ) -> Result<FirstUserOutcome> {
        let mut conn = self.pool.acquire().await?;
        let lock_row = sqlx::query("SELECT GET_LOCK(?, ?)")
            .bind(AUTH_BOOTSTRAP_LOCK)
            .bind(AUTH_BOOTSTRAP_LOCK_TIMEOUT_SECS as i64)
            .fetch_one(&mut *conn)
            .await?;
        let acquired: Option<i64> = lock_row.try_get(0)?;
        if acquired != Some(1) {
            conn.close_on_drop();
            return Err(StoreError::Db(sqlx::Error::Protocol(
                "failed to acquire auth bootstrap lock".to_string(),
            )));
        }

        let outcome = insert_first_user_locked(&mut conn, namespace, username, password_hash).await;
        let released = sqlx::query("SELECT RELEASE_LOCK(?)")
            .bind(AUTH_BOOTSTRAP_LOCK)
            .fetch_one(&mut *conn)
            .await;
        if let Err(err) = released {
            // Drop the connection instead of returning it to the pool holding
            // the named lock.
            conn.close_on_drop();
            if outcome.is_ok() {
                return Err(err.into());
            }
        }
        outcome
    }

    /// Insert a user. A duplicate `username` maps to [`StoreError::Conflict`].
    pub async fn create_user(
        &self,
        namespace: &str,
        username: &str,
        password_hash: &str,
    ) -> Result<UserRow> {
        let id = gen_id("usr");
        let now = now_ms();
        let res = sqlx::query(
            "INSERT INTO users (id, namespace, name, username, password_hash, created_at) \
             VALUES (?, ?, NULL, ?, ?, ?)",
        )
        .bind(&id)
        .bind(namespace)
        .bind(username)
        .bind(password_hash)
        .bind(now)
        .execute(&self.pool)
        .await;
        match res {
            Ok(_) => {}
            Err(err) if is_duplicate_key(&err) => {
                return Err(StoreError::Conflict(format!(
                    "username {username} is already taken"
                )));
            }
            Err(err) => return Err(err.into()),
        }
        self.get_user(&id)
            .await?
            .ok_or_else(|| StoreError::Conflict(format!("user {id} vanished after insert")))
    }

    pub async fn get_user(&self, id: &str) -> Result<Option<UserRow>> {
        let sql = format!("SELECT {USER_COLUMNS} FROM users WHERE id = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(id)
            .fetch_optional(&self.read_pool)
            .await?;
        match row {
            Some(row) => Ok(Some(row_to_user(&row)?)),
            None => Ok(None),
        }
    }

    pub async fn get_user_by_username(&self, username: &str) -> Result<Option<UserRowWithHash>> {
        let sql = format!("SELECT {USER_WITH_HASH_COLUMNS} FROM users WHERE username = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(username)
            .fetch_optional(&self.pool)
            .await?;
        match row {
            Some(row) => Ok(Some(row_to_user_with_hash(&row)?)),
            None => Ok(None),
        }
    }

    /// Insert an auth token row (hashed token only) and return its id.
    #[allow(clippy::too_many_arguments)]
    pub async fn create_auth_token(
        &self,
        subject_kind: &str,
        subject_id: &str,
        namespace: Option<&str>,
        token_hash: &str,
        scopes: &str,
        expires_at: Option<i64>,
    ) -> Result<String> {
        let id = gen_id("tok");
        let now = now_ms();
        sqlx::query(
            "INSERT INTO auth_tokens (id, subject_kind, subject_id, namespace, token_hash, scopes, expires_at, revoked_at, created_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)",
        )
        .bind(&id)
        .bind(subject_kind)
        .bind(subject_id)
        .bind(namespace)
        .bind(token_hash)
        .bind(scopes)
        .bind(expires_at)
        .bind(now)
        .execute(&self.pool)
        .await?;
        Ok(id)
    }

    /// Look up a token by its hash; only unrevoked, unexpired rows match.
    pub async fn find_valid_token(&self, token_hash: &str) -> Result<Option<TokenRow>> {
        let now = now_ms();
        let sql = format!(
            "SELECT {TOKEN_COLUMNS} FROM auth_tokens \
             WHERE token_hash = ? AND revoked_at IS NULL \
               AND (expires_at IS NULL OR expires_at > ?)"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(token_hash)
            .bind(now)
            .fetch_optional(&self.read_pool)
            .await?;
        match row {
            Some(row) => Ok(Some(row_to_token(&row)?)),
            None => Ok(None),
        }
    }

    /// Look up a token by hash regardless of expiry/revocation (diagnostics).
    pub async fn get_token_by_hash(&self, token_hash: &str) -> Result<Option<TokenRow>> {
        let sql = format!("SELECT {TOKEN_COLUMNS} FROM auth_tokens WHERE token_hash = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(token_hash)
            .fetch_optional(&self.read_pool)
            .await?;
        match row {
            Some(row) => Ok(Some(row_to_token(&row)?)),
            None => Ok(None),
        }
    }

    /// Revoke a token by id. Returns `true` when a row was newly revoked.
    pub async fn revoke_token(&self, id: &str) -> Result<bool> {
        let now = now_ms();
        let res = sqlx::query(
            "UPDATE auth_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
        )
        .bind(now)
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    /// L-01: revoke every active auth token belonging to `user_id` (`logout-all`).
    pub async fn revoke_all_user_tokens(&self, user_id: &str) -> Result<u64> {
        let now = now_ms();
        let res = sqlx::query(
            "UPDATE auth_tokens SET revoked_at = ? \
             WHERE subject_kind = 'user' AND subject_id = ? AND revoked_at IS NULL",
        )
        .bind(now)
        .bind(user_id)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected())
    }

    /// P1 A-07 (S-10): revoke every active `session-tools` / `bot-tools` token
    /// inside `namespace` when the owner invokes `logout-all`.
    pub async fn revoke_namespace_session_tokens(&self, namespace: &str) -> Result<u64> {
        let now = now_ms();
        let res = sqlx::query(
            "UPDATE auth_tokens SET revoked_at = ? \
             WHERE subject_kind = 'session' AND namespace = ? AND revoked_at IS NULL",
        )
        .bind(now)
        .bind(namespace)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected())
    }

    /// Revoke a token by its hash. Returns `true` when a row was newly revoked.
    pub async fn revoke_by_hash(&self, token_hash: &str) -> Result<bool> {
        let now = now_ms();
        let res = sqlx::query(
            "UPDATE auth_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
        )
        .bind(now)
        .bind(token_hash)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    /// List tokens for a subject (newest first).
    /// End every token a subject still has. How many were ended.
    pub async fn revoke_tokens_for_subject(
        &self,
        subject_kind: &str,
        subject_id: &str,
    ) -> Result<u64> {
        let done = sqlx::query(
            "UPDATE auth_tokens SET revoked_at = ? WHERE subject_kind = ? AND subject_id = ? AND revoked_at IS NULL",
        )
        .bind(now_ms())
        .bind(subject_kind)
        .bind(subject_id)
        .execute(&self.pool)
        .await?;
        Ok(done.rows_affected())
    }

    pub async fn list_tokens_for_subject(
        &self,
        subject_kind: &str,
        subject_id: &str,
    ) -> Result<Vec<TokenRow>> {
        let sql = format!(
            "SELECT {TOKEN_COLUMNS} FROM auth_tokens WHERE subject_kind = ? AND subject_id = ? ORDER BY created_at DESC, id ASC"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(subject_kind)
            .bind(subject_id)
            .fetch_all(&self.pool)
            .await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            out.push(row_to_token(&row)?);
        }
        Ok(out)
    }

    /// Delete tokens whose `expires_at` is set and strictly before `now`
    /// (L-01 token hygiene). Returns the number of rows removed.
    pub async fn delete_expired_tokens(&self, now: i64) -> Result<u64> {
        let res =
            sqlx::query("DELETE FROM auth_tokens WHERE expires_at IS NOT NULL AND expires_at < ?")
                .bind(now)
                .execute(&self.pool)
                .await?;
        Ok(res.rows_affected())
    }

    /// Keep only the newest `max_tokens` tokens for a subject, deleting older
    /// rows (L-01 per-user token cap). `max_tokens == 0` is a no-op. Ties on
    /// `created_at` are broken by `id DESC` (newest id kept). Returns the
    /// number of rows removed.
    pub async fn prune_excess_tokens(
        &self,
        subject_kind: &str,
        subject_id: &str,
        max_tokens: u64,
    ) -> Result<u64> {
        if max_tokens == 0 {
            return Ok(0);
        }
        let offset = i64::try_from(max_tokens).unwrap_or(i64::MAX);
        let res = sqlx::query(
            "DELETE t FROM auth_tokens t JOIN ( \
               SELECT id FROM auth_tokens WHERE subject_kind = ? AND subject_id = ? \
               ORDER BY created_at DESC, id DESC LIMIT 18446744073709551615 OFFSET ? \
             ) old ON old.id = t.id",
        )
        .bind(subject_kind)
        .bind(subject_id)
        .bind(offset)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected())
    }
}
