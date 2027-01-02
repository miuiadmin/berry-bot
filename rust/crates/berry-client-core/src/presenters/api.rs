//! Pure JSON entry points shared by the Wasm and UniFFI bindings.
//!
//! Each function takes wire-shaped JSON (the same camelCase shapes the core
//! already uses), parses the strongly-typed protocol / view-model structs and
//! returns the presenter JSON. Invalid input returns an `Err(String)` and
//! never panics.

#[cfg(not(target_arch = "wasm32"))]
use berry_protocol::flavors::AgentCapabilities;
#[cfg(not(target_arch = "wasm32"))]
use berry_protocol::{DraftDto, ModelInfo};
use serde::Serialize;
use serde::de::DeserializeOwned;

#[cfg(not(target_arch = "wasm32"))]
use crate::client::OutboxEntry;
#[cfg(not(target_arch = "wasm32"))]
use crate::state::StateChange;
#[cfg(not(target_arch = "wasm32"))]
use crate::view::SessionView;

#[cfg(not(target_arch = "wasm32"))]
use super::{
    ComposerCapabilityModel, DraftsOutboxPresenter, InteractionPresenter, PushDecoder,
    TimelinePatch, TimelineRenderModel, TurnView,
};
use super::{SidebarParams, SidebarSessionRow, SidebarViewModel, TimelineChange, route_deep_link};

fn parse_json<T: DeserializeOwned>(raw: &str, what: &str) -> Result<T, String> {
    serde_json::from_str(raw).map_err(|err| format!("invalid {what} JSON: {err}"))
}

/// Serialize a presenter payload as compact JSON.
fn encode<T: Serialize>(value: &T) -> Result<String, String> {
    serde_json::to_string(value).map_err(|err| err.to_string())
}

#[cfg(not(target_arch = "wasm32"))]
fn parse_optional_json<T: DeserializeOwned>(
    raw: Option<&str>,
    what: &str,
) -> Result<Vec<T>, String> {
    match raw.map(str::trim) {
        None | Some("") | Some("null") => Ok(Vec::new()),
        Some(text) => parse_json(text, what),
    }
}

#[cfg(not(target_arch = "wasm32"))]
/// Full timeline model JSON (`TimelineRenderModel`) for a `SessionView`.
pub fn timeline_model_json(
    session_view_json: &str,
    max_rows: Option<usize>,
) -> Result<String, String> {
    let view: SessionView = parse_json(session_view_json, "SessionView")?;
    let model = TimelineRenderModel::from_view(&view, max_rows);
    encode(&model)
}

#[cfg(not(target_arch = "wasm32"))]
/// Decode a `StateChange[]` JSON array.
pub fn parse_changes(changes_json: &str) -> Result<Vec<StateChange>, String> {
    parse_json(changes_json, "StateChange[]")
}

#[cfg(not(target_arch = "wasm32"))]
/// Apply one reducer step (`SessionView` after the event + its `StateChange[]`)
/// to an existing model and return the incremental patch.
pub fn timeline_patch_step(
    model: &mut TimelineRenderModel,
    session_view_json: &str,
    changes_json: &str,
) -> Result<TimelinePatch, String> {
    let view: SessionView = parse_json(session_view_json, "SessionView")?;
    let changes = parse_changes(changes_json)?;
    Ok(model.apply_changes(&view, &changes))
}

/// Sidebar view model JSON from `SidebarSessionRow[]` + `SidebarParams`.
pub fn sidebar_view_json(rows_json: &str, params_json: Option<&str>) -> Result<String, String> {
    let rows: Vec<SidebarSessionRow> = parse_json(rows_json, "SidebarSessionRow[]")?;
    let params: SidebarParams = match params_json.map(str::trim) {
        None | Some("") | Some("null") => SidebarParams::default(),
        Some(text) => parse_json(text, "SidebarParams")?,
    };
    encode(&SidebarViewModel::build(&rows, &params))
}

#[cfg(not(target_arch = "wasm32"))]
/// Composer capability model JSON from a `SessionView`, optional `ModelInfo[]`
/// and optional `AgentCapabilities`.
pub fn composer_view_json(
    session_view_json: &str,
    models_json: Option<&str>,
    capabilities_json: Option<&str>,
) -> Result<String, String> {
    let view: SessionView = parse_json(session_view_json, "SessionView")?;
    let models: Vec<ModelInfo> = parse_optional_json(models_json, "ModelInfo[]")?;
    let capabilities: Option<AgentCapabilities> = match capabilities_json.map(str::trim) {
        None | Some("") | Some("null") => None,
        Some(text) => Some(parse_json(text, "AgentCapabilities")?),
    };
    let model = ComposerCapabilityModel::from_view(&view, &models, capabilities.as_ref());
    encode(&model)
}

#[cfg(not(target_arch = "wasm32"))]
/// Interaction cards JSON from a `SessionView`.
pub fn interaction_view_json(session_view_json: &str) -> Result<String, String> {
    let view: SessionView = parse_json(session_view_json, "SessionView")?;
    encode(&InteractionPresenter::from_view(&view))
}

#[cfg(not(target_arch = "wasm32"))]
/// Drafts + outbox + turn/wait JSON from a `SessionView`, `DraftDto[]` and
/// `OutboxEntry[]`.
pub fn drafts_outbox_json(
    session_view_json: &str,
    drafts_json: Option<&str>,
    outbox_json: Option<&str>,
    now: Option<i64>,
) -> Result<String, String> {
    let view: SessionView = parse_json(session_view_json, "SessionView")?;
    let drafts: Vec<DraftDto> = parse_optional_json(drafts_json, "DraftDto[]")?;
    let outbox: Vec<OutboxEntry> = parse_optional_json(outbox_json, "OutboxEntry[]")?;
    let presenter = DraftsOutboxPresenter::from_view(&view, &drafts, &outbox, now);
    encode(&presenter)
}

#[cfg(not(target_arch = "wasm32"))]
/// Turn / queue / wait view JSON from a `SessionView` and optional clock.
pub fn turn_view_json(session_view_json: &str, now: Option<i64>) -> Result<String, String> {
    let view: SessionView = parse_json(session_view_json, "SessionView")?;
    encode(&TurnView::from_view(&view, now))
}

#[cfg(not(target_arch = "wasm32"))]
/// Decode a `berry-push-v1` envelope (Base64 key + Base64 envelope) and
/// resolve its DeepLink route: `{payload, route}`.
pub fn push_decode_json(key_base64: &str, envelope_base64: &str) -> Result<String, String> {
    let decoder = PushDecoder::from_base64(key_base64).map_err(|err| err.to_string())?;
    let decoded = decoder
        .decode(envelope_base64)
        .map_err(|err| err.to_string())?;
    encode(&decoded)
}

/// Route a DeepLink URL (with optional session/request fallbacks).
pub fn push_route_json(
    url: &str,
    session_id: Option<&str>,
    request_id: Option<&str>,
) -> Result<String, String> {
    encode(&route_deep_link(url, session_id, request_id))
}

/// Parse a `StateChange[]` JSON array into the minimal [`TimelineChange`]
/// signals that drive the incremental timeline patch.
///
/// Native builds deserialize the strongly-typed `StateChange` enum; `wasm32`
/// uses a tiny scanner so the Wasm artifact never pulls in `StateChange`'s
/// derived `Deserialize` (plus every nested record) — see W1-02/W1-07 size
/// budget.
#[cfg(not(target_arch = "wasm32"))]
pub fn parse_change_events(changes_json: &str) -> Result<Vec<TimelineChange>, String> {
    let changes = parse_changes(changes_json)?;
    Ok(changes
        .iter()
        .map(TimelineChange::from_state_change)
        .collect())
}

#[cfg(target_arch = "wasm32")]
pub fn parse_change_events(changes_json: &str) -> Result<Vec<TimelineChange>, String> {
    wasm_changes::parse_changes_json(changes_json)
}

#[cfg(any(target_arch = "wasm32", test))]
mod wasm_changes {
    use serde_json::Value;

    use super::TimelineChange;

    struct Scanner<'a> {
        bytes: &'a [u8],
        pos: usize,
    }

    impl<'a> Scanner<'a> {
        fn new(input: &'a str) -> Self {
            Self {
                bytes: input.as_bytes(),
                pos: 0,
            }
        }

        fn skip_ws(&mut self) {
            while let Some(byte) = self.bytes.get(self.pos)
                && matches!(byte, b' ' | b'\t' | b'\n' | b'\r')
            {
                self.pos += 1;
            }
        }

        fn peek(&self) -> Option<u8> {
            self.bytes.get(self.pos).copied()
        }

        fn expect(&mut self, expected: u8) -> Result<(), String> {
            self.skip_ws();
            match self.peek() {
                Some(byte) if byte == expected => {
                    self.pos += 1;
                    Ok(())
                }
                other => Err(format!(
                    "invalid StateChange[] JSON: expected '{}' at byte {} (got {:?})",
                    expected as char,
                    self.pos,
                    other.map(char::from)
                )),
            }
        }

        fn parse_string(&mut self) -> Result<String, String> {
            self.expect(b'"')?;
            let mut out = String::new();
            loop {
                let Some(byte) = self.peek() else {
                    return Err("invalid StateChange[] JSON: unterminated string".to_string());
                };
                self.pos += 1;
                match byte {
                    b'"' => return Ok(out),
                    b'\\' => {
                        let Some(escape) = self.peek() else {
                            return Err("invalid StateChange[] JSON: bad escape".to_string());
                        };
                        self.pos += 1;
                        match escape {
                            b'"' => out.push('"'),
                            b'\\' => out.push('\\'),
                            b'/' => out.push('/'),
                            b'b' => out.push('\u{0008}'),
                            b'f' => out.push('\u{000c}'),
                            b'n' => out.push('\n'),
                            b'r' => out.push('\r'),
                            b't' => out.push('\t'),
                            b'u' => {
                                let mut code = self.parse_hex4()?;
                                if (0xd800..0xe000).contains(&code)
                                    && self.peek() == Some(b'\\')
                                    && self.bytes.get(self.pos + 1) == Some(&b'u')
                                {
                                    self.pos += 2;
                                    let low = self.parse_hex4()?;
                                    code = 0x10000
                                        + ((code - 0xd800) << 10)
                                        + (low.wrapping_sub(0xdc00) & 0x3ff);
                                }
                                out.push(char::from_u32(code).unwrap_or('\u{fffd}'));
                            }
                            other => {
                                return Err(format!(
                                    "invalid StateChange[] JSON: unknown escape \\{}",
                                    other as char
                                ));
                            }
                        }
                    }
                    _ => {
                        // Copy the raw UTF-8 sequence verbatim.
                        let start = self.pos - 1;
                        let len = utf8_len(byte);
                        let end = (start + len).min(self.bytes.len());
                        self.pos = end;
                        if let Ok(text) = std::str::from_utf8(&self.bytes[start..end]) {
                            out.push_str(text);
                        }
                    }
                }
            }
        }

        fn parse_hex4(&mut self) -> Result<u32, String> {
            if self.pos + 4 > self.bytes.len() {
                return Err("invalid StateChange[] JSON: short unicode escape".to_string());
            }
            let text = std::str::from_utf8(&self.bytes[self.pos..self.pos + 4])
                .map_err(|_| "invalid StateChange[] JSON: bad unicode escape".to_string())?;
            let value = u32::from_str_radix(text, 16)
                .map_err(|_| "invalid StateChange[] JSON: bad unicode escape".to_string())?;
            self.pos += 4;
            Ok(value)
        }

        fn parse_u64(&mut self) -> Result<u64, String> {
            self.skip_ws();
            let start = self.pos;
            while let Some(byte) = self.peek()
                && (byte.is_ascii_digit() || matches!(byte, b'-' | b'+' | b'.' | b'e' | b'E'))
            {
                self.pos += 1;
            }
            let text = std::str::from_utf8(&self.bytes[start..self.pos])
                .map_err(|_| "invalid StateChange[] JSON: bad number".to_string())?;
            let value = text
                .parse::<f64>()
                .map_err(|_| "invalid StateChange[] JSON: bad number".to_string())?;
            Ok(if value < 0.0 { 0 } else { value as u64 })
        }

        /// Skip one complete JSON value (object/array/string/scalar).
        fn skip_value(&mut self) -> Result<(), String> {
            self.skip_ws();
            match self.peek() {
                Some(b'"') => {
                    self.parse_string()?;
                }
                Some(b'{') => {
                    self.pos += 1;
                    self.skip_ws();
                    if self.peek() == Some(b'}') {
                        self.pos += 1;
                        return Ok(());
                    }
                    loop {
                        self.skip_ws();
                        self.parse_string()?;
                        self.expect(b':')?;
                        self.skip_value()?;
                        self.skip_ws();
                        match self.peek() {
                            Some(b',') => self.pos += 1,
                            Some(b'}') => {
                                self.pos += 1;
                                return Ok(());
                            }
                            _ => {
                                return Err("invalid StateChange[] JSON: bad object".to_string());
                            }
                        }
                    }
                }
                Some(b'[') => {
                    self.pos += 1;
                    self.skip_ws();
                    if self.peek() == Some(b']') {
                        self.pos += 1;
                        return Ok(());
                    }
                    loop {
                        self.skip_value()?;
                        self.skip_ws();
                        match self.peek() {
                            Some(b',') => self.pos += 1,
                            Some(b']') => {
                                self.pos += 1;
                                return Ok(());
                            }
                            _ => {
                                return Err("invalid StateChange[] JSON: bad array".to_string());
                            }
                        }
                    }
                }
                Some(_) => {
                    let start = self.pos;
                    while let Some(byte) = self.peek()
                        && !matches!(byte, b',' | b'}' | b']' | b' ' | b'\t' | b'\n' | b'\r')
                    {
                        self.pos += 1;
                    }
                    if self.pos == start {
                        return Err("invalid StateChange[] JSON: missing value".to_string());
                    }
                }
                None => {
                    return Err("invalid StateChange[] JSON: unexpected end".to_string());
                }
            }
            Ok(())
        }

        /// Capture one raw JSON value as `serde_json::Value`.
        fn parse_value(&mut self) -> Result<Value, String> {
            self.skip_ws();
            let start = self.pos;
            self.skip_value()?;
            let text = std::str::from_utf8(&self.bytes[start..self.pos])
                .map_err(|_| "invalid StateChange[] JSON: bad UTF-8".to_string())?;
            serde_json::from_str(text).map_err(|err| format!("invalid StateChange[] JSON: {err}"))
        }

        fn is_string_start(&self) -> bool {
            self.peek() == Some(b'"')
        }

        fn parse_change(&mut self) -> Result<TimelineChange, String> {
            self.expect(b'{')?;
            let mut kind: Option<String> = None;
            let mut reason: Option<String> = None;
            let mut stream_id: Option<String> = None;
            let mut delta: Option<String> = None;
            let mut call_id: Option<String> = None;
            let mut offset: Option<u64> = None;
            let mut revision: Option<u64> = None;
            let mut info: Option<Value> = None;
            let mut summary: Option<Value> = None;
            self.skip_ws();
            if self.peek() == Some(b'}') {
                self.pos += 1;
                return Ok(TimelineChange::Other);
            }
            loop {
                self.skip_ws();
                let key = self.parse_string()?;
                self.expect(b':')?;
                self.skip_ws();
                match key.as_str() {
                    "type" | "reason" | "streamId" | "delta" | "callId" => {
                        let value = if self.is_string_start() {
                            Some(self.parse_string()?)
                        } else {
                            self.skip_value()?;
                            None
                        };
                        match key.as_str() {
                            "type" => kind = value,
                            "reason" => reason = value,
                            "streamId" => stream_id = value,
                            "delta" => delta = value,
                            "callId" => call_id = value,
                            _ => {}
                        }
                    }
                    "offset" => offset = Some(self.parse_u64()?),
                    "revision" => revision = Some(self.parse_u64()?),
                    "info" => info = Some(self.parse_value()?),
                    "summary" => summary = Some(self.parse_value()?),
                    _ => self.skip_value()?,
                }
                self.skip_ws();
                match self.peek() {
                    Some(b',') => self.pos += 1,
                    Some(b'}') => {
                        self.pos += 1;
                        break;
                    }
                    _ => return Err("invalid StateChange[] JSON: bad object".to_string()),
                }
            }
            Ok(match kind.as_deref().unwrap_or("") {
                "needs_resync" => TimelineChange::NeedsResync {
                    reason: reason.unwrap_or_default(),
                },
                "stream_delta" => TimelineChange::StreamDelta {
                    stream_id: stream_id.unwrap_or_default(),
                    offset: offset.unwrap_or(0),
                    delta: delta.unwrap_or_default(),
                    revision: revision.unwrap_or(0),
                },
                "tool_updated" => TimelineChange::ToolUpdated {
                    call_id: call_id.unwrap_or_default(),
                },
                "usage_changed" => TimelineChange::UsageChanged,
                "rate_limit_changed" => TimelineChange::RateLimitChanged {
                    info: info.unwrap_or(Value::Null),
                },
                "usage_round_summary" => TimelineChange::UsageRoundSummary {
                    summary: summary.unwrap_or(Value::Null),
                },
                "stream_desync" => TimelineChange::StreamDesync,
                _ => TimelineChange::Other,
            })
        }
    }

    fn utf8_len(first: u8) -> usize {
        if first < 0x80 {
            1
        } else if first >> 5 == 0b110 {
            2
        } else if first >> 4 == 0b1110 {
            3
        } else {
            4
        }
    }

    pub(super) fn parse_changes_json(input: &str) -> Result<Vec<TimelineChange>, String> {
        let mut scanner = Scanner::new(input);
        scanner.expect(b'[')?;
        let mut out = Vec::new();
        scanner.skip_ws();
        if scanner.peek() == Some(b']') {
            scanner.pos += 1;
            scanner.skip_ws();
            if scanner.pos != scanner.bytes.len() {
                return Err("invalid StateChange[] JSON: trailing data".to_string());
            }
            return Ok(out);
        }
        loop {
            scanner.skip_ws();
            out.push(scanner.parse_change()?);
            scanner.skip_ws();
            match scanner.peek() {
                Some(b',') => scanner.pos += 1,
                Some(b']') => {
                    scanner.pos += 1;
                    break;
                }
                _ => return Err("invalid StateChange[] JSON: bad array".to_string()),
            }
        }
        scanner.skip_ws();
        if scanner.pos != scanner.bytes.len() {
            return Err("invalid StateChange[] JSON: trailing data".to_string());
        }
        Ok(out)
    }
}

#[cfg(test)]
mod wasm_scanner_tests {
    use berry_protocol::StreamKind;
    use serde_json::json;

    use super::*;
    use crate::state::StateChange;

    #[test]
    fn wasm_state_change_scanner_matches_typed_projection() {
        let tool: berry_protocol::ToolCallRecord =
            serde_json::from_value(json!({"callId": "c1", "name": "Bash"})).unwrap();
        let changes = vec![
            StateChange::NeedsResync {
                session_id: "s1".to_string(),
                reason: "a \"quoted\"\nreason \u{4e2d}\u{6587}".to_string(),
            },
            StateChange::StreamDelta {
                session_id: "s1".to_string(),
                stream_id: "st1".to_string(),
                kind: StreamKind::Text,
                offset: 7,
                delta: "line1\nline2 \"x\" \u{1f680}".to_string(),
                revision: 3,
            },
            StateChange::ToolUpdated {
                session_id: "s1".to_string(),
                call_id: "c1".to_string(),
                status: berry_protocol::ToolStatus::Completed,
                record: tool,
            },
            StateChange::UsageChanged {
                session_id: "s1".to_string(),
            },
            StateChange::RateLimitChanged {
                session_id: "s1".to_string(),
                info: json!({"limit": 10, "resetAt": 1720000000000i64, "nested": {"a": [1, 2, null]}}),
            },
            StateChange::UsageRoundSummary {
                session_id: "s1".to_string(),
                summary: json!({"round": 2, "tokens": [10, 20]}),
            },
            StateChange::StreamDesync {
                session_id: "s1".to_string(),
                stream_id: "st1".to_string(),
            },
            StateChange::SessionTitleChanged {
                session_id: "s1".to_string(),
                title: "Renamed".to_string(),
            },
        ];
        let json = serde_json::to_string(&changes).unwrap();
        let typed: Vec<TimelineChange> = changes
            .iter()
            .map(TimelineChange::from_state_change)
            .collect();
        let scanned = wasm_changes::parse_changes_json(&json).unwrap();
        assert_eq!(typed, scanned);
    }

    #[test]
    fn wasm_state_change_scanner_rejects_malformed_input() {
        assert!(wasm_changes::parse_changes_json("not json").is_err());
        assert!(wasm_changes::parse_changes_json("{}").is_err());
        assert!(wasm_changes::parse_changes_json("[{\"type\":\"stream_delta\"},").is_err());
        assert_eq!(
            wasm_changes::parse_changes_json("[]").unwrap(),
            Vec::<TimelineChange>::new()
        );
    }
}
