//! Tests for the pure SSE decoder (`SseDecoder` / `decode_sse`).

use berry_client_kernel::{SseDecoder, SseEvent, decode_sse};

#[test]
fn decodes_multiple_events_in_one_chunk() {
    let input = concat!(
        "event: berry-event\n",
        "id: 1:9\n",
        "data: {\"eventId\":\"evt_1\",\"sessionId\":\"s1\"}\n",
        "\n",
        "event: snapshot-required\n",
        "id: 1:10\n",
        "data: {\"sessionId\":\"s1\",\"reason\":\"epoch_changed\"}\n",
        "\n",
    );
    let events = decode_sse(input);
    assert_eq!(events.len(), 2);

    assert_eq!(
        events[0],
        SseEvent {
            event: Some("berry-event".to_string()),
            data: "{\"eventId\":\"evt_1\",\"sessionId\":\"s1\"}".to_string(),
            id: Some("1:9".to_string()),
            retry: None,
        }
    );
    assert_eq!(
        events[1],
        SseEvent {
            event: Some("snapshot-required".to_string()),
            data: "{\"sessionId\":\"s1\",\"reason\":\"epoch_changed\"}".to_string(),
            id: Some("1:10".to_string()),
            retry: None,
        }
    );
}

#[test]
fn joins_multiline_data_with_newline() {
    let input = "event: berry-event\ndata: line1\ndata: line2\ndata: line3\n\n";
    let events = decode_sse(input);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].event.as_deref(), Some("berry-event"));
    assert_eq!(events[0].data, "line1\nline2\nline3");
    assert_eq!(events[0].id, None);
}

#[test]
fn ignores_comment_lines_and_blank_keepalives() {
    // Comments before and between fields; a block with only comments dispatches nothing.
    let input = concat!(
        ": keepalive\n",
        "\n",
        ": another comment\n",
        "event: berry-event\n",
        ": comment inside block\n",
        "data: {\"ok\":true}\n",
        "\n",
        ": trailing comment\n",
        "\n",
    );
    let events = decode_sse(input);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].event.as_deref(), Some("berry-event"));
    assert_eq!(events[0].data, "{\"ok\":true}");

    // A comment line with no colon at all (`:`) is still a comment.
    assert!(decode_sse(":\n\n").is_empty());
}

#[test]
fn extracts_event_and_id_and_handles_optional_space() {
    let input = concat!(
        "event:no-space\n",
        "id:5:7\n",
        "data:  two leading spaces kept\n",
        "data:no space after colon\n",
        "\n",
    );
    let events = decode_sse(input);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].event.as_deref(), Some("no-space"));
    assert_eq!(events[0].id.as_deref(), Some("5:7"));
    // Only ONE leading space is stripped per the SSE spec.
    assert_eq!(
        events[0].data,
        " two leading spaces kept\nno space after colon"
    );
}

#[test]
fn field_without_colon_has_empty_value() {
    let events = decode_sse("data\n\n");
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].data, "");
    assert_eq!(events[0].event, None);

    // `event` with no colon clears the event name (empty value).
    let events = decode_sse("event\ndata: x\n\n");
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].event, None);
    assert_eq!(events[0].data, "x");
}

#[test]
fn handles_crlf_and_cr_line_endings() {
    let crlf = "event: berry-event\r\nid: 1:1\r\ndata: hello\r\n\r\n";
    let events = decode_sse(crlf);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].event.as_deref(), Some("berry-event"));
    assert_eq!(events[0].id.as_deref(), Some("1:1"));
    assert_eq!(events[0].data, "hello");

    let cr = "event: berry-event\rid: 1:2\rdata: world\r\r";
    let events = decode_sse(cr);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].event.as_deref(), Some("berry-event"));
    assert_eq!(events[0].id.as_deref(), Some("1:2"));
    assert_eq!(events[0].data, "world");
}

#[test]
fn parses_retry_and_ignores_invalid_values() {
    let events = decode_sse("retry: 1500\ndata: x\n\n");
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].retry, Some(1500));

    let events = decode_sse("retry: abc\ndata: x\n\n");
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].retry, None);

    let events = decode_sse("retry: -5\ndata: x\n\n");
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].retry, None);
}

#[test]
fn incremental_decoder_handles_arbitrary_chunk_boundaries() {
    let mut decoder = SseDecoder::new();
    let mut events = Vec::new();
    // Split everything into tiny chunks, including inside lines and `\r\n` pairs.
    let chunks = [
        "eve",
        "nt: berry-",
        "event\n",
        "id: 1:",
        "3\ndata: {\"a\":",
        "1}\n",
        "\r",
        "\n",
        "event: snap",
        "shot-required\n",
        "data: x\n",
        "\n",
    ];
    for chunk in chunks {
        events.extend(decoder.feed(chunk));
    }
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].event.as_deref(), Some("berry-event"));
    assert_eq!(events[0].id.as_deref(), Some("1:3"));
    assert_eq!(events[0].data, "{\"a\":1}");
    assert_eq!(events[1].event.as_deref(), Some("snapshot-required"));
    assert_eq!(events[1].data, "x");
    assert!(!decoder.has_buffered_data());
}

#[test]
fn incomplete_trailing_event_is_not_dispatched_until_blank_line() {
    let mut decoder = SseDecoder::new();
    // No terminating blank line yet -> nothing dispatched.
    assert!(decoder.feed("event: berry-event\ndata: partial").is_empty());
    assert!(decoder.has_buffered_data());
    // Finishing the line + blank line dispatches the event.
    let events = decoder.feed("\n\n");
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].data, "partial");
    assert!(!decoder.has_buffered_data());
}

#[test]
fn event_without_data_is_aborted_and_resets_fields() {
    let mut decoder = SseDecoder::new();
    // `event` + `id` but no data -> spec says abort dispatch and reset.
    assert!(decoder.feed("event: ghost\nid: 9\n\n").is_empty());
    // The following block must not inherit the aborted event name or id.
    let events = decoder.feed("data: real\n\n");
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].event, None);
    assert_eq!(events[0].id, None);
    assert_eq!(events[0].data, "real");
}

#[test]
fn empty_data_field_dispatches_empty_data() {
    let events = decode_sse("event: berry-event\ndata:\n\n");
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].data, "");
    assert_eq!(events[0].event.as_deref(), Some("berry-event"));
}

#[test]
fn realistic_stream_roundtrip_through_serde() {
    let payload = serde_json::json!({
        "eventId": "evt_9",
        "sessionId": "sess_1",
        "epoch": 1,
        "seq": 9,
        "payload": {"type": "notice", "title": "hello"}
    });
    let input = format!(": keepalive\nevent: berry-event\nid: 1:9\ndata: {payload}\n\n");
    let events = decode_sse(&input);
    assert_eq!(events.len(), 1);
    let value: serde_json::Value = serde_json::from_str(&events[0].data).unwrap();
    assert_eq!(value["eventId"], "evt_9");
    let back: SseEvent = serde_json::from_value(serde_json::to_value(&events[0]).unwrap()).unwrap();
    assert_eq!(back, events[0]);
}
