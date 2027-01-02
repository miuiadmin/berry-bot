//! Pure session-list ordering semantics (K1-1): the one Rust source both
//! `berry-client-wasm`/TS and `berry-client-uniffi`/Kotlin·Swift align to.
//!
//! Mirrors `shared/src/sessionOrder.ts` and `web/src/lib/sessionListOrder.ts`;
//! `rust/schema/session-order-golden.json` pins the cases both sides run.

use serde::{Deserialize, Serialize};

/// The fields list ordering reads. Unknown fields (updatedAt, metadata, …)
/// are ignored; a list row is ordered only by the user's own intent.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionOrderFields {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub created_at: Option<i64>,
    #[serde(default)]
    pub last_user_message_at: Option<i64>,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub global_pinned: bool,
    #[serde(default)]
    pub active: bool,
    #[serde(default)]
    pub active_at: Option<i64>,
    #[serde(default)]
    pub updated_at: Option<i64>,
}

/// Sessions that stop together (a hub restart or upgrade) disconnect seconds
/// apart; within one minute they keep the chosen sort instead of keepalive
/// order.
pub const STOPPED_AT_BUCKET_MS: i64 = 60_000;

pub fn get_session_order_key(session: &SessionOrderFields) -> i64 {
    session
        .last_user_message_at
        .or(session.created_at)
        .unwrap_or(0)
}

/// Creation-time key for Fixed session order: ignores user-activity clocks.
pub fn get_created_at_order_key(session: &SessionOrderFields) -> i64 {
    session.created_at.unwrap_or(0)
}

fn compare_ids(a: &str, b: &str) -> i64 {
    match a.cmp(b) {
        std::cmp::Ordering::Less => -1,
        std::cmp::Ordering::Equal => 0,
        std::cmp::Ordering::Greater => 1,
    }
}

pub fn compare_sessions_by_order_key_desc(a: &SessionOrderFields, b: &SessionOrderFields) -> i64 {
    let key = get_session_order_key(b) - get_session_order_key(a);
    if key != 0 {
        return key;
    }
    let created = b.created_at.unwrap_or(0) - a.created_at.unwrap_or(0);
    if created != 0 {
        return created;
    }
    compare_ids(&a.id, &b.id)
}

pub fn compare_sessions_by_created_at_desc(a: &SessionOrderFields, b: &SessionOrderFields) -> i64 {
    let created = get_created_at_order_key(b) - get_created_at_order_key(a);
    if created != 0 {
        return created;
    }
    compare_ids(&a.id, &b.id)
}

pub fn compare_session_summaries(a: &SessionOrderFields, b: &SessionOrderFields) -> i64 {
    if a.global_pinned != b.global_pinned {
        return if a.global_pinned { -1 } else { 1 };
    }
    if a.pinned != b.pinned {
        return if a.pinned { -1 } else { 1 };
    }
    compare_sessions_by_order_key_desc(a, b)
}

/// The time a disconnected session's row shows and is ordered by: when it
/// stopped (`activeAt`) or its last update, whichever is later.
pub fn get_stopped_session_time(session: &SessionOrderFields) -> i64 {
    session
        .active_at
        .unwrap_or(0)
        .max(session.updated_at.unwrap_or(0))
}

pub fn stopped_at_bucket(session: &SessionOrderFields) -> i64 {
    get_stopped_session_time(session).div_euclid(STOPPED_AT_BUCKET_MS)
}

/// `last-message`: the user's latest prompt, falling back to creation;
/// `created`: newest sessions first.
pub fn get_session_sort_key(session: &SessionOrderFields, sort: &str) -> i64 {
    if sort == "created" {
        session.created_at.unwrap_or(0)
    } else {
        session
            .last_user_message_at
            .or(session.created_at)
            .unwrap_or(0)
    }
}

pub fn compare_session_rows(
    a: &SessionOrderFields,
    b: &SessionOrderFields,
    sort: &str,
    active_first: bool,
) -> i64 {
    if active_first {
        if a.active != b.active {
            return if a.active { -1 } else { 1 };
        }
        if !a.active {
            let stopped = stopped_at_bucket(b) - stopped_at_bucket(a);
            if stopped != 0 {
                return stopped;
            }
        }
    }
    let by_sort = get_session_sort_key(b, sort) - get_session_sort_key(a, sort);
    if by_sort != 0 {
        return by_sort;
    }
    let created = b.created_at.unwrap_or(0) - a.created_at.unwrap_or(0);
    if created != 0 {
        return created;
    }
    compare_ids(&a.id, &b.id)
}

/// Ordering key matching [`compare_session_rows`] (active/stopped bucket when
/// `active_first`, then sort key desc, created desc, id asc).
pub fn session_rows_key(fields: &SessionOrderFields, sort: &str, active_first: bool) -> String {
    use crate::keyed_sort::{flag_key, time_key_desc};
    let active = if active_first {
        flag_key(fields.active)
    } else {
        '0'
    };
    let stopped = if active_first && !fields.active {
        time_key_desc(get_stopped_session_time(fields).div_euclid(STOPPED_AT_BUCKET_MS))
    } else {
        time_key_desc(i64::MAX)
    };
    format!(
        "{active}{stopped}{}{}{}",
        time_key_desc(get_session_sort_key(fields, sort)),
        time_key_desc(fields.created_at.unwrap_or(0)),
        fields.id
    )
}

/// Ordering key matching [`compare_session_summaries`] (global pin, pin,
/// order key desc, created desc, id asc).
pub fn session_summary_key(fields: &SessionOrderFields) -> String {
    use crate::keyed_sort::{flag_key, time_key_desc};
    format!(
        "{}{}{}{}{}",
        flag_key(fields.global_pinned),
        flag_key(fields.pinned),
        time_key_desc(get_session_order_key(fields)),
        time_key_desc(fields.created_at.unwrap_or(0)),
        fields.id
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const GOLDEN: &str = include_str!("../../../schema/session-order-golden.json");

    fn ordered(
        mut rows: Vec<SessionOrderFields>,
        compare: impl Fn(&SessionOrderFields, &SessionOrderFields) -> i64,
    ) -> Vec<String> {
        rows.sort_by(|a, b| compare(a, b).cmp(&0));
        rows.into_iter().map(|row| row.id).collect()
    }

    #[test]
    fn golden_session_order_cases_match() {
        let golden: Value = serde_json::from_str(GOLDEN).expect("golden json");
        for case in golden["cases"].as_array().expect("cases") {
            let name = case["name"].as_str().unwrap_or("");
            let kind = case["kind"].as_str().unwrap_or("");
            match kind {
                "sort_key" => {
                    let session: SessionOrderFields =
                        serde_json::from_value(case["session"].clone()).expect("session");
                    let sort = case["sort"].as_str().unwrap_or("last-message");
                    assert_eq!(
                        get_session_sort_key(&session, sort),
                        case["expected"].as_i64().unwrap(),
                        "{name}"
                    );
                }
                "created_at_order_key" => {
                    let session: SessionOrderFields =
                        serde_json::from_value(case["session"].clone()).expect("session");
                    assert_eq!(
                        get_created_at_order_key(&session),
                        case["expected"].as_i64().unwrap(),
                        "{name}"
                    );
                }
                "stopped_time" => {
                    let session: SessionOrderFields =
                        serde_json::from_value(case["session"].clone()).expect("session");
                    assert_eq!(
                        get_stopped_session_time(&session),
                        case["expected"].as_i64().unwrap(),
                        "{name}"
                    );
                }
                "summary_order" => {
                    let sessions: Vec<SessionOrderFields> =
                        serde_json::from_value(case["sessions"].clone()).expect("sessions");
                    assert_eq!(
                        ordered(sessions, compare_session_summaries),
                        case["expected"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|v| v.as_str().unwrap().to_string())
                            .collect::<Vec<_>>(),
                        "{name}"
                    );
                }
                "created_desc_order" => {
                    let sessions: Vec<SessionOrderFields> =
                        serde_json::from_value(case["sessions"].clone()).expect("sessions");
                    assert_eq!(
                        ordered(sessions, compare_sessions_by_created_at_desc),
                        case["expected"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|v| v.as_str().unwrap().to_string())
                            .collect::<Vec<_>>(),
                        "{name}"
                    );
                }
                "row_order" => {
                    let sessions: Vec<SessionOrderFields> =
                        serde_json::from_value(case["sessions"].clone()).expect("sessions");
                    let sort = case["sort"].as_str().unwrap_or("last-message");
                    let active_first = case["activeFirst"].as_bool().unwrap_or(false);
                    assert_eq!(
                        ordered(sessions, |a, b| compare_session_rows(
                            a,
                            b,
                            sort,
                            active_first
                        )),
                        case["expected"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|v| v.as_str().unwrap().to_string())
                            .collect::<Vec<_>>(),
                        "{name}"
                    );
                }
                other => panic!("unknown golden kind {other}"),
            }
        }
    }
}
