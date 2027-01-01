//! Cancel-safe DB execution boundary for HTTP read handlers.
//!
//! In `sqlx-mysql 0.9.x`, dropping an in-flight query future mid-packet (for
//! example when a mobile browser aborts a slow request and nginx closes the
//! upstream with 499) can leave the MySQL TCP stream misaligned and cause the
//! background `return_to_pool` ping to hold the pool permit until MySQL's
//! `wait_timeout`. Running heavy DB read workflows inside an independent Tokio
//! task decouples client disconnect cancellation from `sqlx` I/O: the HTTP
//! handler returns immediately on disconnect while the DB task completes within
//! MySQL's bounded `max_execution_time` (8s) and returns a healthy connection
//! back to `read_pool`.

use std::future::Future;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use tokio::sync::Semaphore;

use crate::error::ApiError;

/// Shared bounded admission limiter for heavy HTTP read endpoints (`/timeline`,
/// `/snapshot`, `/sessions`, `/messages`), configured via
/// `BERRY_TIMELINE_MAX_CONCURRENCY` (default `6`, clamped `1..=64`) so
/// concurrent mobile/web reloads queue smoothly without ever exhausting
/// `read_pool`.
pub fn heavy_read_semaphore() -> Arc<Semaphore> {
    static SEM: OnceLock<Arc<Semaphore>> = OnceLock::new();
    SEM.get_or_init(|| {
        let limit = std::env::var("BERRY_TIMELINE_MAX_CONCURRENCY")
            .ok()
            .and_then(|v| v.trim().parse::<usize>().ok())
            .unwrap_or(6)
            .clamp(1, 64);
        Arc::new(Semaphore::new(limit))
    })
    .clone()
}

/// Bounded concurrency limiter (`2`) for asynchronous `turn.ended` checkpoint
/// rebuilds so simultaneous turn completions never stampede the MySQL write pool.
pub fn checkpoint_rebuild_semaphore() -> Arc<Semaphore> {
    static SEM: OnceLock<Arc<Semaphore>> = OnceLock::new();
    SEM.get_or_init(|| Arc::new(Semaphore::new(2))).clone()
}

/// Spawn a bounded `turn.ended` checkpoint rebuild off the hot runner WS loop.
pub fn spawn_bounded_checkpoint_rebuild(store: &berry_store::Store, session_id: String) {
    let cp_store = store.clone();
    let cp_sem = checkpoint_rebuild_semaphore();
    tokio::spawn(async move {
        let Ok(_permit) = cp_sem.acquire_owned().await else {
            return;
        };
        if let Err(err) = cp_store.rebuild_session_checkpoint(&session_id).await {
            tracing::debug!(
                session_id = %session_id,
                error = %err,
                "session checkpoint update skipped"
            );
        }
    });
}

/// Execute a DB-backed future on an independent Tokio task so HTTP client
/// cancellation (499) never drops an in-flight `sqlx-mysql` future mid-stream.
pub async fn run_cancel_safe<T, F>(fut: F) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: Future<Output = Result<T, ApiError>> + Send + 'static,
{
    match tokio::spawn(fut).await {
        Ok(result) => result,
        Err(join_err) => {
            tracing::error!(error = %join_err, "cancel-safe db task panicked or cancelled");
            Err(ApiError::internal("database worker task failed"))
        }
    }
}

/// Acquire a bounded admission permit from `semaphore` (failing fast with HTTP
/// 503 + `Retry-After` rather than piling up on the MySQL pool), then execute
/// `fut` inside [`run_cancel_safe`].
pub async fn run_cancel_safe_guarded<T, F>(
    semaphore: Arc<Semaphore>,
    wait_budget: Duration,
    fut: F,
) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: Future<Output = Result<T, ApiError>> + Send + 'static,
{
    let permit = tokio::time::timeout(wait_budget, semaphore.acquire_owned())
        .await
        .map_err(|_| {
            ApiError::service_unavailable(
                "db_read_overloaded",
                "hub read concurrency limit reached; please retry shortly",
            )
            .with_retry_after(2)
        })?
        .map_err(|_| ApiError::service_unavailable("server_shutting_down", "hub shutting down"))?;
    run_cancel_safe(async move {
        let _permit = permit;
        fut.await
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[tokio::test]
    async fn cancel_safe_completes_inner_work_even_when_caller_drops_future() {
        let completed = Arc::new(AtomicBool::new(false));
        let flag = completed.clone();
        let caller = tokio::spawn(async move {
            let _ = run_cancel_safe(async move {
                tokio::time::sleep(Duration::from_millis(40)).await;
                flag.store(true, Ordering::Release);
                Ok::<(), ApiError>(())
            })
            .await;
        });
        tokio::time::sleep(Duration::from_millis(10)).await;
        caller.abort();
        let _ = caller.await;
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert!(
            completed.load(Ordering::Acquire),
            "inner DB work must finish cleanly after HTTP caller abort"
        );
    }

    #[tokio::test]
    async fn guarded_returns_503_with_retry_after_when_admission_saturated() {
        let sem = Arc::new(Semaphore::new(1));
        let _held = sem.clone().acquire_owned().await.unwrap();
        let err = run_cancel_safe_guarded(sem, Duration::from_millis(20), async {
            Ok::<(), ApiError>(())
        })
        .await
        .unwrap_err();
        assert_eq!(err.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(err.code, "db_read_overloaded");
        assert_eq!(err.retry_after, Some(2));
    }
}
