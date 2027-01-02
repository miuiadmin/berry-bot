use super::*;

impl BerryClient {
    /// Connect the client WebSocket (stream ticket or Bearer header), send
    /// `client.hello`, and spawn the background read loop that applies
    /// `hub.event` frames to the state machine and emits notifications.
    pub async fn connect_ws(&self) -> Result<(), ClientError> {
        self.stop_socket().await;
        {
            let mut state = self.inner.state.write().await;
            state.connection.status = ConnectionStatus::Connecting;
            state.connection.last_error = None;
        }
        let receiver = match self.inner.open_ws_socket().await {
            Ok(receiver) => receiver,
            Err(err) => {
                self.inner.set_disconnected(err.to_string()).await;
                return Err(err);
            }
        };
        {
            let mut state = self.inner.state.write().await;
            state.connection.status = ConnectionStatus::Connected;
            state.connection.last_connected_at = Some(now_ms());
            state.connection.reconnect_attempt = 0;
        }
        let inner = self.inner.clone();
        let handle = runtime::spawn(async move {
            let message = run_read_loop(inner.clone(), receiver).await;
            inner.set_disconnected(message).await;
        });
        {
            let mut task = self
                .inner
                .ws_task
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            *task = Some(handle);
        }
        self.inner.send_client_state().await;
        Ok(())
    }

    /// Like [`BerryClient::connect_ws`] but keeps the connection alive: a
    /// background supervisor reconnects with exponential backoff
    /// ([`crate::frame::reconnect_delay`], base overridable via
    /// [`BerryClientConfig::reconnect_base_delay_ms`]) after the socket drops
    /// or fails, re-sends `client.hello`, and automatically re-subscribes
    /// every session this client subscribed to (via `ws_subscribe` /
    /// `open_session`) using each session's local cursor. `Disconnected` /
    /// `Connected` notifications are emitted around each outage.
    ///
    /// The initial connection is attempted synchronously: an error here means
    /// no supervisor was started. Call [`BerryClient::disconnect_ws`] (or
    /// `connect_ws`) to stop reconnecting.
    ///
    /// Heartbeat: once connected (socket open + `client.hello` sent), the read
    /// loop sends `client.ping` every [`BerryClientConfig::ws_ping_interval_ms`]
    /// (default [`DEFAULT_WS_PING_INTERVAL_MS`], 15 s; `Some(0)` disables).
    /// Any inbound frame (`hub.pong`, `hub.event`, `hub.welcome`, ...) is
    /// treated as proof of life and clears the outstanding ping. If no frame
    /// arrives within `2 * interval` of a ping, the connection is considered
    /// dead: the read loop ends with an error and the supervisor drops the
    /// stale socket and reconnects (never reusing the dead connection).
    ///
    /// Notes: reconnect attempts never give up while enabled; subscriptions
    /// remembered across a reconnect are the sessions most recently subscribed
    /// through this client (unsubscribe removes them).
    pub async fn connect_ws_with_reconnect(&self) -> Result<(), ClientError> {
        self.stop_socket().await;
        {
            let mut state = self.inner.state.write().await;
            state.connection.status = ConnectionStatus::Connecting;
            state.connection.last_error = None;
            state.connection.reconnect_attempt = 0;
        }
        let receiver = match self.inner.open_ws_socket().await {
            Ok(receiver) => receiver,
            Err(err) => {
                self.inner.set_disconnected(err.to_string()).await;
                return Err(err);
            }
        };
        {
            let mut state = self.inner.state.write().await;
            state.connection.status = ConnectionStatus::Connected;
            state.connection.last_connected_at = Some(now_ms());
            state.connection.reconnect_attempt = 0;
        }
        self.inner.reconnect_enabled.store(true, Ordering::SeqCst);
        let inner = self.inner.clone();
        let handle = runtime::spawn(async move {
            run_reconnect_supervisor(inner, Some(receiver)).await;
        });
        {
            let mut task = self
                .inner
                .ws_task
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            *task = Some(handle);
        }
        self.inner.send_client_state().await;
        Ok(())
    }

    /// Like [`BerryClient::connect_ws_with_reconnect`] but tolerates a failed
    /// first attempt: the same supervisor keeps retrying with backoff and
    /// reports progress through `Disconnected` / `Connected` notifications
    /// (`Reconnecting` is the connection status in between). Use this when the
    /// process starts before the network is up (e.g. a browser page opening
    /// while the hub is unreachable).
    pub async fn connect_ws_persistent(&self) -> Result<(), ClientError> {
        self.stop_socket().await;
        {
            let mut state = self.inner.state.write().await;
            state.connection.status = ConnectionStatus::Connecting;
            state.connection.last_error = None;
            state.connection.reconnect_attempt = 0;
        }
        match self.inner.open_ws_socket().await {
            Ok(receiver) => {
                {
                    let mut state = self.inner.state.write().await;
                    state.connection.status = ConnectionStatus::Connected;
                    state.connection.last_connected_at = Some(now_ms());
                    state.connection.reconnect_attempt = 0;
                }
                self.inner.reconnect_enabled.store(true, Ordering::SeqCst);
                let inner = self.inner.clone();
                let handle = runtime::spawn(async move {
                    run_reconnect_supervisor(inner, Some(receiver)).await;
                });
                {
                    let mut task = self
                        .inner
                        .ws_task
                        .lock()
                        .unwrap_or_else(|poison| poison.into_inner());
                    *task = Some(handle);
                }
                self.inner.send_client_state().await;
                Ok(())
            }
            Err(err) => {
                // Same state a dropped connection leaves: retrying in the
                // background, the error reported once as `Disconnected` and
                // `Error` so a first failure is visible, not hidden as
                // "reconnecting".
                let message = err.to_string();
                self.inner.set_disconnected(message.clone()).await;
                self.inner.notify(ClientNotification::Error { message });
                self.inner.reconnect_enabled.store(true, Ordering::SeqCst);
                let inner = self.inner.clone();
                let handle = runtime::spawn(async move {
                    run_reconnect_supervisor(inner, None).await;
                });
                {
                    let mut task = self
                        .inner
                        .ws_task
                        .lock()
                        .unwrap_or_else(|poison| poison.into_inner());
                    *task = Some(handle);
                }
                Ok(())
            }
        }
    }

    /// Close the WebSocket, stop the read loop (and any reconnect supervisor),
    /// and keep it closed.
    pub async fn disconnect_ws(&self) {
        self.stop_socket().await;
        {
            let mut state = self.inner.state.write().await;
            state.connection.status = ConnectionStatus::Disconnected;
        }
        self.inner.notify(ClientNotification::Disconnected {
            message: "disconnected".to_string(),
        });
    }

    /// Stop all background activity: disconnect the WebSocket (ending the
    /// reconnect supervisor) and abort every background SSE task. Emits the
    /// same `Disconnected` notification as [`BerryClient::disconnect_ws`].
    pub async fn shutdown(&self) {
        self.disconnect_ws().await;
        let tasks: Vec<SseTask> = {
            let mut tasks = self
                .inner
                .sse_tasks
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            tasks.drain().map(|(_, task)| task).collect()
        };
        for task in tasks {
            task.cancel();
        }
    }

    /// Send a `client.subscribe` request (`{sessionId, after?}`) and remember
    /// the session so `connect_ws_with_reconnect` re-subscribes it after a
    /// reconnect.
    pub async fn ws_subscribe(
        &self,
        session_id: &str,
        after: Option<EventCursor>,
    ) -> Result<String, ClientError> {
        let params = crate::frame::to_json_value(&ClientSubscribeParams {
            session_id: session_id.to_string(),
            after,
        })
        .map_err(|err| ClientError::Protocol(format!("failed to encode subscribe: {err}")))?;
        let request_id = {
            let mut guard = self.inner.ws_sender.lock().await;
            let sender = guard.as_mut().ok_or(ClientError::NotConnected)?;
            sender
                .send_request(methods::CLIENT_SUBSCRIBE, params)
                .await?
        };
        self.inner.track_subscription(session_id);
        Ok(request_id)
    }

    /// Send a `client.unsubscribe` request (`{sessionId}`) and forget the
    /// remembered subscription.
    pub async fn ws_unsubscribe(&self, session_id: &str) -> Result<String, ClientError> {
        let request_id = {
            let mut guard = self.inner.ws_sender.lock().await;
            let sender = guard.as_mut().ok_or(ClientError::NotConnected)?;
            sender
                .send_request(
                    methods::CLIENT_UNSUBSCRIBE,
                    serde_json::json!({ "sessionId": session_id }),
                )
                .await?
        };
        self.inner.untrack_subscription(session_id);
        Ok(request_id)
    }

    /// Send a `client.ping` request.
    pub async fn ws_ping(&self) -> Result<String, ClientError> {
        let mut guard = self.inner.ws_sender.lock().await;
        let sender = guard.as_mut().ok_or(ClientError::NotConnected)?;
        sender
            .send_request(methods::CLIENT_PING, serde_json::json!({}))
            .await
    }

    /// Send an arbitrary notification frame over the WebSocket.
    pub async fn ws_send_notification(
        &self,
        method: &str,
        params: Value,
    ) -> Result<(), ClientError> {
        let mut guard = self.inner.ws_sender.lock().await;
        let sender = guard.as_mut().ok_or(ClientError::NotConnected)?;
        sender.send_notification(method, params).await
    }

    /// Open a session: sends `client.subscribe`. When `after` is `None` and a
    /// cursor for the session is already known locally, that cursor is used
    /// (resume from where we are); otherwise the hub replays from the start of
    /// the epoch (its `client.subscribe` handler performs the paginated
    /// replay itself). Returns the request id.
    pub async fn open_session(
        &self,
        session_id: &str,
        after: Option<EventCursor>,
    ) -> Result<String, ClientError> {
        let effective_after = match after {
            Some(cursor) => Some(cursor),
            None => {
                let state = self.inner.state.read().await;
                state.sessions.get(session_id).and_then(|s| s.cursor)
            }
        };
        self.ws_subscribe(session_id, effective_after).await
    }

    /// Optional REST catch-up: page through `GET /sessions/:id/events` from
    /// `after` and feed each event through the state machine. Use this when
    /// WS replay is unavailable or before subscribing. On
    /// `snapshot_required`, flags `needs_resync` and reports the reason.
    pub async fn replay_session(
        &self,
        session_id: &str,
        after: Option<EventCursor>,
        max_pages: usize,
    ) -> Result<ReplayReport, ClientError> {
        let mut cursor = after;
        let mut applied = 0usize;
        let mut pages = 0usize;
        let mut snapshot_required = None;
        while pages < max_pages {
            let page = self
                .inner
                .rest
                .list_events(session_id, cursor, Some(500))
                .await?;
            pages += 1;
            if page.kind == EventBatchKind::SnapshotRequired {
                let reason = page
                    .reason
                    .unwrap_or_else(|| "snapshot_required".to_string());
                let _ = self.inner.mark_snapshot_required(session_id, &reason).await;
                snapshot_required = Some(reason);
                break;
            }
            applied += page.events.len();
            for event in &page.events {
                let _ = self.inner.apply_event(event).await;
            }
            if let Some(next) = page.next_cursor {
                cursor = Some(next);
            }
            if !page.has_more {
                break;
            }
        }
        Ok(ReplayReport {
            applied,
            pages,
            cursor,
            snapshot_required,
        })
    }

    // -- SSE fallback channel -----------------------------------------------

    /// Open the SSE event stream for `session_id` and hand back the raw
    /// [`SseStream`] (caller drives frames manually). When `after` is `None`
    /// and a local cursor is known for the session, that cursor is used.
    #[cfg(not(target_arch = "wasm32"))]
    pub async fn open_session_sse(
        &self,
        session_id: &str,
        after: Option<EventCursor>,
    ) -> Result<SseStream, ClientError> {
        let effective_after = match after {
            Some(cursor) => Some(cursor),
            None => {
                let state = self.inner.state.read().await;
                state.sessions.get(session_id).and_then(|s| s.cursor)
            }
        };
        SseClient::connect(
            &self.inner.config.http_url,
            self.inner.config.client_token.as_deref(),
            session_id,
            effective_after,
        )
        .await
    }

    /// Open an SSE stream for `session_id` and consume it in a background task
    /// (the SSE fallback equivalent of `connect_ws` + `open_session`):
    /// `berry-event` frames are applied to the state machine and emit
    /// `StateChanges`; `snapshot-required` marks the session `needs_resync`.
    /// A previous SSE task for the same session is stopped. The task ends when
    /// the stream ends; stop it early with [`BerryClient::disconnect_sse`].
    ///
    /// Note: unlike the WS channel, SSE does not emit `Connected` /
    /// `Disconnected` notifications or touch `connection.status`, and does not
    /// reconnect automatically (re-open the stream on demand). Use
    /// [`BerryClient::connect_sse_with_reconnect`] for the reconnecting
    /// variant.
    #[cfg(not(target_arch = "wasm32"))]
    pub async fn connect_sse(
        &self,
        session_id: &str,
        after: Option<EventCursor>,
    ) -> Result<(), ClientError> {
        let mut stream = self.open_session_sse(session_id, after).await?;
        let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
        let inner = self.inner.clone();
        let handle = runtime::spawn(async move {
            loop {
                let frame = tokio::select! {
                    _ = wait_sse_stop(&mut stop_rx) => return,
                    frame = stream.next() => frame,
                };
                let Some(frame) = frame else { return };
                match frame {
                    SseFrame::Event(event) => {
                        let _ = inner.apply_event(&event).await;
                    }
                    SseFrame::SnapshotRequired { session_id, reason } => {
                        let _ = inner.mark_snapshot_required(&session_id, &reason).await;
                    }
                }
            }
        });
        self.replace_sse_task(session_id, handle, stop_tx);
        Ok(())
    }

    /// Like [`BerryClient::connect_sse`], but keeps the SSE fallback stream
    /// alive across drops: the background task consumes `berry-event` frames
    /// into the state machine, and when the stream ends (EOF or read error)
    /// it waits [`BerryClientConfig::reconnect_base_delay_ms`]-based
    /// exponential backoff and re-opens the stream **resuming after the last
    /// applied cursor** (the session's local cursor; when no event was ever
    /// applied yet, the original `after`, or the known local cursor when
    /// `after` was `None`). The resume cursor is sent as `?after=` and
    /// `Last-Event-ID` by [`SseClient::connect`].
    ///
    /// A `snapshot-required` frame flags `needsResync` and stops the task:
    /// reconnecting with the stale cursor would just loop, so the caller is
    /// expected to pull a snapshot (`sync_from_snapshot` / `apply_snapshot`)
    /// and call `connect_sse_with_reconnect` again if live streaming is still
    /// wanted.
    ///
    /// The initial connection is opened synchronously (errors return here, like
    /// `connect_sse`). A previous SSE task for the same session is stopped and
    /// replaced. Stop the task with [`BerryClient::disconnect_sse`] or
    /// [`BerryClient::shutdown`]; both are cooperative (`select!` on a stop
    /// signal) with task abort as a backstop. Like `connect_sse`, SSE does not
    /// touch `connection.status` or emit `Connected` / `Disconnected`
    /// notifications.
    #[cfg(not(target_arch = "wasm32"))]
    pub async fn connect_sse_with_reconnect(
        &self,
        session_id: &str,
        after: Option<EventCursor>,
    ) -> Result<(), ClientError> {
        self.disconnect_sse(session_id).await;
        let effective_after = match after {
            Some(cursor) => Some(cursor),
            None => {
                let state = self.inner.state.read().await;
                state.sessions.get(session_id).and_then(|s| s.cursor)
            }
        };
        let stream = SseClient::connect(
            &self.inner.config.http_url,
            self.inner.config.client_token.as_deref(),
            session_id,
            effective_after,
        )
        .await?;
        let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        let inner = self.inner.clone();
        let sid = session_id.to_string();
        let handle = runtime::spawn(async move {
            run_sse_reconnect(inner, sid, stream, effective_after, stop_rx).await;
        });
        self.replace_sse_task(session_id, handle, stop_tx);
        Ok(())
    }

    /// Stop the background SSE task for `session_id`, if any.
    pub async fn disconnect_sse(&self, session_id: &str) {
        let task = self
            .inner
            .sse_tasks
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .remove(session_id);
        if let Some(task) = task {
            task.cancel();
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn replace_sse_task(
        &self,
        session_id: &str,
        handle: TaskHandle,
        stop: tokio::sync::watch::Sender<bool>,
    ) {
        let previous = self
            .inner
            .sse_tasks
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .insert(session_id.to_string(), SseTask { handle, stop });
        if let Some(previous) = previous {
            previous.cancel();
        }
    }

    // -- persistence --------------------------------------------------------

    /// Load persisted state from the configured storage backend, if any.
    /// Returns `true` when state existed. Connection status is reset to
    /// `disconnected` (no socket is open yet).
    pub async fn load_persisted_state(&self) -> Result<bool, ClientError> {
        let Some(storage) = self.inner.storage() else {
            return Ok(false);
        };
        let Some(mut loaded) = storage.load_state()? else {
            return Ok(false);
        };
        loaded.connection.status = ConnectionStatus::Disconnected;
        loaded.rebuild_derived_status();
        let mut state = self.inner.state.write().await;
        *state = loaded;
        Ok(true)
    }

    /// Persist the whole client state to the configured storage backend.
    pub async fn save_persisted_state(&self) -> Result<(), ClientError> {
        let Some(storage) = self.inner.storage() else {
            return Ok(());
        };
        let state = self.inner.state.read().await.clone();
        storage.save_state(&state)
    }

    // -- internals ----------------------------------------------------------

    pub(super) fn next_client_message_id(&self) -> String {
        let counter = self.inner.local_counter.fetch_add(1, Ordering::SeqCst);
        format!("cm_{}_{}", now_ms(), counter)
    }

    /// One REST prompt attempt; on success records the optimistic user
    /// message in the local timeline (upserted by `clientMessageId`),
    /// persists it and notifies changes.
    ///
    /// Works for both `dispatched` and `queued` acks: when the hub queues the
    /// prompt it also emits `prompt.queued` carrying the same
    /// `clientMessageId` + text, which runs through `ensure_user_message`
    /// (`localId`/`id` upsert), so the optimistic row is not duplicated
    /// regardless of whether the event lands before or after this response.
    pub(super) async fn send_prompt_once(
        &self,
        session_id: &str,
        prompt: &str,
        client_message_id: &str,
        command_id: Option<&str>,
        attachments: Option<&[AttachmentRef]>,
    ) -> Result<PromptAck, ClientError> {
        let ack = self
            .inner
            .rest
            .prompt(
                session_id,
                prompt,
                Some(client_message_id),
                command_id,
                attachments,
            )
            .await?;
        if ack.is_queued() {
            tracing::debug!(
                session_id,
                client_message_id,
                "prompt queued behind active turn; prompt.queued will upsert the same row"
            );
        }
        let changes = {
            let mut state = self.inner.state.write().await;
            append_local_user_message(&mut state, session_id, client_message_id, prompt)
        };
        if self.inner.has_storage() {
            let session = {
                self.inner
                    .state
                    .read()
                    .await
                    .sessions
                    .get(session_id)
                    .cloned()
            };
            if let Some(session) = session {
                self.inner.persist_session(&session);
            }
        }
        self.inner.notify_changes(changes);
        Ok(ack)
    }

    pub(super) async fn stop_socket(&self) {
        self.inner.reconnect_enabled.store(false, Ordering::SeqCst);
        self.inner.reconnect_stop.notify_waiters();
        let handle = {
            let mut task = self
                .inner
                .ws_task
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            task.take()
        };
        if let Some(handle) = handle {
            handle.abort();
        }
        let sender = {
            let mut guard = self.inner.ws_sender.lock().await;
            guard.take()
        };
        if let Some(mut sender) = sender {
            let _ = sender.close().await;
        }
    }
}
