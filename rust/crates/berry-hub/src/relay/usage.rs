//! Track 3-D: read token usage from the provider's answer (Anthropic
//! Messages, OpenAI Responses, OpenAI Chat, Gemini) without changing a byte
//! of it, and turn usage into cost with an optional price table.

use std::collections::HashMap;

use berry_protocol::ModelTokenUsage;
use serde_json::Value;

/// Price for one model, in micro-USD per million tokens (integer money).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct ModelPrice {
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
}

/// Optional price table (`BERRY_RELAY_MODEL_PRICES_JSON`), keyed by model
/// name as the gateway names it.
#[derive(Debug, Clone, Default)]
pub struct PriceTable {
    prices: HashMap<String, ModelPrice>,
}

impl PriceTable {
    pub fn from_json(raw: Option<&str>) -> Result<Self, String> {
        let Some(raw) = raw.map(str::trim).filter(|raw| !raw.is_empty()) else {
            return Ok(Self::default());
        };
        let value: Value =
            serde_json::from_str(raw).map_err(|err| format!("invalid JSON: {err}"))?;
        let Some(map) = value.as_object() else {
            return Err("prices must be a JSON object keyed by model name".to_string());
        };
        let mut prices = HashMap::new();
        for (model, entry) in map {
            let Some(fields) = entry.as_object() else {
                return Err(format!("price of {model} must be an object"));
            };
            let micros = |name: &str| -> Result<i64, String> {
                let Some(value) = fields.get(name) else {
                    return Ok(0);
                };
                let number = value
                    .as_f64()
                    .filter(|value| value.is_finite() && *value >= 0.0)
                    .ok_or_else(|| format!("{model}.{name} must be a non-negative number"))?;
                Ok((number * 1_000_000.0).round() as i64)
            };
            prices.insert(
                model.clone(),
                ModelPrice {
                    input: micros("inputUsdPerMillion")?,
                    output: micros("outputUsdPerMillion")?,
                    cache_read: micros("cacheReadUsdPerMillion")?,
                    cache_write: micros("cacheWriteUsdPerMillion")?,
                },
            );
        }
        Ok(Self { prices })
    }

    /// Cost of one call in micro-USD; `None` when the model has no price.
    pub fn cost_micros(&self, model: &str, usage: &ModelTokenUsage) -> Option<i64> {
        let price = self.prices.get(model.trim())?;
        let total = i128::from(usage.input_tokens) * i128::from(price.input)
            + i128::from(usage.output_tokens) * i128::from(price.output)
            + i128::from(usage.cache_read_tokens) * i128::from(price.cache_read)
            + i128::from(usage.cache_write_tokens) * i128::from(price.cache_write);
        // Prices are micro-USD per million tokens.
        Some(((total + 500_000) / 1_000_000) as i64)
    }
}

/// What one answer said about its token usage (`reported` = the provider
/// actually sent a usage object).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct UsageTotals {
    pub tokens: ModelTokenUsage,
    pub reported: bool,
}

impl UsageTotals {
    pub fn source(&self) -> &'static str {
        if self.reported { "provider" } else { "none" }
    }
}

/// Watches one answer's bytes for provider usage objects. Only copies bytes
/// into a bounded line buffer; a slow or broken parse never touches the
/// stream, and parsing stops once the buffer grows too large.
pub(crate) struct UsageTap {
    sse: bool,
    line_buf: Vec<u8>,
    /// Non-stream JSON answer, buffered up to the same bound.
    raw: Vec<u8>,
    overflow: bool,
    totals: UsageTotals,
}

const MAX_TAP_BUFFER: usize = 1024 * 1024;
const MAX_RAW_BODY: usize = 256 * 1024;

impl UsageTap {
    pub fn new(content_type: Option<&str>) -> Self {
        let content_type = content_type.unwrap_or("").to_ascii_lowercase();
        let sse = content_type.contains("event-stream") || content_type.contains("ndjson");
        Self {
            sse,
            line_buf: Vec::new(),
            raw: Vec::new(),
            overflow: false,
            totals: UsageTotals::default(),
        }
    }

    pub fn feed(&mut self, chunk: &[u8]) {
        if self.overflow {
            return;
        }
        if !self.sse {
            if self.raw.len() + chunk.len() <= MAX_RAW_BODY {
                self.raw.extend_from_slice(chunk);
            } else {
                self.overflow = true;
                self.raw.clear();
            }
            return;
        }
        self.line_buf.extend_from_slice(chunk);
        if self.line_buf.len() > MAX_TAP_BUFFER {
            self.overflow = true;
            self.line_buf.clear();
            return;
        }
        loop {
            let Some(pos) = self.line_buf.iter().position(|byte| *byte == b'\n') else {
                break;
            };
            let line: Vec<u8> = self.line_buf.drain(..=pos).collect();
            self.process_line(&line);
            if self.overflow {
                break;
            }
        }
    }

    pub fn finish(mut self) -> UsageTotals {
        if !self.overflow {
            if self.sse {
                if !self.line_buf.is_empty() {
                    let line = std::mem::take(&mut self.line_buf);
                    self.process_line(&line);
                }
            } else if !self.raw.is_empty()
                && let Ok(value) = serde_json::from_slice::<Value>(&self.raw)
            {
                self.absorb(&value);
            }
        }
        self.totals
    }

    fn process_line(&mut self, raw: &[u8]) {
        let line = trim_ascii(raw);
        if line.is_empty() {
            return;
        }
        let payload: &[u8] = if let Some(rest) = line.strip_prefix(b"data:") {
            trim_ascii(rest)
        } else if line.starts_with(b"{") {
            line
        } else {
            return;
        };
        if payload == b"[DONE]" {
            return;
        }
        if let Ok(value) = serde_json::from_slice::<Value>(payload) {
            self.absorb(&value);
        }
    }

    fn absorb(&mut self, value: &Value) {
        let mut touched = false;
        let event_type = value.get("type").and_then(Value::as_str);
        if matches!(event_type, Some("message_start"))
            && let Some(usage) = value.pointer("/message/usage")
        {
            self.absorb_anthropic(usage);
            touched = true;
        }
        if matches!(event_type, Some("message_delta"))
            && let Some(usage) = value.get("usage")
        {
            self.absorb_anthropic(usage);
            touched = true;
        }
        if let Some(usage) = value.pointer("/response/usage") {
            self.absorb_openai(usage);
            touched = true;
        }
        if let Some(usage) = value.get("usageMetadata") {
            self.absorb_gemini(usage);
            touched = true;
        }
        if let Some(usage) = value.get("usage") {
            if usage.get("prompt_tokens").is_some() || usage.get("completion_tokens").is_some() {
                self.absorb_openai(usage);
                touched = true;
            } else if usage.get("input_tokens").is_some() || usage.get("output_tokens").is_some() {
                self.absorb_anthropic(usage);
                touched = true;
            }
        }
        if touched {
            self.totals.reported = true;
        }
    }

    fn absorb_anthropic(&mut self, usage: &Value) {
        let tokens = &mut self.totals.tokens;
        if let Some(value) = int_field(usage, "input_tokens") {
            tokens.input_tokens = value;
        }
        if let Some(value) = int_field(usage, "output_tokens") {
            tokens.output_tokens = value;
        }
        if let Some(value) = int_field(usage, "cache_read_input_tokens") {
            tokens.cache_read_tokens = value;
        }
        if let Some(value) = int_field(usage, "cache_creation_input_tokens") {
            tokens.cache_write_tokens = value;
        }
    }

    fn absorb_openai(&mut self, usage: &Value) {
        let tokens = &mut self.totals.tokens;
        let input = int_field(usage, "input_tokens").or_else(|| int_field(usage, "prompt_tokens"));
        let output =
            int_field(usage, "output_tokens").or_else(|| int_field(usage, "completion_tokens"));
        let cached = usage
            .pointer("/input_tokens_details/cached_tokens")
            .and_then(Value::as_i64)
            .or_else(|| int_field(usage, "cached_tokens"))
            .or_else(|| {
                usage
                    .pointer("/prompt_tokens_details/cached_tokens")
                    .and_then(Value::as_i64)
            });
        let reasoning = usage
            .pointer("/output_tokens_details/reasoning_tokens")
            .and_then(Value::as_i64)
            .or_else(|| {
                usage
                    .pointer("/completion_tokens_details/reasoning_tokens")
                    .and_then(Value::as_i64)
            });
        if let Some(input) = input {
            let cached = cached.unwrap_or(0).max(0);
            tokens.input_tokens = (input - cached).max(0);
            if cached > 0 {
                tokens.cache_read_tokens = cached;
            }
        }
        if let Some(output) = output {
            tokens.output_tokens = output;
        }
        if let Some(reasoning) = reasoning {
            tokens.reasoning_tokens = reasoning;
        }
    }

    fn absorb_gemini(&mut self, usage: &Value) {
        let tokens = &mut self.totals.tokens;
        let prompt = int_field(usage, "promptTokenCount");
        let candidates = int_field(usage, "candidatesTokenCount");
        let thoughts = int_field(usage, "thoughtsTokenCount");
        let cached = int_field(usage, "cachedContentTokenCount");
        if let Some(prompt) = prompt {
            let cached = cached.unwrap_or(0).max(0);
            tokens.input_tokens = (prompt - cached).max(0);
        }
        if let Some(cached) = cached {
            tokens.cache_read_tokens = cached;
        }
        if let Some(candidates) = candidates {
            // Gemini reports thoughts separately; canonical output includes them.
            tokens.output_tokens = candidates + thoughts.unwrap_or(0);
        }
        if let Some(thoughts) = thoughts {
            tokens.reasoning_tokens = thoughts;
        }
    }
}

fn trim_ascii(mut bytes: &[u8]) -> &[u8] {
    while let Some((first, rest)) = bytes.split_first() {
        if first.is_ascii_whitespace() {
            bytes = rest;
        } else {
            break;
        }
    }
    while let Some((last, rest)) = bytes.split_last() {
        if last.is_ascii_whitespace() {
            bytes = rest;
        } else {
            break;
        }
    }
    bytes
}

fn int_field(value: &Value, name: &str) -> Option<i64> {
    value.get(name).and_then(Value::as_i64)
}

// ---------------------------------------------------------------------------
// UTC day math (no chrono dependency; deterministic, testable)
// ---------------------------------------------------------------------------

pub(crate) const DAY_MS: i64 = 86_400_000;

/// `YYYY-MM-DD` of the UTC day containing `ms`.
pub(crate) fn utc_day(ms: i64) -> String {
    let (year, month, day) = civil_from_days(ms.div_euclid(DAY_MS));
    format!("{year:04}-{month:02}-{day:02}")
}

/// First day of the UTC month containing `ms`.
pub(crate) fn utc_month_start(ms: i64) -> String {
    let day = utc_day(ms);
    format!("{}-01", &day[..7])
}

/// `YYYY-MM-DD` `days` days before the UTC day of `ms` (e.g. for `?days=7`).
pub(crate) fn utc_day_minus(ms: i64, days: i64) -> String {
    utc_day(ms.saturating_sub(days.max(0) * DAY_MS))
}

pub(crate) fn seconds_until_next_utc_day(ms: i64) -> u64 {
    let next = (ms.div_euclid(DAY_MS) + 1) * DAY_MS;
    (((next - ms) + 999) / 1000).max(1) as u64
}

pub(crate) fn seconds_until_next_utc_month(ms: i64) -> u64 {
    let days = ms.div_euclid(DAY_MS);
    let (year, month, _) = civil_from_days(days);
    let (next_year, next_month) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    let next = days_from_civil(next_year, next_month, 1) * DAY_MS;
    (((next - ms) + 999) / 1000).max(1) as u64
}

/// Howard Hinnant's civil_from_days: days since 1970-01-01 → (y, m, d).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0,399]
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0,365]
    let mp = (5 * doy + 2) / 153; // [0,11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1,31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1,12]
    (if m <= 2 { y + 1 } else { y }, m as u32, d as u32)
}

/// Howard Hinnant's days_from_civil: (y, m, d) → days since 1970-01-01.
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = i64::from(m);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + i64::from(d) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utc_day_and_month_math_matches_known_dates() {
        assert_eq!(utc_day(0), "1970-01-01");
        assert_eq!(utc_day(DAY_MS - 1), "1970-01-01");
        assert_eq!(utc_day(DAY_MS), "1970-01-02");
        // 2026-12-30T00:00:00Z
        let dec30 = days_from_civil(2026, 12, 30) * DAY_MS;
        assert_eq!(utc_day(dec30), "2026-12-30");
        assert_eq!(utc_day(dec30 + DAY_MS - 1), "2026-12-30");
        assert_eq!(utc_day(dec30 + DAY_MS), "2026-12-31");
        assert_eq!(utc_month_start(dec30), "2026-12-01");
        assert_eq!(utc_day_minus(dec30, 6), "2026-12-24");
        assert_eq!(seconds_until_next_utc_day(dec30), 86_400);
        assert_eq!(seconds_until_next_utc_day(dec30 + 500), 86_400);
        // December → January.
        let dec31 = days_from_civil(2026, 12, 31) * DAY_MS;
        assert_eq!(seconds_until_next_utc_month(dec31), 86_400);
    }

    #[test]
    fn anthropic_message_start_and_delta_merge() {
        let mut tap = UsageTap::new(Some("text/event-stream"));
        tap.feed(b"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":12,\"cache_read_input_tokens\":5,\"cache_creation_input_tokens\":3,\"output_tokens\":1}}}\n\n");
        tap.feed(b"event: message_delta\ndata: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":40}}\n\n");
        let totals = tap.finish();
        assert!(totals.reported);
        assert_eq!(
            totals.tokens,
            ModelTokenUsage {
                input_tokens: 12,
                output_tokens: 40,
                cache_read_tokens: 5,
                cache_write_tokens: 3,
                reasoning_tokens: 0
            }
        );
    }

    #[test]
    fn responses_usage_splits_cached_and_reasoning() {
        let mut tap = UsageTap::new(Some("text/event-stream"));
        tap.feed(b"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":100,\"output_tokens\":30,\"input_tokens_details\":{\"cached_tokens\":40},\"output_tokens_details\":{\"reasoning_tokens\":10}}}}\n\n");
        let totals = tap.finish();
        assert_eq!(
            totals.tokens,
            ModelTokenUsage {
                input_tokens: 60,
                output_tokens: 30,
                cache_read_tokens: 40,
                cache_write_tokens: 0,
                reasoning_tokens: 10
            }
        );
    }

    #[test]
    fn gemini_usage_metadata_and_chat_usage_parse() {
        let mut tap = UsageTap::new(Some("text/event-stream"));
        tap.feed(b"data: {\"usageMetadata\":{\"promptTokenCount\":20,\"candidatesTokenCount\":7,\"thoughtsTokenCount\":4,\"cachedContentTokenCount\":6}}\n\n");
        let totals = tap.finish();
        assert_eq!(
            totals.tokens,
            ModelTokenUsage {
                input_tokens: 14,
                output_tokens: 11,
                cache_read_tokens: 6,
                cache_write_tokens: 0,
                reasoning_tokens: 4
            }
        );

        let mut tap = UsageTap::new(Some("text/event-stream"));
        tap.feed(b"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":50,\"completion_tokens\":9,\"prompt_tokens_details\":{\"cached_tokens\":10}}}\n\ndata: [DONE]\n\n");
        let totals = tap.finish();
        assert_eq!(
            totals.tokens,
            ModelTokenUsage {
                input_tokens: 40,
                output_tokens: 9,
                cache_read_tokens: 10,
                cache_write_tokens: 0,
                reasoning_tokens: 0
            }
        );
    }

    #[test]
    fn non_stream_json_answer_is_read_at_finish() {
        let mut tap = UsageTap::new(Some("application/json"));
        tap.feed(b"{\"type\":\"message\",\"usage\":{\"input_tokens\":3,\"output_tokens\":4}}");
        let totals = tap.finish();
        assert_eq!(totals.tokens.input_tokens, 3);
        assert_eq!(totals.tokens.output_tokens, 4);
        assert!(totals.reported);
    }

    #[test]
    fn a_split_line_still_parses_and_overflow_stops_parsing_safely() {
        let mut tap = UsageTap::new(Some("text/event-stream"));
        tap.feed(b"data: {\"type\":\"message_delta\",\"us");
        tap.feed(b"age\":{\"output_tokens\":7}}\n");
        assert_eq!(tap.finish().tokens.output_tokens, 7);

        let mut tap = UsageTap::new(Some("text/event-stream"));
        tap.feed(&vec![b'x'; MAX_TAP_BUFFER + 1]);
        tap.feed(b"data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":9}}\n");
        let totals = tap.finish();
        assert!(!totals.reported);
        assert_eq!(totals.tokens.output_tokens, 0);
    }

    #[test]
    fn price_table_computes_micro_usd() {
        let table = PriceTable::from_json(Some(
            r#"{"gpt-6.3-astra":{"inputUsdPerMillion":1.0,"outputUsdPerMillion":10.0,"cacheReadUsdPerMillion":0.5}}"#,
        ))
        .unwrap();
        let usage = ModelTokenUsage {
            input_tokens: 1_000_000,
            output_tokens: 100_000,
            cache_read_tokens: 200_000,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
        };
        // 1.0 + 1.0 + 0.1 = 2.1 USD = 2_100_000 micros.
        assert_eq!(table.cost_micros("gpt-6.3-astra", &usage), Some(2_100_000));
        assert_eq!(table.cost_micros("unknown", &usage), None);
        assert!(PriceTable::from_json(Some("[]")).is_err());
        assert!(PriceTable::from_json(None).unwrap().prices.is_empty());
    }
}
