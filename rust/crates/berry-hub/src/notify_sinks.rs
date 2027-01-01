//! Outbound HTTP sink transports (webhook / Telegram / ServerChan) split out
//! of `notify.rs` to keep the module well within Berry 2.0's A3 1,500-line limit.

use super::*;

pub(super) async fn send_webhook(
    client: &reqwest::Client,
    config: &NotifyConfig,
    message: &NotificationMessage,
) -> Option<SinkOutcome> {
    let url = config.webhook_url.as_deref()?;
    let payload = json!({
        "kind": &message.kind,
        "eventId": &message.event_id,
        "sessionId": &message.session_id,
        "title": &message.title,
        "text": &message.text,
        "timestamp": message.timestamp,
        "source": "berry-hub",
    });
    match client.post(url).json(&payload).send().await {
        Ok(resp) if resp.status().is_success() => {
            tracing::info!(
                sink = "webhook",
                event_id = %message.event_id,
                "webhook took the message"
            );
            Some(SinkOutcome::Taken)
        }
        Ok(resp) => {
            let status = resp.status();
            tracing::warn!(
                sink = "webhook",
                event_id = %message.event_id,
                status = status.as_u16(),
                "notification sink returned non-2xx"
            );
            // 5xx is a server fault the durable outbox should retry; 4xx is a
            // definitive refusal.
            if status.is_server_error() {
                Some(SinkOutcome::Failed)
            } else {
                Some(SinkOutcome::Refused)
            }
        }
        Err(err) => {
            tracing::warn!(
                sink = "webhook",
                event_id = %message.event_id,
                error = %err.without_url(),
                "notification request failed"
            );
            Some(SinkOutcome::Failed)
        }
    }
}

pub(super) async fn send_telegram(
    client: &reqwest::Client,
    config: &NotifyConfig,
    hub: Option<&AppState>,
    message: &NotificationMessage,
) -> Option<SinkOutcome> {
    let (Some(token), Some(chat_id)) = (
        config.telegram_bot_token.as_deref(),
        config.telegram_chat_id.as_deref(),
    ) else {
        return None;
    };
    // The URL carries the bot token: it never reaches a log line.
    let url = format!(
        "{}/bot{}/sendMessage",
        config.telegram_api_base.trim_end_matches('/'),
        token
    );
    let body = serde_json::to_vec(&json!({
        "chat_id": telegram_chat_id_value(chat_id),
        "text": format!("[{}] {}\n{}", message.kind, message.title, message.text),
    }))
    .unwrap_or_default();
    let direct = client
        .post(&url)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body.clone())
        .send()
        .await;
    let (outcome, status_code, how) = match direct {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let bytes = resp.bytes().await.unwrap_or_default();
            (telegram_outcome(status, &bytes), status, "direct")
        }
        Err(err) => {
            // No answer at all. The hub's host has no way to the Bot API; a
            // machine that does makes the same call through the relay's
            // machine-call path (as a push to FCM goes), the hub's answer being
            // what the Bot API answered there.
            let Some(hub) = hub else {
                tracing::warn!(
                    sink = "telegram",
                    event_id = %message.event_id,
                    error = %err.without_url(),
                    "notification request failed"
                );
                return Some(SinkOutcome::Failed);
            };
            let mut headers = BTreeMap::new();
            headers.insert(
                reqwest::header::CONTENT_TYPE.as_str().to_string(),
                "application/json".to_string(),
            );
            match crate::relay::http_via_machine(hub, "POST", &url, headers, &body, "default").await
            {
                Ok((status, bytes)) => (telegram_outcome(status, &bytes), status, "machine"),
                Err(_) => {
                    // A machine's reason may name the URL it was asked to call,
                    // and the URL carries the token: the reason is not logged.
                    tracing::warn!(
                        sink = "telegram",
                        event_id = %message.event_id,
                        "the hub cannot reach the Bot API, and no online machine could make the call for it"
                    );
                    return Some(SinkOutcome::Failed);
                }
            }
        }
    };
    match outcome {
        Ok(()) => {
            tracing::info!(
                sink = "telegram",
                event_id = %message.event_id,
                via = how,
                "telegram took the message"
            );
            Some(SinkOutcome::Taken)
        }
        Err(reason) => {
            tracing::warn!(
                sink = "telegram",
                event_id = %message.event_id,
                status = %reason,
                "telegram refused the message"
            );
            if (500..600).contains(&status_code) {
                Some(SinkOutcome::Failed)
            } else {
                Some(SinkOutcome::Refused)
            }
        }
    }
}

/// What the Bot API answered: it took the message, or it refused it — the
/// status is not 2xx and `ok` is false, with a `description`.
pub(super) fn telegram_outcome(status: u16, body: &[u8]) -> Result<(), String> {
    let reply = serde_json::from_slice::<Value>(body).ok();
    if let Some(reply) = reply.as_ref() {
        if reply.get("ok").and_then(Value::as_bool) == Some(true) && (200..300).contains(&status) {
            return Ok(());
        }
        let description = reply
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("");
        return Err(if description.is_empty() {
            format!("status {status}")
        } else {
            format!("status {status}: {description}")
        });
    }
    if (200..300).contains(&status) {
        Ok(())
    } else {
        Err(format!("status {status}"))
    }
}

/// Why ServerChan did not take a push.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum ServerChanRefusal {
    /// The day's quota is spent: nothing more is tried today.
    Quota(String),
    Other(String),
}

/// ServerChan answers HTTP 200 with a non-zero `code` when it refuses a push
/// (unknown key, over quota), so the status line alone cannot tell whether the
/// message left: the body's `code` can. The spent quota is `code 40001` saying
/// so ("超过当天的发送次数限制"); the same code with other words is another fault.
pub(super) async fn serverchan_outcome(resp: reqwest::Response) -> Result<(), ServerChanRefusal> {
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let body = serde_json::from_str::<Value>(&text).ok();
    let code = body
        .as_ref()
        .and_then(|v| v.get("code"))
        .and_then(Value::as_i64);
    match code {
        Some(0) => Ok(()),
        Some(code) => {
            let detail = body
                .as_ref()
                .and_then(|v| v.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let reason = if detail.is_empty() {
                format!("code {code}")
            } else {
                format!("code {code}: {detail}")
            };
            let spent_quota = code == 40001 && detail.contains("发送次数");
            Err(if spent_quota {
                ServerChanRefusal::Quota(reason)
            } else {
                ServerChanRefusal::Other(reason)
            })
        }
        // Not the shape we know: go by the status line.
        None if status.is_success() => Ok(()),
        None => Err(ServerChanRefusal::Other(format!(
            "status {}",
            status.as_u16()
        ))),
    }
}

/// At the hub's start, before any push can be sent: read back the day's
/// ServerChan count the last hub process wrote down. The count is what keeps
/// the hub to its cap; a cap that a restart forgets is no cap — the hub is
/// swapped many times on a development day, and each swap would hand it the
/// day's pushes again, out of the share the outage alert relies on.
pub async fn restore_serverchan_budget(state: &AppState) {
    let Some(notifier) = state.notifier.as_ref() else {
        return;
    };
    let read = match state
        .store
        .get_hub_setting(SERVERCHAN_BUDGET_SETTING_KEY)
        .await
    {
        Ok(Some(row)) => serde_json::from_value::<BudgetState>(row.value).ok(),
        Ok(None) => None,
        Err(err) => {
            tracing::warn!(
                error = %err,
                "the day's ServerChan count could not be read back; the hub starts it at zero"
            );
            None
        }
    };
    if let Some(saved) = read
        && notifier.restore_serverchan_budget(saved)
    {
        tracing::info!(
            day = saved.day,
            taken = saved.taken,
            refused = saved.refused,
            "the day's ServerChan count was read back"
        );
    }
}

/// Write the day's ServerChan count down after it changed. Best-effort like
/// the rest of this module: a write that fails is said once in the log, and
/// the pushes go on — the worst case is the one before this existed.
pub(super) async fn persist_serverchan_budget(hub: &AppState, budget: &DailyBudget) {
    let saved = budget.state_at(crate::state::now_ms());
    if let Err(err) = hub
        .store
        .put_internal_setting(SERVERCHAN_BUDGET_SETTING_KEY, &json!(saved))
        .await
    {
        tracing::warn!(
            error = %err,
            "the day's ServerChan count could not be written down; a restart would start it again"
        );
    }
}

pub(super) async fn send_serverchan(
    client: &reqwest::Client,
    config: &NotifyConfig,
    budget: &DailyBudget,
    message: &NotificationMessage,
) -> Option<SinkOutcome> {
    let sendkey = config.serverchan_sendkey.as_deref()?;
    let now = crate::state::now_ms();
    if !budget.try_take(now) {
        let cause = budget.blocked_by(now).unwrap_or("cap");
        if budget.first_time_saying(now, cause) {
            tracing::warn!(
                sink = "serverchan",
                cap = budget.cap,
                cause,
                "serverchan gets nothing more today; the rest of the day's pushes are left to the outage alert (the count resets at Beijing midnight)"
            );
        }
        return Some(SinkOutcome::Held);
    }
    let url = format!(
        "{}/{}.send",
        config.serverchan_api_base.trim_end_matches('/'),
        sendkey
    );
    // The legacy TS channel used form-urlencoded; ServerChan accepts both
    // JSON and form. We send JSON for consistency with the other sinks.
    let body = json!({
        "title": format!("[{}] {}", message.kind, message.title),
        "desp": &message.text,
    });
    let mut outcome = SinkOutcome::Failed;
    match client.post(&url).json(&body).send().await {
        Ok(resp) => {
            let status = resp.status();
            outcome = SinkOutcome::Refused;
            match serverchan_outcome(resp).await {
                Ok(()) => outcome = SinkOutcome::Taken,
                Err(ServerChanRefusal::Quota(reason)) => {
                    budget.refuse_rest_of_day(now);
                    tracing::warn!(
                        sink = "serverchan",
                        event_id = %message.event_id,
                        reason = %reason,
                        "serverchan refused the push: the day's quota is spent, nothing more is tried before Beijing midnight"
                    );
                }
                Err(ServerChanRefusal::Other(reason)) => {
                    if status.is_server_error() {
                        outcome = SinkOutcome::Failed;
                    }
                    tracing::warn!(
                        sink = "serverchan",
                        event_id = %message.event_id,
                        reason = %reason,
                        "serverchan refused the push"
                    );
                }
            }
        }
        Err(err) => {
            tracing::warn!(
                sink = "serverchan",
                event_id = %message.event_id,
                error = %err.without_url(),
                "notification request failed"
            );
        }
    }
    if outcome == SinkOutcome::Taken {
        tracing::info!(
            sink = "serverchan",
            event_id = %message.event_id,
            taken = budget.taken(now),
            cap = budget.cap,
            "serverchan took the push"
        );
    } else {
        // Nothing reached the user, so the push does not spend the day's budget.
        budget.give_back(now);
    }
    Some(outcome)
}

/// Telegram accepts a numeric chat id as a JSON number and handles such as
/// `@channel` as strings: numeric values are sent as numbers, everything else
/// as a string.
pub(super) fn telegram_chat_id_value(raw: &str) -> Value {
    let trimmed = raw.trim();
    match trimmed.parse::<i64>() {
        Ok(numeric) => Value::from(numeric),
        Err(_) => Value::from(trimmed.to_string()),
    }
}
