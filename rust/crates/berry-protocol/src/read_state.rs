//! Shared read-state semantics: the authoritative merge, the page's
//! optimistic view, the read-acknowledgement transition and the outbox's
//! conflict/rebase rules.
//!
//! The hub, the web shell (through wasm) and every future client settle these
//! questions here; `rust/schema/read-state-golden.json` pins the cases the
//! Rust and TypeScript sides both run.
//!
//! - A read cursor is a **content revision** (`transcriptSeq`): the number
//!   unread is computed against (`max(0, contentRevision - readRevision)`).
//! - `version` is opaque: one monotonic counter per state change, ordered by
//!   comparison only. No arithmetic such as `expectedVersion + 1` is valid.
//! - `read` is a monotonic acknowledgement and never conflicts; `manualUnread`
//!   is cleared only when the caller names the version it observed.
//! - Only `unread` is a compare-and-set; a conflict answers with the
//!   authoritative state the client reconciles against.

use serde::{Deserialize, Serialize};

/// One caller's read state for a session, as the hub states it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ReadState {
    #[serde(default)]
    pub read_revision: i64,
    #[serde(default)]
    pub manual_unread: bool,
    #[serde(default)]
    pub version: i64,
}

/// The kind of a queued read-state intent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum ReadIntentKind {
    Read,
    Unread,
}

/// One queued `PUT /read-state` intent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadIntent {
    #[serde(rename = "type")]
    pub kind: ReadIntentKind,
    /// The content revision to acknowledge (0 / unused for `unread`).
    #[serde(default)]
    pub read_revision: i64,
    /// The version the intent was based on.
    #[serde(default)]
    pub expected_version: i64,
}

impl ReadIntent {
    pub fn read(read_revision: i64, expected_version: i64) -> Self {
        Self {
            kind: ReadIntentKind::Read,
            read_revision,
            expected_version,
        }
    }

    pub fn unread(expected_version: i64) -> Self {
        Self {
            kind: ReadIntentKind::Unread,
            read_revision: 0,
            expected_version,
        }
    }

    fn is_read(&self) -> bool {
        self.kind == ReadIntentKind::Read
    }
}

/// Merge an authoritative state into what the client already holds. Versions
/// are opaque; the highest wins. Equal versions keep the higher revision and
/// the current manual flag.
pub fn merge_read_state(current: Option<ReadState>, incoming: ReadState) -> ReadState {
    let Some(current) = current else {
        return incoming;
    };
    if incoming.version > current.version {
        incoming
    } else if incoming.version < current.version {
        current
    } else {
        ReadState {
            read_revision: current.read_revision.max(incoming.read_revision),
            ..current
        }
    }
}

/// The state a page shows: the authoritative state with a queued intent
/// applied optimistically. A queued manual flag counts only when it was based
/// on the version it saw; a queued read raises the displayed revision at once.
pub fn effective_read_state(server: ReadState, pending: Option<&ReadIntent>) -> ReadState {
    let Some(pending) = pending else {
        return server;
    };
    ReadState {
        read_revision: if pending.is_read() {
            server.read_revision.max(pending.read_revision)
        } else {
            server.read_revision
        },
        manual_unread: if pending.expected_version == server.version {
            !pending.is_read()
        } else {
            server.manual_unread
        },
        version: server.version,
    }
}

/// Whether a queued intent must adopt an acknowledged version as its base.
///
/// Called when the in-flight request was acknowledged with `response` while a
/// newer local intent is still queued: both were based on the same version,
/// and the acknowledgement's manual flag is what the in-flight write itself
/// asked for (a read gets `false`, an unread gets `true`) — so the response
/// is our own write and the queued intent can follow it. The version is
/// opaque — it may step by more than one — and is adopted as-is.
pub fn rebase_queued_intent(
    queued: ReadIntent,
    in_flight: &ReadIntent,
    response: ReadState,
) -> ReadIntent {
    let acknowledged = response.manual_unread == (in_flight.kind == ReadIntentKind::Unread);
    if queued.expected_version == in_flight.expected_version
        && response.version > in_flight.expected_version
        && acknowledged
    {
        ReadIntent {
            expected_version: response.version,
            ..queued
        }
    } else {
        queued
    }
}

/// What a client does after the hub rejected an intent with a conflict (409)
/// whose body carried the authoritative state `authoritative`.
///
/// - A newer manual choice (authoritative `manual_unread`) always refuses the
///   intent: drop it.
/// - A monotonic read still owed past the authoritative watermark is asked
///   again from the authoritative version, a bounded number of times.
/// - An explicit clear (`restore`, the `onUnreadConflict` read) is restored
///   when the hub shows no manual flag and it would advance past what the hub
///   holds.
///
/// `Some((intent, attempts))` retries with that intent; the optional attempts
/// count is the caller's bounded-retry counter (absent for a restored fallback,
/// which starts a fresh chain).
pub fn read_intent_after_conflict(
    rejected: &ReadIntent,
    authoritative: ReadState,
    restore: Option<&ReadIntent>,
    attempts: u32,
) -> Option<(ReadIntent, Option<u32>)> {
    if authoritative.manual_unread {
        return None;
    }
    if rejected.is_read() && rejected.read_revision > authoritative.read_revision && attempts < 2 {
        return Some((
            ReadIntent::read(rejected.read_revision, authoritative.version),
            Some(attempts + 1),
        ));
    }
    if let Some(fallback) = restore
        && fallback.is_read()
        && fallback.read_revision > authoritative.read_revision
    {
        return Some((fallback.clone(), None));
    }
    None
}

/// The hub's `read` acknowledgement transition. Advances the watermark by
/// maximum; clears `manual_unread` only when the caller named the version it
/// observed; steps the opaque version by one only when something changed.
/// Returns `(next_state, changed)`.
pub fn ack_read_state(
    current: ReadState,
    read_revision: i64,
    expected_version: Option<i64>,
) -> (ReadState, bool) {
    let next_read = current.read_revision.max(read_revision);
    let clears_manual = current.manual_unread && expected_version == Some(current.version);
    let next_manual = current.manual_unread && !clears_manual;
    let changed = next_read != current.read_revision || next_manual != current.manual_unread;
    let version = if changed {
        current.version.saturating_add(1)
    } else {
        current.version
    };
    (
        ReadState {
            read_revision: next_read,
            manual_unread: next_manual,
            version,
        },
        changed,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const GOLDEN: &str = include_str!("../../../schema/read-state-golden.json");

    fn state(value: &Value) -> ReadState {
        serde_json::from_value(value.clone()).expect("read state")
    }

    fn intent(value: &Value) -> ReadIntent {
        serde_json::from_value(value.clone()).expect("read intent")
    }

    #[test]
    fn golden_read_state_cases_match() {
        let golden: Value = serde_json::from_str(GOLDEN).expect("golden json");
        for case in golden["cases"].as_array().expect("cases") {
            let name = case["name"].as_str().unwrap_or("");
            match case["kind"].as_str().unwrap_or("") {
                "merge" => {
                    let current = (!case["current"].is_null()).then(|| state(&case["current"]));
                    let got = merge_read_state(current, state(&case["incoming"]));
                    assert_eq!(got, state(&case["expected"]), "{name}");
                }
                "effective" => {
                    let pending = (!case["pending"].is_null()).then(|| intent(&case["pending"]));
                    let got = effective_read_state(state(&case["server"]), pending.as_ref());
                    assert_eq!(got, state(&case["expected"]), "{name}");
                }
                "rebase" => {
                    let got = rebase_queued_intent(
                        intent(&case["queued"]),
                        &intent(&case["inFlight"]),
                        state(&case["response"]),
                    );
                    assert_eq!(got, intent(&case["expected"]), "{name}");
                }
                "conflict" => {
                    let restore = (!case["restore"].is_null()).then(|| intent(&case["restore"]));
                    let got = read_intent_after_conflict(
                        &intent(&case["rejected"]),
                        state(&case["authoritative"]),
                        restore.as_ref(),
                        case["attempts"].as_u64().unwrap_or(0) as u32,
                    );
                    let expected = &case["expected"];
                    match expected["action"].as_str().unwrap_or("") {
                        "retry" => {
                            let (got_intent, got_attempts) = got.expect(name);
                            assert_eq!(got_intent, intent(&expected["intent"]), "{name}");
                            let want_attempts = expected["attempts"].as_u64().map(|v| v as u32);
                            assert_eq!(got_attempts, want_attempts, "{name}: attempts");
                        }
                        _ => assert!(got.is_none(), "{name}: expected a drop"),
                    }
                }
                "ack" => {
                    let expected_version = case["expectedVersion"].as_i64();
                    let (got, changed) = ack_read_state(
                        state(&case["current"]),
                        case["readRevision"].as_i64().unwrap_or(0),
                        expected_version,
                    );
                    assert_eq!(got, state(&case["expected"]["state"]), "{name}");
                    assert_eq!(
                        changed,
                        case["expected"]["changed"].as_bool().unwrap_or(false),
                        "{name}: changed"
                    );
                }
                other => panic!("unknown golden kind {other}"),
            }
        }
    }
}
