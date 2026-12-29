//! What a turn holds back for a moment before it leaves for the hub.
//!
//! An agent streams text and thinking in small pieces — a few characters at a
//! time, dozens of a second — and every piece became an event, with the
//! thinking usage of the piece an event more. Each event is a row in the
//! hub's log, a frame on the wire and a step in every page that shows it, and
//! each usage event has the hub write the session's state. Nearly all the
//! events a busy machine sent were these (2026-12-29: 97%).
//!
//! A turn keeps the pieces of one stream for at most its hold —
//! [`STREAM_HOLD`] unless the runner is told otherwise — and lets them leave
//! as one event: the pieces' text joined, at the offset of the
//! first. That is what a reader has once it has applied the pieces one by
//! one, since it applies a piece only where the one before it ended — so a
//! piece is joined only when it continues the held text exactly. A piece that
//! does not, any other event, the end of the window and the end of the turn
//! let the held events go first, each in the order it was held.

use std::time::Duration;

use berry_protocol::{BerryEventPayload, StreamRef};
use tokio::time::Instant;

use crate::adapter::AdapterEvent;

/// How long a turn holds the pieces of one stream before they leave as one,
/// when nothing else is configured (`BERRY_RUNNER_STREAM_HOLD_MS`, `0` =
/// off). A page sees a stream move at most this much later than before.
pub const STREAM_HOLD: Duration = Duration::from_millis(100);

/// How long a turn coalesces `usage.thinking` token estimates before flushing
/// (Track 0 T0-4: avoids emitting `usage.thinking` 1:1 with every 100ms
/// `thinking.delta`, cutting event volume by ~1/3 while still flushing
/// immediately on any non-stream boundary or turn end).
pub const USAGE_THINKING_HOLD: Duration = Duration::from_millis(1_000);

/// The most text one held event is made of. A single piece is never cut; a
/// piece that would take the held text past this goes as the start of the
/// next event.
const HELD_TEXT_MAX_CHARS: usize = 16 * 1024;

/// What a turn is holding back, oldest first.
#[derive(Debug, Default)]
pub(crate) struct StreamHold {
    window: Duration,
    usage_window: Duration,
    held: Vec<Held>,
}

#[derive(Debug)]
enum Held {
    /// Text of one stream: the pieces said `text`, which starts at the
    /// offset and revision of the first (kept in `first`).
    Text {
        first: AdapterEvent,
        text: String,
        since: Instant,
    },
    /// Thinking usage of a turn: the latest count, and the sum of what the
    /// pieces added — `None` once a piece did not say.
    Usage {
        first: AdapterEvent,
        tokens: i64,
        added: Option<i64>,
        since: Instant,
    },
}

/// One event as the hold reads it.
enum Piece {
    /// Text of one stream, at the offset it starts at.
    Text {
        kind: TextKind,
        stream: StreamRef,
        offset: u64,
        text: String,
        revision: Option<u64>,
    },
    /// Thinking usage of a turn.
    Usage {
        tokens: i64,
        added: Option<i64>,
        model: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TextKind {
    Message,
    Thinking,
}

impl TextKind {
    fn of(payload: &BerryEventPayload) -> Option<Self> {
        match payload {
            BerryEventPayload::MessageDelta { .. } => Some(Self::Message),
            BerryEventPayload::ThinkingDelta { .. } => Some(Self::Thinking),
            _ => None,
        }
    }
}

impl Held {
    fn new(piece: Piece, event: AdapterEvent, now: Instant) -> Self {
        match piece {
            Piece::Text { text, .. } => Held::Text {
                first: event,
                text,
                since: now,
            },
            Piece::Usage { tokens, added, .. } => Held::Usage {
                first: event,
                tokens,
                added,
                since: now,
            },
        }
    }

    fn since(&self) -> Instant {
        match self {
            Held::Text { since, .. } | Held::Usage { since, .. } => *since,
        }
    }

    /// Whether `event` came from the same place as the held event's first
    /// piece: the same agent and channel.
    fn same_attribution(first: &AdapterEvent, event: &AdapterEvent) -> bool {
        first.agent_id == event.agent_id
            && first.parent_agent_id == event.parent_agent_id
            && first.channel == event.channel
    }

    /// Add `piece` of `event` to what is held, when it is more of this same
    /// event: says so; otherwise leaves the held event alone.
    fn take(&mut self, piece: &Piece, event: &AdapterEvent) -> bool {
        match (self, piece) {
            (
                Held::Text {
                    first,
                    text,
                    since: _,
                },
                Piece::Text {
                    kind,
                    stream,
                    offset,
                    text: more,
                    revision,
                },
            ) => {
                let (held_stream, held_revision, held_offset) = match &first.payload {
                    BerryEventPayload::MessageDelta {
                        stream,
                        revision,
                        offset,
                        ..
                    } => (stream, revision, offset),
                    BerryEventPayload::ThinkingDelta {
                        stream,
                        revision,
                        offset,
                        ..
                    } => (stream, revision, offset),
                    _ => return false,
                };
                if TextKind::of(&first.payload) != Some(*kind)
                    || held_stream != stream
                    || *held_revision != *revision
                    || !Self::same_attribution(first, event)
                {
                    return false;
                }
                // A stream's offset counts characters, as every reader of it
                // does: the piece continues the text only where the text ends.
                let held_chars = text.chars().count();
                let more_chars = more.chars().count();
                if *offset != *held_offset + held_chars as u64
                    || held_chars + more_chars > HELD_TEXT_MAX_CHARS
                {
                    return false;
                }
                text.push_str(more);
                true
            }
            (
                Held::Usage {
                    first,
                    tokens,
                    added,
                    since: _,
                },
                Piece::Usage {
                    tokens: piece_tokens,
                    added: piece_added,
                    model,
                },
            ) => {
                let BerryEventPayload::UsageThinking {
                    model: held_model, ..
                } = &first.payload
                else {
                    return false;
                };
                if *held_model != *model || !Self::same_attribution(first, event) {
                    return false;
                }
                *tokens = *piece_tokens;
                *added = match (*added, *piece_added) {
                    (Some(sum), Some(more)) => Some(sum + more),
                    _ => None,
                };
                true
            }
            _ => false,
        }
    }
}

impl StreamHold {
    #[cfg(test)]
    pub(crate) fn new(window: Duration) -> Self {
        Self {
            window,
            usage_window: window,
            held: Vec::new(),
        }
    }

    pub(crate) fn with_usage_window(window: Duration, usage_window: Duration) -> Self {
        Self {
            window,
            usage_window,
            held: Vec::new(),
        }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.held.is_empty()
    }

    fn deadline_of(&self, held: &Held) -> Instant {
        match held {
            Held::Text { .. } => held.since() + self.window,
            Held::Usage { .. } => held.since() + self.usage_window,
        }
    }

    /// The earliest moment any held event has waited its window. `None` while
    /// nothing is held.
    pub(crate) fn due(&self) -> Option<Instant> {
        self.held.iter().map(|held| self.deadline_of(held)).min()
    }

    /// Let go of only the held events whose own window has elapsed by `now`,
    /// preserving order among the released items while leaving longer-window
    /// items (such as `usage.thinking`) coalescing.
    pub(crate) fn release_due(&mut self, now: Instant) -> Vec<AdapterEvent> {
        let mut out = Vec::new();
        let mut remaining = Vec::with_capacity(self.held.len());
        for item in std::mem::take(&mut self.held) {
            if self.deadline_of(&item) <= now {
                out.push(item.into_event());
            } else {
                remaining.push(item);
            }
        }
        self.held = remaining;
        out
    }

    /// Let go of everything held, each in the order it was held.
    pub(crate) fn release(&mut self) -> Vec<AdapterEvent> {
        std::mem::take(&mut self.held)
            .into_iter()
            .map(Held::into_event)
            .collect()
    }

    /// Offer an event. Returns what goes out now, in order: what was held
    /// and is now let go of, then the event itself when it is not held.
    pub(crate) fn offer(&mut self, event: AdapterEvent, now: Instant) -> Vec<AdapterEvent> {
        if self.window.is_zero() {
            return vec![event];
        }
        let piece = match &event.payload {
            BerryEventPayload::MessageDelta {
                stream,
                offset,
                delta,
                revision,
            }
            | BerryEventPayload::ThinkingDelta {
                stream,
                offset,
                delta,
                revision,
            } => Piece::Text {
                kind: TextKind::of(&event.payload).expect("a delta is one of the two kinds"),
                stream: stream.clone(),
                offset: *offset,
                text: delta.clone(),
                revision: *revision,
            },
            BerryEventPayload::UsageThinking {
                tokens,
                delta,
                model,
            } => Piece::Usage {
                tokens: *tokens,
                added: *delta,
                model: model.clone(),
            },
            _ => {
                // Anything else is not more of what is held: it goes after
                // what is held, in the order things happened.
                let mut out = self.release();
                out.push(event);
                return out;
            }
        };
        // Text is more of one held text or it is not: when the stream it
        // speaks for is held and this piece does not continue it — or
        // another stream's text is held — everything held goes first, since
        // what follows is not where it was. Usage is added to the held usage
        // of the same model. Text and usage do not keep each other from
        // being held: a thinking stream sends both, turn and turn about.
        let (same_kind_held, continues) = match &piece {
            Piece::Text { .. } => self
                .held
                .iter_mut()
                .filter(|held| matches!(held, Held::Text { .. }))
                .fold((false, false), |(_seen, merged), held| {
                    (true, merged | held.take(&piece, &event))
                }),
            Piece::Usage { .. } => self
                .held
                .iter_mut()
                .filter(|held| matches!(held, Held::Usage { .. }))
                .fold((false, false), |(_seen, merged), held| {
                    (true, merged | held.take(&piece, &event))
                }),
        };
        if continues {
            return Vec::new();
        }
        let out = if same_kind_held {
            self.release()
        } else {
            Vec::new()
        };
        self.held.push(Held::new(piece, event, now));
        out
    }
}

impl Held {
    fn into_event(self) -> AdapterEvent {
        match self {
            Held::Text {
                first,
                text,
                since: _,
            } => {
                let payload = match first.payload {
                    BerryEventPayload::MessageDelta {
                        stream,
                        offset,
                        revision,
                        ..
                    } => BerryEventPayload::MessageDelta {
                        stream,
                        offset,
                        delta: text,
                        revision,
                    },
                    BerryEventPayload::ThinkingDelta {
                        stream,
                        offset,
                        revision,
                        ..
                    } => BerryEventPayload::ThinkingDelta {
                        stream,
                        offset,
                        delta: text,
                        revision,
                    },
                    other => other,
                };
                AdapterEvent { payload, ..first }
            }
            Held::Usage {
                first,
                tokens,
                added,
                since: _,
            } => match first.payload {
                BerryEventPayload::UsageThinking { model, .. } => AdapterEvent {
                    payload: BerryEventPayload::UsageThinking {
                        tokens,
                        delta: added,
                        model,
                    },
                    ..first
                },
                other => AdapterEvent {
                    payload: other,
                    ..first
                },
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const WINDOW: Duration = Duration::from_millis(100);

    fn at(sec: u64) -> Instant {
        Instant::now() + Duration::from_secs(sec)
    }

    fn thinking(stream: &str, offset: u64, delta: &str) -> AdapterEvent {
        AdapterEvent::new(BerryEventPayload::ThinkingDelta {
            stream: StreamRef {
                stream_id: stream.into(),
                kind: berry_protocol::StreamKind::Reasoning,
            },
            offset,
            delta: delta.into(),
            revision: Some(1),
        })
    }

    fn message(stream: &str, offset: u64, delta: &str) -> AdapterEvent {
        AdapterEvent::new(BerryEventPayload::MessageDelta {
            stream: StreamRef::text(stream),
            offset,
            delta: delta.into(),
            revision: Some(1),
        })
    }

    fn usage(tokens: i64, added: Option<i64>) -> AdapterEvent {
        AdapterEvent::new(BerryEventPayload::UsageThinking {
            tokens,
            delta: added,
            model: Some("m".into()),
        })
    }

    fn kinds(events: &[AdapterEvent]) -> Vec<&'static str> {
        events
            .iter()
            .map(|event| event.payload.type_name())
            .collect()
    }

    #[test]
    fn the_pieces_of_one_stream_leave_as_one() {
        let mut hold = StreamHold::new(WINDOW);
        let t0 = at(100);
        assert!(hold.offer(usage(1, Some(1)), t0).is_empty());
        assert!(hold.offer(thinking("t", 0, "We n"), t0).is_empty());
        assert!(hold.offer(usage(3, Some(2)), t0).is_empty());
        assert!(hold.offer(thinking("t", 4, "eed to"), t0).is_empty());
        assert!(hold.offer(thinking("t", 10, " look"), t0).is_empty());
        assert!(!hold.is_empty());

        let out = hold.release();
        assert_eq!(kinds(&out), ["usage.thinking", "thinking.delta"]);
        assert!(matches!(
            &out[0].payload,
            BerryEventPayload::UsageThinking { tokens: 3, delta: Some(3), model } if model.as_deref() == Some("m")
        ));
        assert!(matches!(
            &out[1].payload,
            BerryEventPayload::ThinkingDelta { offset: 0, delta, .. } if delta == "We need to look"
        ));
        assert!(hold.release().is_empty(), "let go of once");
    }

    #[test]
    fn offsets_count_characters_as_every_reader_of_a_stream_does() {
        let mut hold = StreamHold::new(WINDOW);
        let t0 = at(0);
        assert!(hold.offer(message("m", 0, "你好"), t0).is_empty());
        // The next piece starts after two characters, not after six bytes.
        assert!(hold.offer(message("m", 2, "，世界"), t0).is_empty());
        let out = hold.release();
        assert!(
            matches!(&out[0].payload, BerryEventPayload::MessageDelta { offset: 0, delta, .. } if delta == "你好，世界")
        );
    }

    #[test]
    fn a_piece_that_does_not_continue_the_held_text_is_another_event() {
        // A gap.
        let mut hold = StreamHold::new(WINDOW);
        let out = hold.offer(message("m", 0, "a"), at(0));
        assert!(out.is_empty());
        let out = hold.offer(message("m", 5, "b"), at(0));
        assert_eq!(kinds(&out), ["message.delta"]);
        assert!(
            matches!(&out[0].payload, BerryEventPayload::MessageDelta { delta, .. } if delta == "a")
        );
        assert!(
            matches!(&hold.release()[0].payload, BerryEventPayload::MessageDelta { offset: 5, delta, .. } if delta == "b")
        );

        // Another revision, another stream, another kind.
        let mut hold = StreamHold::new(WINDOW);
        let mut other_revision = message("m", 1, "b");
        other_revision.payload = BerryEventPayload::MessageDelta {
            stream: StreamRef::text("m"),
            offset: 1,
            delta: "b".into(),
            revision: Some(2),
        };
        hold.offer(message("m", 0, "a"), at(0));
        assert_eq!(
            hold.offer(other_revision, at(0)).len(),
            1,
            "another revision"
        );
        hold.offer(message("m", 0, "a"), at(0));
        assert_eq!(
            hold.offer(message("other", 1, "b"), at(0)).len(),
            1,
            "another stream"
        );
        hold.offer(message("m", 0, "a"), at(0));
        assert_eq!(
            hold.offer(thinking("m", 1, "b"), at(0)).len(),
            1,
            "another kind"
        );
    }

    #[test]
    fn a_piece_of_another_agent_is_not_more_of_what_is_held() {
        let mut hold = StreamHold::new(WINDOW);
        let mine = message("m", 0, "a");
        hold.offer(mine, at(0));
        let theirs = message("m", 1, "b").with_agent(Some("sub-1".into()), None);
        assert_eq!(hold.offer(theirs, at(0)).len(), 1);
        let out = hold.release();
        assert_eq!(out[0].agent_id.as_deref(), Some("sub-1"));
        assert_eq!(out[0].native_type.as_deref(), None);
    }

    #[test]
    fn the_held_event_keeps_what_the_first_piece_carried() {
        let mut hold = StreamHold::new(WINDOW);
        let t0 = at(0);
        hold.offer(
            thinking("t", 0, "a")
                .with_native_type("stream_event/thinking_delta")
                .with_model("glm")
                .with_timestamp(1_700_000_000_000),
            t0,
        );
        hold.offer(thinking("t", 1, "b").with_model("other"), t0);
        let out = hold.release();
        assert_eq!(
            out[0].native_type.as_deref(),
            Some("stream_event/thinking_delta")
        );
        assert_eq!(out[0].model.as_deref(), Some("glm"));
        assert_eq!(out[0].timestamp, Some(1_700_000_000_000));
    }

    #[test]
    fn the_latest_count_and_the_sum_of_what_the_pieces_added() {
        let mut hold = StreamHold::new(WINDOW);
        hold.offer(usage(5, Some(5)), at(0));
        hold.offer(usage(9, Some(4)), at(0));
        hold.offer(usage(12, Some(3)), at(0));
        assert!(matches!(
            hold.release()[0].payload,
            BerryEventPayload::UsageThinking {
                tokens: 12,
                delta: Some(12),
                ..
            }
        ));

        let mut hold = StreamHold::new(WINDOW);
        hold.offer(usage(5, Some(5)), at(0));
        hold.offer(usage(9, None), at(0));
        hold.offer(usage(12, Some(3)), at(0));
        assert!(matches!(
            hold.release()[0].payload,
            BerryEventPayload::UsageThinking {
                tokens: 12,
                delta: None,
                ..
            }
        ));

        // Another model is another count.
        let mut hold = StreamHold::new(WINDOW);
        hold.offer(usage(5, Some(5)), at(0));
        let other = AdapterEvent::new(BerryEventPayload::UsageThinking {
            tokens: 1,
            delta: Some(1),
            model: Some("other".into()),
        });
        assert_eq!(hold.offer(other, at(0)).len(), 1);
    }

    #[test]
    fn any_other_event_lets_the_held_go_first_in_their_order() {
        let mut hold = StreamHold::new(WINDOW);
        let t0 = at(0);
        hold.offer(usage(1, Some(1)), t0);
        hold.offer(thinking("t", 0, "a"), t0);
        let tool = AdapterEvent::new(BerryEventPayload::Notice {
            severity: None,
            title: None,
            description: None,
            message: Some("hi".into()),
            code: None,
            source: None,
            data: None,
            in_transcript: None,
        });
        let out = hold.offer(tool, t0);
        assert_eq!(kinds(&out), ["usage.thinking", "thinking.delta", "notice"]);
        assert!(hold.release().is_empty());
    }

    #[test]
    fn the_window_is_counted_from_the_first_piece_held() {
        let mut hold = StreamHold::new(WINDOW);
        assert!(hold.due().is_none());
        let first = at(500);
        hold.offer(thinking("t", 0, "a"), first);
        assert_eq!(hold.due(), Some(first + WINDOW));
        hold.offer(thinking("t", 1, "b"), first + Duration::from_millis(60));
        assert_eq!(
            hold.due(),
            Some(first + WINDOW),
            "a later piece does not move it"
        );
        hold.release();
        assert!(hold.due().is_none());
    }

    #[test]
    fn a_held_event_does_not_grow_past_the_cap() {
        let mut hold = StreamHold::new(WINDOW);
        let t0 = at(0);
        let piece = "x".repeat(HELD_TEXT_MAX_CHARS / 4);
        for n in 0..5u64 {
            let at_offset = n * (HELD_TEXT_MAX_CHARS as u64 / 4);
            let out = hold.offer(thinking("t", at_offset, &piece), t0);
            if n < 4 {
                assert!(out.is_empty());
            } else {
                assert_eq!(out.len(), 1, "the fifth piece starts a new event");
                assert!(
                    matches!(&out[0].payload, BerryEventPayload::ThinkingDelta { delta, .. } if delta.chars().count() == HELD_TEXT_MAX_CHARS)
                );
            }
        }
        assert!(
            matches!(&hold.release()[0].payload, BerryEventPayload::ThinkingDelta { offset, delta, .. } if *offset == HELD_TEXT_MAX_CHARS as u64 && delta == &piece)
        );
    }

    #[test]
    fn without_a_window_nothing_is_held() {
        let mut hold = StreamHold::new(Duration::ZERO);
        assert_eq!(hold.offer(thinking("t", 0, "a"), at(0)).len(), 1);
        assert_eq!(hold.offer(thinking("t", 1, "b"), at(0)).len(), 1);
        assert!(hold.is_empty());
        assert!(hold.due().is_none());
    }

    #[test]
    fn usage_thinking_is_throttled_independently_of_text_deltas() {
        let mut hold = StreamHold::with_usage_window(WINDOW, Duration::from_secs(1));
        let t0 = Instant::now();
        assert!(hold.offer(usage(10, Some(10)), t0).is_empty());
        assert!(hold.offer(thinking("t", 0, "hello "), t0).is_empty());
        // At 100ms only text is due; usage stays held and coalescing.
        let due_100 = hold.release_due(t0 + Duration::from_millis(100));
        assert_eq!(due_100.len(), 1);
        assert!(matches!(
            &due_100[0].payload,
            BerryEventPayload::ThinkingDelta { delta, .. } if delta == "hello "
        ));
        assert!(!hold.is_empty(), "usage remains coalescing until 1000ms");
        // Additional usage pieces merge into the held usage.
        assert!(
            hold.offer(usage(25, Some(15)), t0 + Duration::from_millis(200))
                .is_empty()
        );
        assert!(hold.release_due(t0 + Duration::from_millis(500)).is_empty());
        let due_1000 = hold.release_due(t0 + Duration::from_secs(1));
        assert_eq!(due_1000.len(), 1);
        assert!(matches!(
            &due_1000[0].payload,
            BerryEventPayload::UsageThinking {
                tokens: 25,
                delta: Some(25),
                ..
            }
        ));
        assert!(hold.is_empty());
    }
}
