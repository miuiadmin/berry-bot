//! Extracted from relay.rs (Berry 2.2 W3-05): answer body pieces and streaming helpers.

use super::*;

// ---------------------------------------------------------------------------
// The answer, as it comes back
// ---------------------------------------------------------------------------

/// One step of an answer.
pub(super) enum Piece {
    Data(Bytes),
    /// The gateway's answer is over, whole.
    Ended,
    /// It broke before that.
    Broke {
        reason: String,
        code: &'static str,
    },
}

/// The gateway's bytes as they come from the gateway: nothing after its
/// last piece, whether it ended or broke.
pub(super) fn direct_pieces(
    upstream: reqwest::Response,
    idle: Duration,
) -> Pin<Box<dyn Stream<Item = Piece> + Send>> {
    Box::pin(futures_util::stream::unfold(
        Some(upstream),
        move |state| async move {
            let mut upstream = state?;
            match tokio::time::timeout(idle, upstream.chunk()).await {
                Ok(Ok(Some(bytes))) => Some((Piece::Data(bytes), Some(upstream))),
                Ok(Ok(None)) => Some((Piece::Ended, None)),
                Ok(Err(err)) => Some((
                    Piece::Broke {
                        reason: format!("the gateway's stream broke: {err}"),
                        code: "gateway-stream-failed",
                    },
                    None,
                )),
                Err(_) => Some((
                    Piece::Broke {
                        reason: "the gateway's stream went silent".to_string(),
                        code: "gateway-stream-idle-timeout",
                    },
                    None,
                )),
            }
        },
    ))
}

/// The gateway's bytes as a machine carries them back: the pieces the hub
/// holds, then — when none is left — how the call ended, if it has. The call
/// lives as long as the reading does: when the reading stops before the
/// answer is over, the machine is told to drop the call. A wait for the
/// machine's next piece is timed as the gateway's own silence: the machine
/// is asked to hold off only while the caller still has pieces to read.
pub(super) fn machine_pieces(
    answer: Arc<AnswerBuffer>,
    guard: MachineCall,
    idle: Duration,
) -> Pin<Box<dyn Stream<Item = Piece> + Send>> {
    Box::pin(futures_util::stream::unfold(
        Some((answer, guard)),
        move |state| async move {
            let (answer, guard) = state?;
            loop {
                if let Some(bytes) = answer.pop() {
                    return Some((Piece::Data(bytes), Some((answer, guard))));
                }
                // Nothing is held: the call may have ended meanwhile.
                let how = guard
                    .closed
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .take();
                if let Some(how) = how {
                    // The machine is done sending — or was told to be.
                    let piece = match how {
                        CallClosed::Ended => Piece::Ended,
                        CallClosed::Broke(reason, code) => Piece::Broke { reason, code },
                    };
                    return Some((piece, None));
                }
                tokio::select! {
                    _ = answer.changed.notified() => {}
                    _ = tokio::time::sleep(idle) => {
                        return Some((
                            Piece::Broke {
                                reason: "the gateway's stream went silent".to_string(),
                                code: "gateway-stream-idle-timeout",
                            },
                            None,
                        ));
                    }
                }
            }
        },
    ))
}

/// Scrub error response bodies (small JSON/text bodies) for upstream
/// infrastructure details before they reach the caller. Only called for
/// 4xx/5xx responses; streaming bodies are untouched.
pub(super) fn scrub_error_content_type(headers: &HeaderMap) -> bool {
    let content_type = headers
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    !content_type.contains("event-stream")
        && (content_type.is_empty()
            || content_type.contains("json")
            || content_type.contains("text/plain"))
}

pub(super) const MAX_ERROR_BODY_SCRUB_BYTES: usize = 64 * 1024;

/// Buffer at most [`MAX_ERROR_BODY_SCRUB_BYTES`] of an error response, scrub
/// it with [`sanitize_upstream_error_text`], and pass the rest through. Any
/// parse over the bound simply stops scrubbing and passes the bytes as they
/// came — a body is never truncated or failed because of this.
pub(super) fn scrub_error_pieces(
    pieces: Pin<Box<dyn Stream<Item = Piece> + Send>>,
) -> Pin<Box<dyn Stream<Item = Piece> + Send>> {
    type State = (Pin<Box<dyn Stream<Item = Piece> + Send>>, Vec<u8>, bool);
    Box::pin(futures_util::stream::unfold(
        Some((pieces, Vec::new(), false)) as Option<State>,
        |state| async move {
            let (mut pieces, mut buffered, passthrough) = state?;
            loop {
                match pieces.next().await {
                    Some(Piece::Data(bytes)) => {
                        if passthrough {
                            return Some((Piece::Data(bytes), Some((pieces, buffered, true))));
                        }
                        if buffered.len() + bytes.len() > MAX_ERROR_BODY_SCRUB_BYTES {
                            let mut out = Vec::with_capacity(buffered.len() + bytes.len());
                            out.extend_from_slice(&buffered);
                            out.extend_from_slice(&bytes);
                            buffered.clear();
                            return Some((
                                Piece::Data(Bytes::from(out)),
                                Some((pieces, buffered, true)),
                            ));
                        }
                        buffered.extend_from_slice(&bytes);
                    }
                    Some(terminal @ (Piece::Ended | Piece::Broke { .. })) => {
                        if passthrough || buffered.is_empty() {
                            return Some((terminal, None));
                        }
                        let text = String::from_utf8_lossy(&buffered);
                        let scrubbed = sanitize_upstream_error_text(&text).into_bytes();
                        let tail = Box::pin(futures_util::stream::iter([terminal]))
                            as Pin<Box<dyn Stream<Item = Piece> + Send>>;
                        return Some((
                            Piece::Data(Bytes::from(scrubbed)),
                            Some((tail, Vec::new(), true)),
                        ));
                    }
                    None => return None,
                }
            }
        },
    ))
}

/// The caller's body: the pieces as they come, each timed as the relay's
/// limits say, and the call written down when it is over — however it ends.
/// Ends a relayed answer when the hub is stopping: with `drain` = 0 at once,
/// otherwise once the drain window passes. The stream yields a
/// `hub-shutdown` break so the call's record finishes with a reason and the
/// caller hears why; the swap then does not wait for a model call forever.
pub(super) fn until_hub_stops(
    pieces: Pin<Box<dyn Stream<Item = Piece> + Send>>,
    shutdown: tokio::sync::watch::Receiver<bool>,
    drain: Duration,
) -> Pin<Box<dyn Stream<Item = Piece> + Send>> {
    fn stopped() -> Piece {
        Piece::Broke {
            reason: "the hub is restarting".to_string(),
            code: "hub-shutdown",
        }
    }
    Box::pin(futures_util::stream::unfold(
        Some((pieces, shutdown, None::<tokio::time::Instant>)),
        move |state| async move {
            let (mut pieces, mut shutdown, mut deadline) = state?;
            loop {
                if deadline.is_none() && *shutdown.borrow() {
                    if drain.is_zero() {
                        return Some((stopped(), None));
                    }
                    deadline = Some(tokio::time::Instant::now() + drain);
                }
                let step = if let Some(at) = deadline {
                    tokio::select! {
                        biased;
                        _ = tokio::time::sleep_until(at) => return Some((stopped(), None)),
                        piece = pieces.next() => Some(piece),
                    }
                } else {
                    tokio::select! {
                        biased;
                        _ = shutdown.changed() => None,
                        piece = pieces.next() => Some(piece),
                    }
                };
                match step {
                    None => continue,
                    Some(None) => return None,
                    Some(Some(piece)) => {
                        let terminal = matches!(piece, Piece::Ended | Piece::Broke { .. });
                        let next = if terminal {
                            None
                        } else {
                            Some((pieces, shutdown, deadline))
                        };
                        return Some((piece, next));
                    }
                }
            }
        },
    ))
}

pub(super) fn answer_body(
    mut pieces: Pin<Box<dyn Stream<Item = Piece> + Send>>,
    record: CallRecord,
    tap: UsageTap,
) -> Body {
    let mut tap = Some(tap);
    let stream =
        futures_util::stream::poll_fn(move |cx| -> Poll<Option<Result<Bytes, std::io::Error>>> {
            if record.started.elapsed() > MAX_CALL {
                if let Some(tap) = tap.take() {
                    record.set_usage(tap.finish());
                }
                record.finish(
                    "error",
                    Some("the call ran past the hub's time limit".to_string()),
                    Some("hub-time-limit".to_string()),
                );
                return Poll::Ready(Some(Err(std::io::Error::other(
                    "the call ran past the hub's time limit",
                ))));
            }
            match pieces.as_mut().poll_next(cx) {
                Poll::Ready(Some(Piece::Data(bytes))) => {
                    if let Some(tap) = tap.as_mut() {
                        tap.feed(&bytes);
                    }
                    record
                        .bytes_out
                        .fetch_add(bytes.len() as i64, Ordering::Relaxed);
                    // The first byte is the one that says how long the gateway
                    // made the model wait; the rest is the stream's own length.
                    let _ = record.first_byte.compare_exchange(
                        -1,
                        record.started.elapsed().as_millis() as i64,
                        Ordering::Relaxed,
                        Ordering::Relaxed,
                    );
                    Poll::Ready(Some(Ok(bytes)))
                }
                Poll::Ready(Some(Piece::Ended)) => {
                    if let Some(tap) = tap.take() {
                        record.set_usage(tap.finish());
                    }
                    let status = record.row.status.unwrap_or(0);
                    if status == 404 && record.optional_interface {
                        record.finish(
                            "ok",
                            Some("the gateway has no count_tokens interface (404)".to_string()),
                            Some("optional-miss".to_string()),
                        );
                    } else if (400..600).contains(&status) {
                        record.finish(
                            "error",
                            Some(format!("the gateway answered {status}")),
                            Some(format!("gateway-{status}")),
                        );
                    } else {
                        record.finish("ok", None, Some("ok".to_string()));
                    }
                    Poll::Ready(None)
                }
                Poll::Ready(Some(Piece::Broke { reason, code })) => {
                    if let Some(tap) = tap.take() {
                        record.set_usage(tap.finish());
                    }
                    record.finish("error", Some(reason.clone()), Some(code.to_string()));
                    Poll::Ready(Some(Err(std::io::Error::other(reason))))
                }
                Poll::Ready(None) => {
                    if let Some(tap) = tap.take() {
                        record.set_usage(tap.finish());
                    }
                    Poll::Ready(None)
                }
                Poll::Pending => Poll::Pending,
            }
        });
    Body::from_stream(stream)
}

pub(super) fn protocol_of<'a>(agent: &str, entry: &'a SourceEntry) -> &'a str {
    match agent {
        "dsh" => entry.source.dsh_protocol(),
        "codex" => entry.source.codex_protocol(),
        _ => berry_protocol::DSH_DEFAULT_PROTOCOL,
    }
}
