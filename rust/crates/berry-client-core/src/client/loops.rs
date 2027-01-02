use super::*;

// ---------------------------------------------------------------------------
// Read loop + WS application-level heartbeat
// ---------------------------------------------------------------------------

/// Application-level heartbeat state for one WS connection.
#[derive(Debug)]
pub(super) struct WsPingState {
    interval: Duration,
    /// Time allowed between sending `client.ping` and receiving any frame
    /// (`2 * interval`).
    timeout: Duration,
    next_ping_at: runtime::Instant,
    ping_sent_at: Option<runtime::Instant>,
}

pub(super) enum PingTick {
    SendPing,
    TimedOut,
    Idle,
}

impl WsPingState {
    pub(super) fn new(interval: Duration) -> Self {
        let now = runtime::Instant::now();
        Self {
            interval,
            timeout: interval.saturating_mul(2),
            next_ping_at: now + interval,
            ping_sent_at: None,
        }
    }

    pub(super) fn next_deadline(&self) -> runtime::Instant {
        match self.ping_sent_at {
            Some(sent) => sent + self.timeout,
            None => self.next_ping_at,
        }
    }

    pub(super) fn on_deadline(&mut self) -> PingTick {
        let now = runtime::Instant::now();
        if let Some(sent) = self.ping_sent_at {
            if now >= sent + self.timeout {
                PingTick::TimedOut
            } else {
                PingTick::Idle
            }
        } else if now >= self.next_ping_at {
            self.ping_sent_at = Some(now);
            self.next_ping_at = now + self.interval;
            PingTick::SendPing
        } else {
            PingTick::Idle
        }
    }

    pub(super) fn on_frame(&mut self) {
        // Any inbound frame (`hub.pong`, `hub.event`, `hub.welcome`, ...)
        // proves the link is alive and clears the outstanding ping.
        self.ping_sent_at = None;
    }
}

/// The first resync reason a live event's changes ask for, if any. A stream
/// whose deltas did not line up (`stream_desync` / `stream_offset_mismatch`)
/// is caught up by the stream tail itself, not by a full snapshot reload.
pub(super) fn resync_reason_from_changes(
    changes: &[StateChange],
    session_id: &str,
) -> Option<String> {
    for change in changes {
        match change {
            StateChange::StreamDesync { .. } => continue,
            StateChange::NeedsResync {
                session_id: changed,
                reason,
            } if changed == session_id => {
                if reason.starts_with("stream_offset_mismatch") {
                    continue;
                }
                return Some(if reason.is_empty() {
                    "needs_resync".to_string()
                } else {
                    reason.clone()
                });
            }
            _ => {}
        }
    }
    None
}

pub(super) async fn run_read_loop(inner: Arc<BerryClientInner>, receiver: WsReceiver) -> String {
    run_read_loop_with_ping(inner, receiver, None).await
}

pub(super) async fn run_read_loop_with_ping(
    inner: Arc<BerryClientInner>,
    mut receiver: WsReceiver,
    mut ping: Option<WsPingState>,
) -> String {
    // A socket that opens but never says `hub.welcome` is not a live hub:
    // bound the handshake so the page learns instead of waiting forever.
    let mut welcomed = false;
    let welcome_deadline = runtime::Instant::now() + crate::frame::WS_WELCOME_TIMEOUT;
    loop {
        let frame_result = if let Some(state) = ping.as_ref() {
            let deadline = if welcomed {
                state.next_deadline()
            } else {
                state.next_deadline().min(welcome_deadline)
            };
            tokio::select! {
                biased;
                frame = receiver.recv_frame() => Some(frame),
                _ = runtime::sleep_until(deadline) => None,
            }
        } else if !welcomed {
            match runtime::timeout(
                welcome_deadline.saturating_duration_since(runtime::Instant::now()),
                receiver.recv_frame(),
            )
            .await
            {
                Ok(frame) => Some(frame),
                Err(()) => return "websocket welcome timed out".to_string(),
            }
        } else {
            Some(receiver.recv_frame().await)
        };
        let Some(frame_result) = frame_result else {
            if !welcomed && runtime::Instant::now() >= welcome_deadline {
                return "websocket welcome timed out".to_string();
            }
            let state = ping
                .as_mut()
                .expect("deadline tick only occurs while heartbeat is enabled");
            match state.on_deadline() {
                PingTick::SendPing => {
                    if let Err(err) = inner.send_ws_ping().await {
                        return format!("heartbeat ping failed: {err}");
                    }
                }
                PingTick::TimedOut => {
                    return format!(
                        "websocket heartbeat timed out: no frame within {}ms after client.ping",
                        state.timeout.as_millis()
                    );
                }
                PingTick::Idle => {}
            }
            continue;
        };
        match frame_result {
            Ok(Some(frame)) => {
                if let Some(state) = ping.as_mut() {
                    state.on_frame();
                }
                #[cfg(not(target_arch = "wasm32"))]
                inner.notify(ClientNotification::HubFrame {
                    frame: frame.clone(),
                });
                match frame {
                    HubFrame::Welcome(welcome) => {
                        welcomed = true;
                        inner.set_welcome(&welcome).await
                    }
                    HubFrame::Event(notification) => {
                        let session_id = notification.event.session_id.clone();
                        let changes = inner.apply_live_event(notification.event).await;
                        if let Some(reason) = resync_reason_from_changes(&changes, &session_id)
                            && inner.is_subscribed(&session_id)
                        {
                            inner.resync_subscribed(&session_id, &reason).await;
                        }
                    }
                    HubFrame::SnapshotRequired(required) => {
                        let _ = inner
                            .mark_snapshot_required(&required.session_id, &required.reason)
                            .await;
                        if inner.is_subscribed(&required.session_id) {
                            inner
                                .resync_subscribed(&required.session_id, &required.reason)
                                .await;
                        }
                    }
                    HubFrame::EventGap {
                        session_id: Some(session_id),
                        ..
                    } => {
                        let _ = inner.mark_snapshot_required(&session_id, "event_gap").await;
                        if inner.is_subscribed(&session_id) {
                            inner.resync_subscribed(&session_id, "event_gap").await;
                        }
                    }
                    HubFrame::ScopeSubscribed { namespace } => {
                        inner.notify(ClientNotification::ScopeSubscribed { namespace });
                    }
                    HubFrame::SessionsChanged(notice) => {
                        inner.notify(ClientNotification::SessionsChanged {
                            sessions: notice.sessions,
                        });
                    }
                    HubFrame::BotsChanged(notice) => {
                        inner.notify(ClientNotification::BotsChanged {
                            changes: notice.changes,
                        });
                    }
                    HubFrame::MachinesChanged(machines) => {
                        inner.notify(ClientNotification::MachinesChanged { machines });
                    }
                    HubFrame::Error(err) => {
                        inner.notify(ClientNotification::Error {
                            message: format!("{}: {}", err.code, err.message),
                        });
                    }
                    _ => {}
                }
            }
            Ok(None) => return "websocket closed".to_string(),
            Err(err) => return err.to_string(),
        }
    }
}

// ---------------------------------------------------------------------------
// SSE reconnect loop
// ---------------------------------------------------------------------------

/// Resolve when the SSE task's stop flag flips to `true` (returns immediately
/// when it already is `true`).
#[cfg(not(target_arch = "wasm32"))]
pub(super) async fn wait_sse_stop(stop: &mut tokio::sync::watch::Receiver<bool>) {
    let _ = stop.wait_for(|stopped| *stopped).await;
}

/// Background task behind [`BerryClient::connect_sse_with_reconnect`].
///
/// Consumes `stream` (the already-opened initial connection) until it ends,
/// reconnects with exponential backoff resuming after the last applied cursor,
/// and stops on `snapshot-required` or the stop signal.
#[cfg(not(target_arch = "wasm32"))]
pub(super) async fn run_sse_reconnect(
    inner: Arc<BerryClientInner>,
    session_id: String,
    mut stream: SseStream,
    initial_after: Option<EventCursor>,
    mut stop_rx: tokio::sync::watch::Receiver<bool>,
) {
    let mut resume_after = initial_after;
    let mut attempt: u32 = 0;
    loop {
        let mut snapshot_required = false;
        loop {
            let frame = tokio::select! {
                biased;
                _ = wait_sse_stop(&mut stop_rx) => return,
                frame = stream.next() => frame,
            };
            let Some(frame) = frame else { break };
            match frame {
                SseFrame::Event(event) => {
                    let _ = inner.apply_event(&event).await;
                    if let Some(cursor) = inner.session_cursor(&session_id).await {
                        resume_after = Some(cursor);
                    }
                    attempt = 0;
                }
                SseFrame::SnapshotRequired {
                    session_id: required_session_id,
                    reason,
                } => {
                    let _ = inner
                        .mark_snapshot_required(&required_session_id, &reason)
                        .await;
                    snapshot_required = true;
                    break;
                }
            }
        }
        if snapshot_required {
            // Reconnecting with the stale cursor would just trigger another
            // `snapshot-required`; wait for the caller to resync and re-open.
            tracing::debug!(
                session_id = %session_id,
                "SSE snapshot-required stops the reconnect loop until resynced"
            );
            return;
        }
        if *stop_rx.borrow() {
            return;
        }
        // Stream ended (EOF or read error): reconnect with backoff, resuming
        // after the last applied cursor (or the original `after`).
        loop {
            let delay = inner.reconnect_delay(attempt);
            tokio::select! {
                biased;
                _ = wait_sse_stop(&mut stop_rx) => return,
                _ = runtime::sleep(delay) => {}
            }
            if *stop_rx.borrow() {
                return;
            }
            match SseClient::connect(
                &inner.config.http_url,
                inner.config.client_token.as_deref(),
                &session_id,
                resume_after,
            )
            .await
            {
                Ok(next) => {
                    attempt = 0;
                    stream = next;
                    break;
                }
                Err(err) => {
                    tracing::warn!(
                        error = %err,
                        session_id = %session_id,
                        attempt,
                        "SSE reconnect attempt failed"
                    );
                    attempt = attempt.saturating_add(1);
                }
            }
        }
    }
}

/// Background supervisor used by [`BerryClient::connect_ws_with_reconnect`]:
/// runs the WS read loop (with application-level heartbeat), and whenever it
/// ends while reconnecting is enabled, backs off exponentially, reconnects
/// (re-sending `client.hello`) and re-subscribes all remembered sessions with
/// their local cursors.
pub(super) async fn run_reconnect_supervisor(
    inner: Arc<BerryClientInner>,
    mut receiver: Option<WsReceiver>,
) {
    let mut attempt: u32 = 0;
    let ping_interval = inner.config.ws_ping_interval();
    loop {
        if let Some(connected) = receiver.take() {
            let message = {
                let read = run_read_loop_with_ping(
                    inner.clone(),
                    connected,
                    ping_interval.map(WsPingState::new),
                );
                tokio::pin!(read);
                tokio::select! {
                    _ = inner.reconnect_stop.notified() => return,
                    message = &mut read => message,
                }
            };
            inner.set_disconnected(message).await;
            if !inner.reconnect_enabled.load(Ordering::SeqCst) {
                return;
            }
        }
        loop {
            let delay = inner.reconnect_delay(attempt);
            {
                let mut state = inner.state_write();
                state.connection.status = ConnectionStatus::Reconnecting;
                state.connection.reconnect_attempt = attempt.saturating_add(1);
            }
            tokio::select! {
                _ = inner.reconnect_stop.notified() => return,
                _ = runtime::sleep(delay) => {}
            }
            if !inner.reconnect_enabled.load(Ordering::SeqCst) {
                return;
            }
            match inner.open_ws_socket().await {
                Ok(next_receiver) => {
                    attempt = 0;
                    {
                        let mut state = inner.state_write();
                        state.connection.status = ConnectionStatus::Connected;
                        state.connection.last_connected_at = Some(now_ms());
                        state.connection.reconnect_attempt = 0;
                        state.connection.last_error = None;
                    }
                    inner.resubscribe_all().await;
                    receiver = Some(next_receiver);
                    break;
                }
                Err(err) => {
                    tracing::warn!(error = %err, attempt, "ws reconnect attempt failed");
                    {
                        let mut state = inner.state_write();
                        state.connection.last_error = Some(err.to_string());
                    }
                    attempt = attempt.saturating_add(1);
                }
            }
        }
    }
}

impl BerryClientInner {
    /// Open a fresh WS connection and send `client.hello` (storing the
    /// sender in `ws_sender`). Connection status bookkeeping is left to the
    /// caller.
    pub(super) async fn open_ws_socket(&self) -> Result<WsReceiver, ClientError> {
        // Berry 2.1 `2.1-W0-03`: mint a fresh 30s single-use stream ticket on
        // EVERY connect & reconnect so long-lived bearer tokens stay out of WS
        // URLs and reconnects never hit 401 replay loops. Falls back to
        // a Bearer header cleanly when the ticket route is unavailable.
        let url = if self
            .config
            .client_token
            .as_deref()
            .is_some_and(|t| !t.is_empty())
        {
            match self.rest.mint_stream_ticket("/ws/v1/client", None).await {
                Ok(ticket) => crate::frame::ws_url_with_ticket(&self.config.ws_url, &ticket),
                Err(_) => self.config.ws_url.clone(),
            }
        } else {
            self.config.ws_url.clone()
        };
        let (mut sender, receiver) =
            connect_split_with_token(&url, self.config.client_token.as_deref()).await?;
        let hello = HubHello {
            protocol_version: PROTOCOL_VERSION,
            api_version: API_VERSION,
            client_kind: "client".to_string(),
            client_version: self.config.client_version.clone(),
            capabilities: None,
            token: self.config.client_token.clone(),
        };
        let params = crate::frame::to_json_value(&hello)
            .map_err(|err| ClientError::Protocol(format!("failed to encode hello: {err}")))?;
        sender.send_request(methods::CLIENT_HELLO, params).await?;
        {
            let mut guard = self.ws_sender.lock().await;
            *guard = Some(sender);
        }
        Ok(receiver)
    }

    /// Re-send `client.subscribe` for every remembered session, resuming from
    /// each session's local cursor, then the scope subscription and
    /// visibility (connection-scoped notifications).
    pub(super) async fn resubscribe_all(&self) {
        let sessions: Vec<String> = {
            let guard = self
                .ws_subscriptions
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            guard.iter().cloned().collect()
        };
        if !sessions.is_empty() {
            // Any session that failed an earlier snapshot resync (`needs_resync`)
            // MUST recover via snapshot+resubscribe immediately on WS reconnect
            // instead of blindly subscribing from a stale cursor.
            let (needs_resync_ids, requests): (Vec<String>, Vec<(String, Option<EventCursor>)>) = {
                let state = self.state_read();
                let mut resync_ids = Vec::new();
                let mut normal_reqs = Vec::new();
                for session_id in sessions {
                    let entry = state.sessions.get(&session_id);
                    if entry.is_some_and(|s| s.needs_resync) {
                        resync_ids.push(session_id);
                    } else {
                        normal_reqs.push((session_id, entry.and_then(|s| s.cursor)));
                    }
                }
                (resync_ids, normal_reqs)
            };
            for session_id in needs_resync_ids {
                self.resync_subscribed(&session_id, "reconnect").await;
            }
            let mut guard = self.ws_sender.lock().await;
            if let Some(sender) = guard.as_mut() {
                for (session_id, after) in requests {
                    let params = match crate::frame::to_json_value(&ClientSubscribeParams {
                        session_id: session_id.clone(),
                        after,
                    }) {
                        Ok(params) => params,
                        Err(err) => {
                            tracing::warn!(
                                error = %err,
                                session_id = %session_id,
                                "failed to encode resubscribe"
                            );
                            continue;
                        }
                    };
                    if let Err(err) = sender.send_request(methods::CLIENT_SUBSCRIBE, params).await {
                        tracing::warn!(
                            error = %err,
                            session_id = %session_id,
                            "failed to resubscribe after reconnect"
                        );
                        break;
                    }
                }
            }
        }
        self.send_client_state().await;
    }

    /// Send an application-level `client.ping` request over the current WS
    /// connection (used by the heartbeat read loop).
    pub(super) async fn send_ws_ping(&self) -> Result<(), ClientError> {
        let mut guard = self.ws_sender.lock().await;
        let sender = guard.as_mut().ok_or(ClientError::NotConnected)?;
        sender
            .send_request(methods::CLIENT_PING, serde_json::json!({}))
            .await?;
        Ok(())
    }

    /// Cursor of the last applied event for `session_id`, if known.
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub(super) async fn session_cursor(&self, session_id: &str) -> Option<EventCursor> {
        let state = self.state_read();
        state
            .sessions
            .get(session_id)
            .and_then(|session| session.cursor)
    }

    pub(super) fn reconnect_delay(&self, attempt: u32) -> Duration {
        match self.config.reconnect_base_delay_ms {
            Some(base) => {
                let factor = 1u64 << attempt.min(16);
                Duration::from_millis(
                    base.saturating_mul(factor)
                        .min(crate::frame::RECONNECT_MAX_DELAY_MS),
                )
            }
            None => crate::frame::reconnect_delay(attempt),
        }
    }

    pub(super) fn track_subscription(&self, session_id: &str) {
        self.ws_subscriptions
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .insert(session_id.to_string());
    }

    pub(super) fn untrack_subscription(&self, session_id: &str) {
        self.ws_subscriptions
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .remove(session_id);
    }

    pub(super) fn outbox_entry(&self, client_message_id: &str) -> Option<OutboxEntry> {
        self.outbox
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .iter()
            .find(|entry| entry.client_message_id == client_message_id)
            .cloned()
    }

    pub(super) fn enqueue_outbox(&self, entry: OutboxEntry) {
        {
            let mut outbox = self
                .outbox
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            if let Some(existing) = outbox
                .iter_mut()
                .find(|item| item.client_message_id == entry.client_message_id)
            {
                existing.session_id = entry.session_id;
                existing.prompt = entry.prompt;
                existing.last_error = entry.last_error;
                existing.attachments = entry.attachments;
                existing.attempts = existing.attempts.saturating_add(1);
            } else {
                outbox.push(entry);
            }
        }
        self.persist_outbox();
    }

    pub(super) fn remove_outbox(&self, client_message_id: &str) {
        {
            let mut outbox = self
                .outbox
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            outbox.retain(|entry| entry.client_message_id != client_message_id);
        }
        self.persist_outbox();
    }

    pub(super) fn clear_outbox(&self) -> usize {
        let mut outbox = self
            .outbox
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        let removed = outbox.len();
        outbox.clear();
        removed
    }

    pub(super) fn record_outbox_failure(&self, client_message_id: &str, error: &str) {
        {
            let mut outbox = self
                .outbox
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            if let Some(entry) = outbox
                .iter_mut()
                .find(|entry| entry.client_message_id == client_message_id)
            {
                entry.attempts = entry.attempts.saturating_add(1);
                entry.last_error = Some(error.to_string());
            }
        }
        self.persist_outbox();
    }

    /// Write the current outbox snapshot to the configured storage backend,
    /// if any. Best-effort: backends log their own failures and the in-memory
    /// outbox is never rolled back because of a storage error.
    pub(super) fn persist_outbox(&self) {
        let Some(storage) = self.storage() else {
            return;
        };
        let entries = self
            .outbox
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone();
        storage.save_outbox(&entries);
    }

    pub(super) fn storage(&self) -> Option<Arc<dyn ClientStorage>> {
        self.storage
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone()
    }

    pub(super) fn has_storage(&self) -> bool {
        self.storage
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_some()
    }

    pub(super) fn persist_session(&self, session: &SessionState) {
        if let Some(storage) = self.storage()
            && let Err(err) = storage.save_session(session)
        {
            tracing::warn!(
                error = %err,
                session_id = %session.session_id,
                "failed to persist session state"
            );
        }
    }

    pub(super) fn notify(&self, notification: ClientNotification) {
        // Broadcast first (cheap clone), then hand the owned value to the
        // listener callback outside any lock so callbacks may re-enter.
        #[cfg(not(target_arch = "wasm32"))]
        let _ = self.broadcast.send(notification.clone());
        let listener = self
            .listener
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone();
        if let Some(listener) = listener {
            listener(notification);
        }
    }

    pub(super) fn notify_changes(&self, changes: Vec<StateChange>) {
        if !changes.is_empty() {
            self.notify(ClientNotification::StateChanges { changes });
        }
    }

    /// Synchronous version of [`BerryClientInner::apply_event`]: same state
    /// machine + persistence + notification, without awaiting a runtime lock.
    pub(super) fn apply_event_sync(&self, event: &BerryEvent) -> Vec<StateChange> {
        let should_persist = self.has_storage();
        let (changes, session) = {
            let mut state = self.state_write();
            let changes = apply_event(&mut state, event);
            let session = if should_persist {
                state.sessions.get(&event.session_id).cloned()
            } else {
                None
            };
            (changes, session)
        };
        if let Some(session) = session {
            self.persist_session(&session);
        }
        self.notify_changes(changes.clone());
        changes
    }

    /// Apply one event on a non-live path (direct API / REST replay):
    /// notifies the resulting `StateChanges`.
    pub(super) async fn apply_event(&self, event: &BerryEvent) -> Vec<StateChange> {
        self.apply_event_sync(event)
    }

    /// Apply one live `hub.event`: state machine + persistence, then notify
    /// `ClientNotification::Event` (event + its changes) — live events do not
    /// also emit `StateChanges`, so subscribers see each change once.
    ///
    /// Wave 5 (`k2k3-1`): avoid deep-cloning the entire `SessionState` when no
    /// storage backend is configured or on high-frequency ephemeral streaming
    /// deltas (`MessageDelta` / `ThinkingDelta` / `UsageThinking`); settled,
    /// tool, and terminal events still persist durably.
    pub(super) async fn apply_live_event(&self, event: BerryEvent) -> Vec<StateChange> {
        let is_ephemeral_delta = matches!(
            event.payload,
            berry_protocol::BerryEventPayload::MessageDelta { .. }
                | berry_protocol::BerryEventPayload::ThinkingDelta { .. }
                | berry_protocol::BerryEventPayload::UsageThinking { .. }
        );
        let should_persist = self.has_storage() && !is_ephemeral_delta;
        let (changes, session) = {
            let mut state = self.state_write();
            let changes = apply_event(&mut state, &event);
            let session = if should_persist {
                state.sessions.get(&event.session_id).cloned()
            } else {
                None
            };
            (changes, session)
        };
        if let Some(session) = session {
            self.persist_session(&session);
        }
        // Hand the parsed event straight to the notification instead of
        // deep-cloning the whole payload on every live frame.
        self.notify(ClientNotification::Event {
            session_id: event.session_id.clone(),
            event: Box::new(event),
            changes: changes.clone(),
        });
        changes
    }

    pub(super) fn is_subscribed(&self, session_id: &str) -> bool {
        self.ws_subscriptions
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .contains(session_id)
    }

    /// Fetch the hub snapshot for `session_id` with `limit` and apply it to
    /// the state machine under one state lock; persists and notifies changes.
    pub(super) async fn fetch_and_apply_snapshot(
        &self,
        session_id: &str,
        limit: Option<u32>,
    ) -> Result<SnapshotSyncOutcome, ClientError> {
        let snapshot = self.rest.fetch_snapshot(session_id, limit).await?;
        let (changes, applied) = {
            let mut state = self.state_write();
            apply_remote_snapshot(&mut state, session_id, &snapshot)
                .map_err(|err| ClientError::Protocol(err.to_string()))?
        };
        if self.has_storage() {
            let session = self.state_read().sessions.get(session_id).cloned();
            if let Some(session) = session {
                self.persist_session(&session);
            }
        }
        self.notify_changes(changes.clone());
        Ok(SnapshotSyncOutcome {
            session: snapshot.session,
            cursor: snapshot.cursor,
            recent_events: snapshot.recent_events,
            state: snapshot.state,
            changes,
            applied,
        })
    }

    /// Automatic resync of a subscribed session: apply a fresh snapshot, then
    /// re-subscribe from the new cursor. Retries with bounded exponential
    /// backoff (1s -> 15s) while the session stays subscribed so transient Hub
    /// 503/overload windows self-heal automatically without requiring reload.
    pub(super) async fn resync_subscribed(&self, session_id: &str, reason: &str) {
        let limit = self.config.snapshot_event_limit();
        let mut delay_ms: u64 = 1_000;
        const MAX_ATTEMPTS: u32 = 6;
        for attempt in 1..=MAX_ATTEMPTS {
            // Abort backoff if caller unsubscribed this session in the meantime.
            let still_subscribed = {
                let guard = self
                    .ws_subscriptions
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner());
                guard.contains(session_id)
            };
            if !still_subscribed {
                return;
            }
            match self.fetch_and_apply_snapshot(session_id, Some(limit)).await {
                Ok(_) => {
                    self.resubscribe_session(session_id).await;
                    return;
                }
                Err(err) => {
                    tracing::warn!(
                        error = %err,
                        session_id,
                        reason,
                        attempt,
                        max_attempts = MAX_ATTEMPTS,
                        next_retry_ms = delay_ms,
                        "automatic snapshot resync failed"
                    );
                    {
                        let mut state = self.state_write();
                        state.connection.last_error = Some(err.to_string());
                        if let Some(sess) = state.sessions.get_mut(session_id) {
                            sess.needs_resync = true;
                        }
                    }
                    if attempt == MAX_ATTEMPTS {
                        return;
                    }
                    runtime::sleep(std::time::Duration::from_millis(delay_ms)).await;
                    delay_ms = (delay_ms.saturating_mul(2)).min(15_000);
                }
            }
        }
    }

    /// Re-send `client.subscribe` for one session from its current local cursor.
    pub(super) async fn resubscribe_session(&self, session_id: &str) {
        let after = {
            let state = self.state_read();
            state.sessions.get(session_id).and_then(|s| s.cursor)
        };
        let params = match crate::frame::to_json_value(&ClientSubscribeParams {
            session_id: session_id.to_string(),
            after,
        }) {
            Ok(params) => params,
            Err(err) => {
                tracing::warn!(error = %err, session_id, "failed to encode resubscribe");
                return;
            }
        };
        let mut guard = self.ws_sender.lock().await;
        if let Some(sender) = guard.as_mut()
            && let Err(err) = sender.send_request(methods::CLIENT_SUBSCRIBE, params).await
        {
            tracing::warn!(error = %err, session_id, "failed to resubscribe after resync");
        }
    }

    /// Send a notification frame when a socket is open (no-op otherwise).
    pub(super) async fn send_notification_if_connected(
        &self,
        method: &str,
        params: Value,
    ) -> Result<(), ClientError> {
        let mut guard = self.ws_sender.lock().await;
        if let Some(sender) = guard.as_mut() {
            sender.send_notification(method, params).await?;
        }
        Ok(())
    }

    /// Re-send the connection-scoped notifications (`client.subscribe` scope
    /// namespace + `client.visibility`) after a connect / reconnect.
    pub(super) async fn send_client_state(&self) {
        let scope = self
            .namespace_subscription
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone();
        let visible = *self
            .page_visible
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        let mut guard = self.ws_sender.lock().await;
        let Some(sender) = guard.as_mut() else {
            return;
        };
        if let Some(namespace) = scope
            && let Ok(params) = crate::frame::to_json_value(&ClientSubscribeScopeParams {
                scope: "namespace".to_string(),
                namespace,
            })
        {
            let _ = sender
                .send_notification(methods::CLIENT_SUBSCRIBE, params)
                .await;
        }
        if let Some(visible) = visible
            && let Ok(params) = crate::frame::to_json_value(&ClientVisibilityParams { visible })
        {
            let _ = sender
                .send_notification(methods::CLIENT_VISIBILITY, params)
                .await;
        }
    }

    pub(super) fn mark_snapshot_required_sync(
        &self,
        session_id: &str,
        reason: &str,
    ) -> Vec<StateChange> {
        let (changes, session) = {
            let mut state = self.state_write();
            let changes = handle_snapshot_required(&mut state, session_id, reason);
            let session = state.sessions.get(session_id).cloned();
            (changes, session)
        };
        if let Some(session) = session {
            self.persist_session(&session);
        }
        self.notify_changes(changes.clone());
        changes
    }

    pub(super) async fn mark_snapshot_required(
        &self,
        session_id: &str,
        reason: &str,
    ) -> Vec<StateChange> {
        self.mark_snapshot_required_sync(session_id, reason)
    }

    pub(super) async fn set_welcome(&self, welcome: &HubWelcome) {
        {
            let mut state = self.state_write();
            state.connection.status = ConnectionStatus::Connected;
            state.connection.hub_version = Some(welcome.hub_version.clone());
            state.connection.protocol_version = Some(welcome.protocol_version);
            state.connection.api_version = Some(welcome.api_version);
            state.connection.last_error = None;
            state.connection.last_connected_at = Some(now_ms());
        }
        self.notify(ClientNotification::Connected {
            hub_version: welcome.hub_version.clone(),
            protocol_version: welcome.protocol_version,
            api_version: welcome.api_version,
        });
    }

    pub(super) async fn set_disconnected(&self, message: String) {
        {
            let mut state = self.state_write();
            state.connection.status = ConnectionStatus::Disconnected;
            state.connection.last_error = Some(message.clone());
        }
        {
            let mut guard = self.ws_sender.lock().await;
            *guard = None;
        }
        self.notify(ClientNotification::Disconnected { message });
    }
}
