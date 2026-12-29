//! A session as a client sees it.
//!
//! A session's metadata holds what the agent's own tooling and the old hub
//! kept there — tool tables, the ids of a conversation's history, library
//! directories. Most of it no page reads, and one key of it is most of a
//! list row's bytes: the list of 73 sessions was 572 KB, 92% of it metadata.
//! The old hub kept these keys from its client routes; this is the same rule,
//! and one more for the rows of a list.

use berry_protocol::SessionDto;
use berry_store::SessionRow;
use serde_json::Value;

/// Keys that belong to the agent's tooling and the old hub's bookkeeping: a
/// client is never shown them.
const METADATA_INTERNAL_KEYS: [&str; 14] = [
    "conversationHistoryEntryIds",
    "conversationHistoryTurns",
    "conversationHistoryIndexes",
    "opencodeHistoryCheckpoint",
    "opencodeWorkerProcess",
    "happyToolsDir",
    "happyLibDir",
    "happyHomeDir",
    "hostStartMarker",
    "titleSuggestionTurn",
    "titleSuggestionAutoAttemptedAt",
    "jobsAcceptedFromSessionIds",
    "jobKeyRedirects",
    "seedHistory",
];

/// Keys the page of one session reads and a row of the list does not: the
/// page reads the session itself.
const METADATA_PAGE_ONLY_KEYS: [&str; 3] = ["conversationHistoryPoints", "tools", "slashCommands"];

/// A session's metadata as a client sees it — without the internal keys and,
/// for a row of the list, without the page-only keys. Anything that is not an
/// object is left as it is.
pub fn client_metadata(metadata: Option<&Value>, list_row: bool) -> Option<Value> {
    let Some(metadata) = metadata else {
        return None;
    };
    let Value::Object(map) = metadata else {
        return Some(metadata.clone());
    };
    let mut map = map.clone();
    map.retain(|key, _| {
        !METADATA_INTERNAL_KEYS.contains(&key.as_str())
            && (!list_row || !METADATA_PAGE_ONLY_KEYS.contains(&key.as_str()))
    });
    Some(Value::Object(map))
}

/// A session row as a client sees it. A row of the list (`list_row`) leaves
/// out what only its page reads.
pub fn session_dto(row: &SessionRow, list_row: bool) -> SessionDto {
    let mut dto = row.to_dto();
    dto.metadata = client_metadata(row.metadata.as_ref(), list_row);
    dto
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_client_is_shown_neither_the_internal_keys_nor_the_page_only_keys_in_a_list_row() {
        let metadata = json!({
            "name": "会话",
            "conversationHistoryEntryIds": ["a", "b"],
            "happyToolsDir": "/x",
            "seedHistory": [{"role": "user", "text": "earlier"}],
            "conversationHistoryPoints": {"m1": true},
            "tools": [{"name": "Read"}],
            "slashCommands": ["/clear"],
            "claudeSessionId": "c-1"
        });
        let page = client_metadata(Some(&metadata), false).unwrap();
        assert_eq!(
            page,
            json!({"name": "会话", "conversationHistoryPoints": {"m1": true}, "tools": [{"name": "Read"}], "slashCommands": ["/clear"], "claudeSessionId": "c-1"})
        );
        let row = client_metadata(Some(&metadata), true).unwrap();
        assert_eq!(row, json!({"name": "会话", "claudeSessionId": "c-1"}));
    }

    #[test]
    fn metadata_that_is_nothing_or_not_an_object_is_left_as_it_is() {
        assert_eq!(client_metadata(None, true), None);
        assert_eq!(
            client_metadata(Some(&Value::Null), false),
            Some(Value::Null)
        );
        assert_eq!(
            client_metadata(Some(&json!("text")), true),
            Some(json!("text"))
        );
        assert_eq!(client_metadata(Some(&json!({})), true), Some(json!({})));
    }
}
