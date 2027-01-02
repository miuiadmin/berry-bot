//! `2.2-W1-01` cross-layer reducer parity: the same 78-event-type trace must
//! fold to the exact same shared projection in berry-domain, berry-store,
//! berry-client-kernel and berry-client-wasm, and unknown events must be safe
//! no-ops.

use berry_client_kernel::{ClientState, apply_event};
use berry_client_wasm::BerryCore;
use berry_store::SessionStateProjection;
use berry_testkit::{ALL_EVENTS_SESSION_ID, all_events_trace};
use serde_json::Value;

fn store_projection_json(trace: &[berry_protocol::BerryEvent]) -> Value {
    let projection = SessionStateProjection::rebuild_from_events(trace.iter());
    serde_json::to_value(&projection).expect("store projection serializes")
}

#[test]
fn store_client_wasm_cross_replay_all_event_types_is_zero_diff() {
    let trace = all_events_trace();
    let domain_projection = berry_domain::SessionProjection::rebuild_from_events(trace.iter());
    let store_json = store_projection_json(&trace);
    assert_eq!(
        serde_json::to_value(&domain_projection).expect("domain projection serializes"),
        store_json,
        "domain and store must share one projection result"
    );

    // Client-core: apply the same sequence and compare its embedded shared
    // projection + full SessionView.
    let mut state = ClientState::default();
    for event in &trace {
        apply_event(&mut state, event);
    }
    let session = state
        .session(ALL_EVENTS_SESSION_ID)
        .expect("client session exists");
    assert!(session.projection_ready);
    let client_projection = serde_json::to_value(&session.projection).unwrap();
    assert_eq!(
        client_projection, store_json,
        "client-core projection must equal store projection (0 diff)"
    );
    let client_view = serde_json::to_value(session.to_view()).unwrap();

    // Wasm: replay through the JS-facing raw JSON path; compare projection
    // and the JSON view the web shell actually consumes.
    let mut core = BerryCore::new();
    for event in &trace {
        let event_json = serde_json::to_string(event).expect("event serializes");
        core.apply_event_json(&event_json)
            .expect("wasm core accepts every event type");
    }
    let wasm_state = core.state();
    let wasm_session = wasm_state
        .session(ALL_EVENTS_SESSION_ID)
        .expect("wasm session exists");
    assert_eq!(
        serde_json::to_value(&wasm_session.projection).unwrap(),
        store_json,
        "wasm projection must equal store projection (0 diff)"
    );
    let wasm_view: Value = serde_json::from_str(
        &core
            .session_view_json(ALL_EVENTS_SESSION_ID)
            .expect("wasm session view exists"),
    )
    .unwrap();
    assert_eq!(
        wasm_view, client_view,
        "wasm JSON view must equal client-core SessionView (0 diff)"
    );
}

#[test]
fn unknown_event_type_is_safely_ignored_across_all_layers() {
    let mut trace = all_events_trace();
    let unknown = trace.pop().expect("trace ends with the unknown event");
    assert_eq!(unknown.payload.type_name(), "unknown");
    let before_store = store_projection_json(&trace);

    let mut store = SessionStateProjection::rebuild_from_events(trace.iter());
    store.apply_event(&unknown);
    assert_eq!(
        serde_json::to_value(&store).unwrap(),
        before_store,
        "store fold must ignore an unknown payload"
    );

    let mut state = ClientState::default();
    for event in &trace {
        apply_event(&mut state, event);
    }
    let before_client =
        serde_json::to_value(&state.session(ALL_EVENTS_SESSION_ID).unwrap().projection).unwrap();
    let changes = apply_event(&mut state, &unknown);
    assert!(changes.is_empty(), "unknown event produces no StateChange");
    let session = state.session(ALL_EVENTS_SESSION_ID).unwrap();
    assert_eq!(
        serde_json::to_value(&session.projection).unwrap(),
        before_client
    );
    assert_eq!(
        session.last_seq,
        unknown.seq.unwrap(),
        "cursor still advances past an unknown event"
    );

    let mut core = BerryCore::new();
    for event in &trace {
        core.apply_event_json(&serde_json::to_string(event).unwrap())
            .unwrap();
    }
    let before_wasm_projection = serde_json::to_value(
        &core
            .state()
            .session(ALL_EVENTS_SESSION_ID)
            .unwrap()
            .projection,
    )
    .unwrap();
    let changes_json = core
        .apply_event_json(&serde_json::to_string(&unknown).unwrap())
        .unwrap();
    assert_eq!(changes_json, "[]");
    let wasm_session = core.state().session(ALL_EVENTS_SESSION_ID).unwrap();
    assert_eq!(
        serde_json::to_value(&wasm_session.projection).unwrap(),
        before_wasm_projection,
        "unknown event must leave the projection unchanged"
    );
    assert_eq!(wasm_session.last_seq, unknown.seq.unwrap());
}
