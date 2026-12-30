//! The few runtime services [`crate::client::BerryClient`] needs from its
//! platform: spawning a background task, sleeping, a monotonic-ish clock and a
//! bounded wait.
//!
//! Native targets use tokio's runtime (the caller owns the runtime, as
//! before). `wasm32` uses the browser's own event loop: `spawn_local`, and
//! `setTimeout` promises for sleeps, so the client core runs in the page with
//! the same code path as the native clients (and the UniFFI bindings).

use std::future::Future;
use std::time::Duration;

/// Marker for the auto traits a value must have on this platform.
///
/// Native: `Send + Sync` (the client crosses tokio worker threads). wasm32 is
/// single-threaded and browser handles (`web_sys::WebSocket`, JS callbacks)
/// are neither, so the bound is empty there — the same struct compiles on
/// both targets without per-field `cfg`.
#[cfg(not(target_arch = "wasm32"))]
pub trait MaybeSendSync: Send + Sync {}
#[cfg(not(target_arch = "wasm32"))]
impl<T: Send + Sync + ?Sized> MaybeSendSync for T {}

#[cfg(target_arch = "wasm32")]
pub trait MaybeSendSync {}
#[cfg(target_arch = "wasm32")]
impl<T: ?Sized> MaybeSendSync for T {}

#[cfg(not(target_arch = "wasm32"))]
mod imp {
    use super::*;

    pub use tokio::time::Instant;

    /// Handle to a spawned background task; `abort` stops it at its next
    /// await point.
    pub struct TaskHandle(tokio::task::JoinHandle<()>);

    impl TaskHandle {
        pub fn abort(&self) {
            self.0.abort();
        }
    }

    pub fn spawn<F>(future: F) -> TaskHandle
    where
        F: Future<Output = ()> + Send + 'static,
    {
        TaskHandle(tokio::spawn(future))
    }

    pub async fn sleep(duration: Duration) {
        tokio::time::sleep(duration).await;
    }

    pub async fn sleep_until(deadline: Instant) {
        tokio::time::sleep_until(deadline).await;
    }

    /// Run `future`, giving up after `duration` (`Err(())` on timeout).
    #[allow(clippy::result_unit_err)]
    pub async fn timeout<F: Future>(duration: Duration, future: F) -> Result<F::Output, ()> {
        tokio::time::timeout(duration, future).await.map_err(|_| ())
    }
}

#[cfg(target_arch = "wasm32")]
mod imp {
    use super::*;

    use futures_util::future::{AbortHandle, Abortable, Either, select};
    use std::ops::{Add, Sub};

    /// Millisecond clock from `Date.now()` (the browser's clock, same epoch as
    /// the hub's timestamps).
    #[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
    pub struct Instant(Duration);

    impl Instant {
        pub fn now() -> Self {
            let ms = js_sys::Date::now();
            let ms = if ms.is_finite() && ms > 0.0 {
                ms as u64
            } else {
                0
            };
            Self(Duration::from_millis(ms))
        }

        pub fn saturating_duration_since(&self, earlier: Instant) -> Duration {
            self.0.saturating_sub(earlier.0)
        }
    }

    impl Add<Duration> for Instant {
        type Output = Instant;
        fn add(self, rhs: Duration) -> Instant {
            Instant(self.0 + rhs)
        }
    }

    impl Sub for Instant {
        type Output = Duration;
        fn sub(self, rhs: Instant) -> Duration {
            self.0.saturating_sub(rhs.0)
        }
    }

    /// Handle to a spawned task; `abort` drops it at its next await point.
    pub struct TaskHandle(AbortHandle);

    impl TaskHandle {
        pub fn abort(&self) {
            self.0.abort();
        }
    }

    pub fn spawn<F>(future: F) -> TaskHandle
    where
        F: Future<Output = ()> + 'static,
    {
        let (handle, registration) = AbortHandle::new_pair();
        wasm_bindgen_futures::spawn_local(async move {
            // The caller observes cancellation through the task's own stop
            // signals; `Aborted` itself needs no handling.
            let _ = Abortable::new(future, registration).await;
        });
        TaskHandle(handle)
    }

    pub async fn sleep(duration: Duration) {
        // setTimeout clamps to i32 milliseconds (24.8 days).
        let ms = duration.as_millis().min(i32::MAX as u128) as i32;
        let promise = js_sys::Promise::new(&mut |resolve, _reject| {
            if let Some(window) = web_sys::window() {
                let _ = window.set_timeout_with_callback_and_timeout_and_arguments_0(&resolve, ms);
            }
        });
        let _ = wasm_bindgen_futures::JsFuture::from(promise).await;
    }

    pub async fn sleep_until(deadline: Instant) {
        let now = Instant::now();
        sleep(deadline.saturating_duration_since(now)).await;
    }

    /// Run `future`, giving up after `duration` (`Err(())` on timeout).
    #[allow(clippy::result_unit_err)]
    pub async fn timeout<F: Future>(duration: Duration, future: F) -> Result<F::Output, ()> {
        let mut future = std::pin::pin!(future);
        let mut timer = std::pin::pin!(sleep(duration));
        match select(future.as_mut(), timer.as_mut()).await {
            Either::Left((output, _)) => Ok(output),
            Either::Right((_, _)) => Err(()),
        }
    }
}

pub use imp::*;
