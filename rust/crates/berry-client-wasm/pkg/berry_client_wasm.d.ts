/* tslint:disable */
/* eslint-disable */

/**
 * Web handle over the shared client core (transport, reconnect, subscriptions,
 * outbox and state in one object).
 */
export class BerryClientWasm {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Apply one `BerryEvent` JSON object; resolves with the `StateChange[]`.
     */
    applyEventJson(event_json: string): Promise<any>;
    cancelQueued(session_id: string, client_message_id: string): Promise<any>;
    cancel(session_id: string, reason?: string | null): Promise<any>;
    clearListener(): void;
    /**
     * Like [`connectWsWithReconnect`](#method.connect_ws_with_reconnect) but a
     * failed first attempt does not reject: the supervisor keeps retrying with
     * backoff and progress arrives as `disconnected` / `connected` notifications.
     */
    connectWsPersistent(): Promise<any>;
    /**
     * Connect the WebSocket and keep it alive (reconnect + heartbeat +
     * automatic re-subscribe of every subscribed session).
     */
    connectWsWithReconnect(): Promise<any>;
    /**
     * Connect the WebSocket once (no automatic reconnect).
     */
    connectWs(): Promise<any>;
    createSession(request_json: string): Promise<any>;
    disconnectWs(): Promise<any>;
    /**
     * Fetch the hub snapshot for a session (`RemoteSnapshot` JSON).
     */
    fetchSnapshot(session_id: string, limit?: number | null): Promise<any>;
    forkSession(session_id: string, upto_seq?: number | null, tag?: string | null, new_id?: string | null): Promise<any>;
    getQueue(session_id: string): Promise<any>;
    getSession(id: string): Promise<any>;
    goalCommand(session_id: string, request_json: string): Promise<any>;
    health(): Promise<any>;
    listEvents(id: string, after_json?: string | null, limit?: number | null): Promise<any>;
    listMachines(namespace?: string | null): Promise<any>;
    listModels(agent?: string | null): Promise<any>;
    /**
     * `GET /api/v1/sessions` with filters and conditional ETag read
     * (`SessionListQuery` JSON → `SessionListPage` JSON).
     */
    listSessionsFiltered(query_json: string): Promise<any>;
    listSessions(namespace?: string | null, limit?: number | null): Promise<any>;
    loadPersistedState(): Promise<any>;
    /**
     * Create a client from a `BerryClientConfig` JSON object
     * (`{httpUrl, wsUrl, clientToken?, clientVersion?, reconnectBaseDelayMs?,
     * wsPingIntervalMs?}`). No persistent storage.
     */
    constructor(config_json: string);
    openSession(session_id: string, after_json?: string | null): Promise<any>;
    /**
     * The failed-prompt outbox as JSON (`OutboxEntry[]`).
     */
    outboxJson(): string;
    patchSession(id: string, patch_json: string): Promise<any>;
    /**
     * Replay missed events from REST (returns a `ReplayReport` JSON).
     */
    replaySession(session_id: string, after_json?: string | null, max_pages?: number | null): Promise<any>;
    respondPermission(session_id: string, request_id: string, option_id?: string | null, payload_json?: string | null, command_id?: string | null): Promise<any>;
    respondPlan(session_id: string, request_json: string): Promise<any>;
    respondQuestion(session_id: string, request_id: string, answers_json?: string | null, command_id?: string | null): Promise<any>;
    retryOutbox(): Promise<any>;
    retryPrompt(client_message_id: string): Promise<any>;
    rewindSession(session_id: string, to_seq: number): Promise<any>;
    savePersistedState(): Promise<any>;
    searchSessionMessages(session_id: string, q: string, limit?: number | null): Promise<any>;
    search(q: string, limit?: number | null, session_id?: string | null): Promise<any>;
    /**
     * [`sendPrompt`](#method.send_prompt) with a caller-chosen `commandId`
     * and optional attachments (`AttachmentRef[]` JSON).
     */
    sendPromptWith(session_id: string, prompt: string, client_message_id?: string | null, command_id?: string | null, attachments_json?: string | null): Promise<any>;
    sendPrompt(session_id: string, prompt: string, client_message_id?: string | null): Promise<any>;
    /**
     * Synchronous best-effort view (`SessionView` JSON), for the shell's
     * render-time reads; `null` when the session is unknown.
     */
    sessionViewJsonSync(session_id: string): string | undefined;
    /**
     * One session's view JSON (`SessionView`), or `null` when unknown.
     */
    sessionViewJson(session_id: string): Promise<any>;
    /**
     * Register the notification listener: `callback(kind, payloadJson)`.
     * Kinds: `state_changes` (payload = `StateChange[]`), `hub_frame`,
     * `connected`, `disconnected`, `error` (payload = the notification JSON).
     */
    setListener(callback: Function): void;
    setSessionMode(session_id: string, request_json: string): Promise<any>;
    /**
     * Tell the hub whether the page is on screen (`client.visibility`).
     */
    setVisibility(visible: boolean): Promise<any>;
    shutdown(): Promise<any>;
    /**
     * Synchronous best-effort full snapshot (`ClientSnapshot` JSON).
     */
    snapshotJsonSync(): string | undefined;
    /**
     * Full UI snapshot JSON (`ClientSnapshot`: connection + every known
     * session's view).
     */
    snapshotJson(): Promise<any>;
    steerQueued(session_id: string, client_message_id: string): Promise<any>;
    /**
     * Subscribe to `hub.sessions.changed` / `hub.bots.changed` for the
     * list scope (`scope: "namespace"`; `None` = caller's own / all for admins).
     */
    subscribeNamespace(namespace?: string | null): Promise<any>;
    /**
     * REST snapshot → local state with an explicit `limit`; resolves with
     * the `SnapshotSyncOutcome` JSON (`{session, cursor, recentEvents, state,
     * changes, applied}`).
     */
    syncFromSnapshotOutcome(session_id: string, limit?: number | null): Promise<any>;
    /**
     * REST snapshot → local state (returns the number of recent events
     * applied).
     */
    syncFromSnapshot(session_id: string): Promise<any>;
    /**
     * Leave the list scope subscription.
     */
    unsubscribeNamespace(): Promise<any>;
    usageSummary(session_id?: string | null, from_ms?: number | null, to_ms?: number | null, namespace?: string | null): Promise<any>;
    /**
     * Create a client backed by the page's `localStorage` under `prefix`
     * (whole state, outbox and per-session state survive a reload).
     */
    static withLocalStorage(config_json: string, prefix: string): BerryClientWasm;
    wsPing(): Promise<any>;
    wsSendNotification(method: string, params_json: string): Promise<any>;
    wsSubscribe(session_id: string, after_json?: string | null): Promise<any>;
    wsUnsubscribe(session_id: string): Promise<any>;
}

/**
 * Web handle over the Berry Core state machine.
 *
 * `new BerryCoreWasm()` creates an empty state. Feed it hub frames with
 * `ingestHubFrameJson(frameJson)` or events directly with
 * `applyEventJson(eventJson)`; both return a JSON array of
 * `StateChange`. Call `setListener(cb)` to receive
 * `(kind, payloadJson)` notifications on every change.
 */
export class BerryCoreWasm {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Append (or update) an optimistic locally-known user message in the
     * session timeline and return the `StateChange[]` JSON (`"[]"` when
     * no change). Pass the same `local_id` (`clientMessageId`) sent to
     * `POST /api/v1/sessions/{id}/prompt` so a later `prompt.queued`
     * event dedupes/updates the same row. When `local_id` is omitted/null
     * a client-only `local-<ms>-<n>` id is generated.
     */
    appendLocalUserMessage(session_id: string, text: string, local_id?: string | null): string;
    /**
     * Deserialize a `BerryEvent` JSON object, apply it and return the
     * resulting `StateChange[]` JSON (or `"[]"`).
     */
    applyEventJson(event_json: string): string;
    /**
     * Apply a REST snapshot response (`GET /api/v1/sessions/{id}/snapshot`:
     * `{session, cursor, recentEvents, state?}`) in one atomic call.
     *
     * Resets the session's derived state, replays `recentEvents`, overlays
     * `state` when present (older hubs may omit it; mode is then seeded
     * from the session DTO's `permissionMode`/`interactionMode`), seats the
     * title and cursor/epoch/lastSeq, and returns the ordered
     * `StateChange[]` JSON. Throws (without touching state) when the JSON
     * is invalid or `snapshot.session.id` does not match `session_id`.
     */
    applyRemoteSnapshotJson(session_id: string, snapshot_json: string): string;
    /**
     * Apply an authoritative `SessionSnapshot` JSON for `session_id`.
     * Errors when the JSON is invalid or the embedded `sessionId` does
     * not match `session_id`.
     */
    applySnapshotJson(session_id: string, snapshot_json: string): string;
    /**
     * Apply a hub snapshot `state` projection JSON (the `state` field of
     * `GET /api/v1/sessions/{id}/snapshot`) onto `session_id`. Timeline
     * state already fed from `recentEvents` is preserved; derived fields
     * (mode/goal/plan/workflows/background/subagents/...) are replaced by
     * the projection.
     */
    applySnapshotStateJson(session_id: string, state_json: string): string;
    /**
     * Remove the listener callback.
     */
    clearListener(): void;
    /**
     * Flag a session as needing resync. Returns the `StateChange[]` JSON.
     */
    handleSnapshotRequired(session_id: string, reason: string): string;
    /**
     * Ingest a raw hub WebSocket frame JSON string. Handles `hub.event`,
     * `hub.snapshot-required` and `hub.event-gap`; other frames return
     * `"[]"`.
     */
    ingestHubFrameJson(frame_json: string): string;
    /**
     * Create an empty core handle.
     */
    constructor();
    /**
     * Clear derived state for a session and mark it for resync.
     * `reason` defaults to `"manual_resync"`.
     */
    resetSessionForResync(session_id: string, reason?: string | null): string;
    /**
     * One session's `SessionView` JSON, or `null`/`undefined` when unknown.
     */
    sessionViewJson(session_id: string): string | undefined;
    /**
     * Replace the connection state from a `ConnectionState` JSON object
     * (camelCase `{status, hubVersion?, protocolVersion?, apiVersion?,
     * lastError?, lastConnectedAt?, reconnectAttempt?}`). Returns the
     * stored `ConnectionState` JSON and emits a `"connection"`
     * notification when the state changed. Throws (without touching
     * state) on invalid JSON.
     */
    setConnectionJson(connection_json: string): string;
    /**
     * Register a listener callback `cb(kind: string, payloadJson: string)`.
     * Emitted kinds: `"state_changes"` (JSON array of `StateChange`,
     * fired only when a call produced non-empty changes) and
     * `"connection"` (updated `ConnectionState` JSON, fired by
     * `setConnectionJson` when the connection state changed). Passing
     * `null`/`undefined` clears it.
     */
    setListener(listener?: Function | null): void;
    /**
     * Full `ClientSnapshot` JSON (`{connection, sessions}`).
     */
    snapshotJson(): string;
}

/**
 * The hub's `read` acknowledgement transition: `{state, changed}`.
 */
export function ackReadStateJson(current_json: string, read_revision: number, expected_version?: number | null): string;

/**
 * Berry API version (`berry-protocol::API_VERSION`).
 */
export function apiVersion(): number;

/**
 * `attachedJobClaim` for a bare job row.
 */
export function attachedJobClaimJson(job_json: string, now?: number | null): string | undefined;

/**
 * The In progress buckets (`jobs` / `working` / `pending`) as JSON id arrays.
 */
export function bucketRunningSessionsJson(rows_json: string, mode: string, now: number): string;

/**
 * Core crate version string.
 */
export function coreVersion(): string;

/**
 * Row ids kept by `deduplicateSessionsByAgentId` (K1-2).
 */
export function deduplicateSessionsJson(rows_json: string, selected?: string | null): string;

/**
 * Row ids kept by `filterSessionsForListStatus`.
 */
export function filterSessionsStatusJson(rows_json: string, status: string, selected?: string | null): string;

/**
 * Row ids kept by `filterWorkingSessionsOnly`.
 */
export function filterWorkingSessionsJson(rows_json: string, selected?: string | null): string;

/**
 * Machine groups (in order) from directory groups as JSON.
 */
export function groupSessionMachinesJson(groups_json: string): string;

/**
 * Directory groups (`{key, directory, machineId, sessionIds, ...}`) as JSON.
 */
export function groupSessionsJson(rows_json: string, sort: string, active_first: boolean, archiving_json: string, reopening_json: string): string;

/**
 * Merge an authoritative read state into the held one (highest version wins).
 */
export function mergeReadStateJson(current_json: string | null | undefined, incoming_json: string): string;

/**
 * Row ids kept by `prepareSidebarSessions`.
 */
export function prepareSidebarSessionsJson(rows_json: string, selected?: string | null): string;

/**
 * Berry protocol version (`berry-protocol::PROTOCOL_VERSION`).
 */
export function protocolVersion(): number;

/**
 * What to do after a conflict (409) carrying the authoritative state:
 * `null` drops the intent, otherwise `{intent, attempts}`.
 */
export function readIntentAfterConflictJson(rejected_json: string, authoritative_json: string, restore_json: string | null | undefined, attempts: number): string | undefined;

/**
 * The state a page shows: authoritative state + a queued intent applied.
 */
export function readStateEffectiveJson(server_json: string, pending_json?: string | null): string;

/**
 * A queued read-state intent rebased on an acknowledged state of an
 * in-flight request.
 */
export function rebaseQueuedReadIntentJson(queued_json: string, in_flight_json: string, response_json: string): string;

/**
 * `{unread, attention}` for one session summary (K1-1/K1-2).
 */
export function sessionAttentionJson(summary_json: string, last_seen_at: number, manual_unread_given: boolean, manual_unread_at: number | null | undefined, tail_followed: boolean): string;

/**
 * A row's duplicate key (`null` when it has none).
 */
export function sessionDedupKeyJson(row_json: string): string | undefined;

/**
 * Every "in progress" flag of a row at `now`.
 */
export function sessionInProgressJson(summary_json: string, now: number): string;

/**
 * Whether the row is an inactive empty draft stub.
 */
export function sessionIsStubJson(row_json: string): boolean;

/**
 * The row's job verdict (`live` / `stale` / `none` / null without a clock).
 */
export function sessionJobStateJson(summary_json: string, now?: number | null): string | undefined;

/**
 * Session-list search relevance index (`{matchedIds, scores}`) as JSON.
 */
export function sessionSearchIndexJson(rows_json: string, query: string): string;

/**
 * Whether a row matches a search query (`sessionMatchesQuery`).
 */
export function sessionSearchMatchesJson(row_json: string, query: string): boolean;

/**
 * Whether the sidebar shows the row.
 */
export function sessionShouldShowJson(row_json: string, selected?: string | null): boolean;

/**
 * Shared list ordering over a session row JSON array (K1-1/K1-2).
 */
export function sortSessionsJson(sessions_json: string, mode: string, active_first: boolean): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_berryclientwasm_free: (a: number, b: number) => void;
    readonly __wbg_berrycorewasm_free: (a: number, b: number) => void;
    readonly ackReadStateJson: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly apiVersion: () => number;
    readonly attachedJobClaimJson: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly berryclientwasm_applyEventJson: (a: number, b: number, c: number) => any;
    readonly berryclientwasm_cancel: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly berryclientwasm_cancelQueued: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly berryclientwasm_clearListener: (a: number) => void;
    readonly berryclientwasm_connectWs: (a: number) => any;
    readonly berryclientwasm_connectWsPersistent: (a: number) => any;
    readonly berryclientwasm_connectWsWithReconnect: (a: number) => any;
    readonly berryclientwasm_createSession: (a: number, b: number, c: number) => any;
    readonly berryclientwasm_disconnectWs: (a: number) => any;
    readonly berryclientwasm_fetchSnapshot: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly berryclientwasm_forkSession: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => any;
    readonly berryclientwasm_getQueue: (a: number, b: number, c: number) => any;
    readonly berryclientwasm_getSession: (a: number, b: number, c: number) => any;
    readonly berryclientwasm_goalCommand: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly berryclientwasm_health: (a: number) => any;
    readonly berryclientwasm_listEvents: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => any;
    readonly berryclientwasm_listMachines: (a: number, b: number, c: number) => any;
    readonly berryclientwasm_listModels: (a: number, b: number, c: number) => any;
    readonly berryclientwasm_listSessions: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly berryclientwasm_listSessionsFiltered: (a: number, b: number, c: number) => any;
    readonly berryclientwasm_loadPersistedState: (a: number) => any;
    readonly berryclientwasm_new: (a: number, b: number) => [number, number, number];
    readonly berryclientwasm_openSession: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly berryclientwasm_outboxJson: (a: number) => [number, number, number, number];
    readonly berryclientwasm_patchSession: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly berryclientwasm_replaySession: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => any;
    readonly berryclientwasm_respondPermission: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => any;
    readonly berryclientwasm_respondPlan: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly berryclientwasm_respondQuestion: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => any;
    readonly berryclientwasm_retryOutbox: (a: number) => any;
    readonly berryclientwasm_retryPrompt: (a: number, b: number, c: number) => any;
    readonly berryclientwasm_rewindSession: (a: number, b: number, c: number, d: number) => any;
    readonly berryclientwasm_savePersistedState: (a: number) => any;
    readonly berryclientwasm_search: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => any;
    readonly berryclientwasm_searchSessionMessages: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => any;
    readonly berryclientwasm_sendPrompt: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => any;
    readonly berryclientwasm_sendPromptWith: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => any;
    readonly berryclientwasm_sessionViewJson: (a: number, b: number, c: number) => any;
    readonly berryclientwasm_sessionViewJsonSync: (a: number, b: number, c: number) => [number, number, number, number];
    readonly berryclientwasm_setListener: (a: number, b: any) => void;
    readonly berryclientwasm_setSessionMode: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly berryclientwasm_setVisibility: (a: number, b: number) => any;
    readonly berryclientwasm_shutdown: (a: number) => any;
    readonly berryclientwasm_snapshotJson: (a: number) => any;
    readonly berryclientwasm_snapshotJsonSync: (a: number) => [number, number, number, number];
    readonly berryclientwasm_steerQueued: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly berryclientwasm_subscribeNamespace: (a: number, b: number, c: number) => any;
    readonly berryclientwasm_syncFromSnapshot: (a: number, b: number, c: number) => any;
    readonly berryclientwasm_syncFromSnapshotOutcome: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly berryclientwasm_unsubscribeNamespace: (a: number) => any;
    readonly berryclientwasm_usageSummary: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => any;
    readonly berryclientwasm_withLocalStorage: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly berryclientwasm_wsPing: (a: number) => any;
    readonly berryclientwasm_wsSendNotification: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly berryclientwasm_wsSubscribe: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly berryclientwasm_wsUnsubscribe: (a: number, b: number, c: number) => any;
    readonly berrycorewasm_appendLocalUserMessage: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly berrycorewasm_applyEventJson: (a: number, b: number, c: number) => [number, number, number, number];
    readonly berrycorewasm_applyRemoteSnapshotJson: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly berrycorewasm_applySnapshotJson: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly berrycorewasm_applySnapshotStateJson: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly berrycorewasm_clearListener: (a: number) => void;
    readonly berrycorewasm_handleSnapshotRequired: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly berrycorewasm_ingestHubFrameJson: (a: number, b: number, c: number) => [number, number, number, number];
    readonly berrycorewasm_new: () => number;
    readonly berrycorewasm_resetSessionForResync: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly berrycorewasm_sessionViewJson: (a: number, b: number, c: number) => [number, number];
    readonly berrycorewasm_setConnectionJson: (a: number, b: number, c: number) => [number, number, number, number];
    readonly berrycorewasm_setListener: (a: number, b: number) => void;
    readonly berrycorewasm_snapshotJson: (a: number) => [number, number];
    readonly bucketRunningSessionsJson: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly coreVersion: () => [number, number];
    readonly deduplicateSessionsJson: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly filterSessionsStatusJson: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly filterWorkingSessionsJson: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly groupSessionMachinesJson: (a: number, b: number) => [number, number, number, number];
    readonly groupSessionsJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number, number];
    readonly mergeReadStateJson: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly prepareSidebarSessionsJson: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly protocolVersion: () => number;
    readonly readIntentAfterConflictJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly readStateEffectiveJson: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly rebaseQueuedReadIntentJson: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly sessionAttentionJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly sessionDedupKeyJson: (a: number, b: number) => [number, number, number, number];
    readonly sessionInProgressJson: (a: number, b: number, c: number) => [number, number, number, number];
    readonly sessionIsStubJson: (a: number, b: number) => [number, number, number];
    readonly sessionJobStateJson: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly sessionSearchIndexJson: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly sessionSearchMatchesJson: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly sessionShouldShowJson: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly sortSessionsJson: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasm_bindgen_4323fe50e902b602___convert__closures_____invoke___js_sys_2ea6a52044f401c4___Function_fn_wasm_bindgen_4323fe50e902b602___JsValue_____wasm_bindgen_4323fe50e902b602___sys__Undefined___js_sys_2ea6a52044f401c4___Function_fn_wasm_bindgen_4323fe50e902b602___JsValue_____wasm_bindgen_4323fe50e902b602___sys__Undefined_______true_: (a: number, b: number, c: any, d: any) => void;
    readonly wasm_bindgen_4323fe50e902b602___convert__closures_____invoke___wasm_bindgen_4323fe50e902b602___JsValue__core_7d5f0a2ba6a62c33___result__Result_____wasm_bindgen_4323fe50e902b602___JsError___true_: (a: number, b: number, c: any) => [number, number];
    readonly wasm_bindgen_4323fe50e902b602___convert__closures_____invoke___web_sys_8872e7db6f8a7d12___features__gen_CloseEvent__CloseEvent______true_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_4323fe50e902b602___convert__closures_____invoke___web_sys_8872e7db6f8a7d12___features__gen_CloseEvent__CloseEvent______true__99: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_4323fe50e902b602___convert__closures_____invoke___web_sys_8872e7db6f8a7d12___features__gen_Event__Event______true_: (a: number, b: number, c: any) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_destroy_closure: (a: number, b: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
