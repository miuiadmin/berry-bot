//! Optional OTLP/HTTP JSON log exporter (`BERRY_OTLP_LOGS_URL`, 2.2-W1-06).
//!
//! When the environment variable is set to an `http(s)` logs endpoint
//! (`…/v1/logs`), tracing events are also shaped as OTLP LogRecords and
//! batched to that endpoint in the background. Stdout logging (plain or
//! JSON via `BERRY_LOG_FORMAT=json`) is unchanged. The queue is bounded; a
//! full queue drops records instead of slowing the hub.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tracing::field::{Field, Visit};
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::layer::{Context, Layer};
use tracing_subscriber::registry::LookupSpan;

const QUEUE_CAPACITY: usize = 1024;
const BATCH_MAX: usize = 200;
const FLUSH_INTERVAL: Duration = Duration::from_secs(2);
const POST_TIMEOUT: Duration = Duration::from_secs(10);

/// Records dropped before reaching the exporter queue (bounded `try_send`).
static DROPPED: AtomicU64 = AtomicU64::new(0);
static SHUTDOWN: OnceLock<watch::Sender<bool>> = OnceLock::new();
static EXPORTER: OnceLock<Mutex<Option<JoinHandle<()>>>> = OnceLock::new();

/// Total OTLP records dropped because the export queue was full or closed.
pub fn dropped_total() -> u64 {
    DROPPED.load(Ordering::Relaxed)
}

#[derive(Clone)]
pub struct OtlpLayer {
    tx: mpsc::Sender<Value>,
}

#[derive(Default)]
struct FieldVisitor {
    message: Option<String>,
    fields: Vec<(String, String)>,
}

impl FieldVisitor {
    fn put(&mut self, name: &str, value: String) {
        if name == "message" {
            self.message = Some(strip_debug_quotes(value));
        } else {
            self.fields.push((name.to_string(), value));
        }
    }
}

fn strip_debug_quotes(mut value: String) -> String {
    if value.len() >= 2 && value.starts_with('"') && value.ends_with('"') {
        if let Ok(unescaped) = serde_json::from_str::<String>(&value) {
            return unescaped;
        }
        value.remove(0);
        value.pop();
    }
    value
}

impl Visit for FieldVisitor {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        self.put(field.name(), format!("{value:?}"));
    }

    fn record_str(&mut self, field: &Field, value: &str) {
        self.put(field.name(), value.to_string());
    }

    fn record_i64(&mut self, field: &Field, value: i64) {
        self.put(field.name(), value.to_string());
    }

    fn record_u64(&mut self, field: &Field, value: u64) {
        self.put(field.name(), value.to_string());
    }

    fn record_bool(&mut self, field: &Field, value: bool) {
        self.put(field.name(), value.to_string());
    }

    fn record_f64(&mut self, field: &Field, value: f64) {
        self.put(field.name(), value.to_string());
    }

    fn record_error(&mut self, field: &Field, value: &(dyn std::error::Error + 'static)) {
        self.put(field.name(), value.to_string());
    }
}

fn severity_number(level: &Level) -> u8 {
    match *level {
        Level::TRACE => 1,
        Level::DEBUG => 5,
        Level::INFO => 9,
        Level::WARN => 13,
        Level::ERROR => 17,
    }
}

fn now_unix_nanos() -> String {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos().to_string())
        .unwrap_or_else(|_| "0".to_string())
}

fn log_record(
    level: &Level,
    message: String,
    fields: &[(String, String)],
    span: Option<&str>,
) -> Value {
    let mut attributes: Vec<Value> = fields
        .iter()
        .map(|(key, value)| json!({"key": key, "value": {"stringValue": value}}))
        .collect();
    if let Some(span) = span {
        attributes.push(json!({"key": "tracing.span", "value": {"stringValue": span}}));
    }
    let now = now_unix_nanos();
    json!({
        "timeUnixNano": now,
        "observedTimeUnixNano": now,
        "severityNumber": severity_number(level),
        "severityText": level.as_str(),
        "body": {"stringValue": message},
        "attributes": attributes,
    })
}

impl<S> Layer<S> for OtlpLayer
where
    S: Subscriber + for<'a> LookupSpan<'a>,
{
    fn on_event(&self, event: &Event<'_>, ctx: Context<'_, S>) {
        let mut visitor = FieldVisitor::default();
        event.record(&mut visitor);
        let span = ctx.event_span(event).map(|span| span.name().to_string());
        let record = log_record(
            event.metadata().level(),
            visitor.message.unwrap_or_default(),
            &visitor.fields,
            span.as_deref(),
        );
        // Bounded queue: dropping under pressure never blocks a hub task.
        // Count drops so `/metrics` can expose loss instead of hiding it.
        if self.tx.try_send(record).is_err() {
            DROPPED.fetch_add(1, Ordering::Relaxed);
        }
    }
}

/// Build the OTLP/HTTP JSON payload for a batch of log records.
pub fn otlp_payload(records: Vec<Value>) -> Value {
    json!({
        "resourceLogs": [{
            "resource": {
                "attributes": [
                    {"key": "service.name", "value": {"stringValue": "berry-hub"}},
                    {"key": "service.version", "value": {"stringValue": env!("CARGO_PKG_VERSION")}},
                ]
            },
            "scopeLogs": [{
                "scope": {"name": "berry-hub", "version": env!("CARGO_PKG_VERSION")},
                "logRecords": records,
            }]
        }]
    })
}

/// Create the OTLP layer when `BERRY_OTLP_LOGS_URL` is set and a Tokio runtime
/// is current; otherwise `None` (no exporter thread/task is started).
pub fn layer_from_env() -> Option<OtlpLayer> {
    let url = std::env::var("BERRY_OTLP_LOGS_URL").ok()?;
    let url = url.trim().to_string();
    if url.is_empty() {
        return None;
    }
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        eprintln!(
            "berry-hub: BERRY_OTLP_LOGS_URL must start with http:// or https://; OTLP export disabled"
        );
        return None;
    }
    let handle = tokio::runtime::Handle::try_current().ok()?;
    let (tx, rx) = mpsc::channel::<Value>(QUEUE_CAPACITY);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let _ = SHUTDOWN.set(shutdown_tx);
    let task = handle.spawn(exporter_loop(url, rx, shutdown_rx));
    if let Ok(mut slot) = EXPORTER.get_or_init(|| Mutex::new(None)).lock() {
        *slot = Some(task);
    }
    Some(OtlpLayer { tx })
}

/// Signal the exporter to drain queued records and flush its final batch.
/// Called during graceful shutdown so records logged after the last periodic
/// tick are not lost on process exit.
pub async fn flush_on_exit(timeout: Duration) {
    if let Some(tx) = SHUTDOWN.get() {
        let _ = tx.send(true);
    }
    let handle = EXPORTER
        .get()
        .and_then(|slot| slot.lock().ok().and_then(|mut guard| guard.take()));
    if let Some(handle) = handle {
        let _ = tokio::time::timeout(timeout, handle).await;
    }
}

async fn exporter_loop(
    url: String,
    mut rx: mpsc::Receiver<Value>,
    mut shutdown: watch::Receiver<bool>,
) {
    let client = reqwest::Client::builder()
        .timeout(POST_TIMEOUT)
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    let mut ticker = tokio::time::interval(FLUSH_INTERVAL);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ticker.tick().await;
    let mut batch: Vec<Value> = Vec::with_capacity(BATCH_MAX);
    loop {
        tokio::select! {
            maybe = rx.recv() => match maybe {
                Some(record) => {
                    batch.push(record);
                    if batch.len() >= BATCH_MAX {
                        flush_batch(&client, &url, &mut batch).await;
                    }
                }
                None => {
                    flush_batch(&client, &url, &mut batch).await;
                    break;
                }
            },
            _ = ticker.tick() => {
                flush_batch(&client, &url, &mut batch).await;
            }
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    // Drain anything already queued, then flush the final
                    // batch before returning (graceful exit flush).
                    while let Ok(record) = rx.try_recv() {
                        batch.push(record);
                        if batch.len() >= BATCH_MAX {
                            flush_batch(&client, &url, &mut batch).await;
                        }
                    }
                    flush_batch(&client, &url, &mut batch).await;
                    break;
                }
            }
        }
    }
}

async fn flush_batch(client: &reqwest::Client, url: &str, batch: &mut Vec<Value>) {
    if batch.is_empty() {
        return;
    }
    let records = std::mem::take(batch);
    let body = match serde_json::to_vec(&otlp_payload(records)) {
        Ok(body) => body,
        Err(_) => return,
    };
    match client
        .post(url)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body)
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {}
        Ok(resp) => eprintln!(
            "berry-hub: OTLP log export failed with HTTP {}; batch dropped",
            resp.status().as_u16()
        ),
        Err(err) => eprintln!(
            "berry-hub: OTLP log export request failed ({}); batch dropped",
            err.without_url()
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracing_subscriber::layer::SubscriberExt;

    #[test]
    fn otlp_payload_wraps_records_and_severity_maps() {
        let record = log_record(
            &Level::WARN,
            "hello".to_string(),
            &[("answer".to_string(), "42".to_string())],
            Some("request"),
        );
        assert_eq!(record["severityNumber"], 13);
        assert_eq!(record["severityText"], "WARN");
        assert_eq!(record["body"]["stringValue"], "hello");
        assert_eq!(record["attributes"][0]["key"], "answer");
        assert_eq!(record["attributes"][1]["value"]["stringValue"], "request");
        let payload = otlp_payload(vec![record]);
        assert_eq!(
            payload["resourceLogs"][0]["scopeLogs"][0]["logRecords"][0]["severityText"],
            "WARN"
        );
        assert_eq!(
            payload["resourceLogs"][0]["resource"]["attributes"][0]["key"],
            "service.name"
        );
    }

    #[tokio::test]
    async fn flush_batch_posts_otlp_json_to_collector() {
        use std::sync::{Arc, Mutex};
        #[derive(Clone)]
        struct Seen(Arc<Mutex<Option<Value>>>);
        async fn collect(
            axum::extract::State(seen): axum::extract::State<Seen>,
            axum::Json(body): axum::Json<Value>,
        ) -> axum::http::StatusCode {
            *seen.0.lock().expect("seen lock") = Some(body);
            axum::http::StatusCode::OK
        }
        let seen = Seen(Arc::new(Mutex::new(None)));
        let app = axum::Router::new()
            .route("/v1/logs", axum::routing::post(collect))
            .with_state(seen.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind collector");
        let addr = listener.local_addr().expect("collector addr");
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let client = reqwest::Client::new();
        let mut batch = vec![log_record(
            &Level::ERROR,
            "export me".to_string(),
            &[],
            None,
        )];
        flush_batch(&client, &format!("http://{addr}/v1/logs"), &mut batch).await;
        assert!(batch.is_empty(), "flushed batch is drained");
        let mut got = None;
        for _ in 0..50 {
            if let Some(body) = seen.0.lock().expect("seen lock").take() {
                got = Some(body);
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let body = got.expect("collector received the OTLP batch");
        let record = &body["resourceLogs"][0]["scopeLogs"][0]["logRecords"][0];
        assert_eq!(record["body"]["stringValue"], "export me");
        assert_eq!(record["severityNumber"], 17);
        server.abort();
    }

    #[tokio::test]
    async fn layer_captures_message_fields_and_span() {
        let (tx, mut rx) = mpsc::channel::<Value>(8);
        let subscriber = tracing_subscriber::registry()
            .with(crate::otlp_logs::OtlpLayer { tx })
            .with(tracing_subscriber::filter::LevelFilter::INFO);
        let dispatch = tracing::dispatcher::Dispatch::new(subscriber);
        tracing::dispatcher::with_default(&dispatch, || {
            let span = tracing::info_span!("request");
            let _guard = span.enter();
            tracing::info!(answer = 42, "hello otlp");
        });
        let record = rx.try_recv().expect("captured OTLP record");
        assert_eq!(record["body"]["stringValue"], "hello otlp");
        let attrs = record["attributes"].as_array().expect("attributes");
        assert!(
            attrs
                .iter()
                .any(|a| a["key"] == "answer" && a["value"]["stringValue"] == "42")
        );
        assert!(
            attrs
                .iter()
                .any(|a| a["key"] == "tracing.span" && a["value"]["stringValue"] == "request")
        );
    }

    #[tokio::test]
    async fn exporter_loop_flushes_queued_records_on_shutdown() {
        use std::sync::{Arc, Mutex as StdMutex};
        #[derive(Clone)]
        struct Seen(Arc<StdMutex<Option<Value>>>);
        async fn collect(
            axum::extract::State(seen): axum::extract::State<Seen>,
            axum::Json(body): axum::Json<Value>,
        ) -> axum::http::StatusCode {
            *seen.0.lock().expect("seen lock") = Some(body);
            axum::http::StatusCode::OK
        }
        let seen = Seen(Arc::new(StdMutex::new(None)));
        let app = axum::Router::new()
            .route("/v1/logs", axum::routing::post(collect))
            .with_state(seen.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind collector");
        let addr = listener.local_addr().expect("collector addr");
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let (tx, rx) = mpsc::channel::<Value>(8);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let task = tokio::spawn(exporter_loop(
            format!("http://{addr}/v1/logs"),
            rx,
            shutdown_rx,
        ));
        tx.send(log_record(
            &Level::ERROR,
            "exit flush".to_string(),
            &[],
            None,
        ))
        .await
        .expect("queue record");
        shutdown_tx.send(true).expect("signal shutdown");
        tokio::time::timeout(Duration::from_secs(3), task)
            .await
            .expect("exporter exits after shutdown")
            .expect("exporter task");
        let mut got = None;
        for _ in 0..50 {
            if let Some(body) = seen.0.lock().expect("seen lock").take() {
                got = Some(body);
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let body = got.expect("collector received final batch on shutdown");
        assert_eq!(
            body["resourceLogs"][0]["scopeLogs"][0]["logRecords"][0]["body"]["stringValue"],
            "exit flush"
        );
        server.abort();
    }

    #[test]
    fn full_queue_increments_dropped_counter() {
        let (tx, _rx) = mpsc::channel::<Value>(1);
        tx.try_send(json!({"already": "full"}))
            .expect("fill bounded queue");
        let before = dropped_total();
        let subscriber = tracing_subscriber::registry()
            .with(OtlpLayer { tx })
            .with(tracing_subscriber::filter::LevelFilter::INFO);
        let dispatch = tracing::dispatcher::Dispatch::new(subscriber);
        tracing::dispatcher::with_default(&dispatch, || {
            tracing::info!("this record is dropped");
        });
        assert_eq!(
            dropped_total(),
            before + 1,
            "a full OTLP queue must count the lost record"
        );
    }
}
