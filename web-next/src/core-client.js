// src/core-client.js — Berry Core (wasm) + Berry Protocol v1 transport glue.
//
// Division of labour (M2):
//   * wasm `BerryCoreWasm` owns the pure state machine: events -> SessionView /
//     ClientSnapshot (all derived client state lives in the Rust core).
//   * this module owns the browser transport:
//       - REST (same-origin, proxied by serve.ts to the hub):
//         snapshot / messages / prompt / permission response / cancel
//       - WebSocket to the hub (`/ws/v1/client?token=...`): client.hello,
//         client.subscribe, raw hub frame ingest into the core, reconnect +
//         automatic resync.
//
// Snapshot note: `GET /api/v1/sessions/{id}/snapshot` returns
// `{ session, cursor, recentEvents, state? }` — NOT the derived `SessionSnapshot`
// shape that `applySnapshotJson` expects. So this client feeds every
// `recentEvents[i]` into `applyEventJson(eventJson)` one by one, overlays the
// folded `state` projection (B6h: goal/plan/mode/workflows/background/subagents/
// turns/usage/errors/notices/compactions/prompts/tools/artifacts) via
// `applySnapshotStateJson(sessionId, state)` — the timeline (`messages`,
// `streams`) derived from `recentEvents` is preserved — and uses the REST
// `cursor` as the authoritative subscription cursor. Hubs without `state`
// simply skip the overlay.
//
// The hub does not send CORS headers, so all REST calls go to same-origin
// `/api/v1/...` paths (relayed by serve.ts). The WebSocket connects directly
// to the hub (WS is not subject to CORS), with the client token either as
// `?token=` (used by the hub handshake) and inside `client.hello`.

import init, {
  BerryCoreWasm,
  protocolVersion,
  apiVersion,
  coreVersion,
} from "/pkg/berry_client_wasm.js";

// ---------------------------------------------------------------------------
// REST helpers (same-origin)
// ---------------------------------------------------------------------------

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message || code || `HTTP ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export function formatApiError(err) {
  if (err instanceof ApiError) {
    return `${err.status} ${err.code}: ${err.message}`;
  }
  return err && err.message ? String(err.message) : String(err);
}

/**
 * Fetch JSON from the same-origin proxy (`/api/*`, `/health`).
 * Throws `ApiError` carrying the hub's `{error:{code,message}}` shape.
 */
export async function apiFetch(path, { method = "GET", body, token } = {}) {
  const headers = { accept: "application/json" };
  if (token) headers["authorization"] = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  let res;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    });
  } catch (err) {
    throw new ApiError(0, "network_error", `无法连接同源代理 (${path}): ${err?.message ?? err}`);
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      /* non-JSON body (e.g. proxy 502 text) */
    }
  }
  if (!res.ok) {
    const e = (data && typeof data === "object" && data.error) || {};
    throw new ApiError(res.status, e.code || `http_${res.status}`, e.message || text || res.statusText);
  }
  return data;
}

function safeParseArray(json) {
  try {
    const parsed = JSON.parse(json || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Attach the current `?token=` to a WS URL (mirrors
 * berry-client-core::frame::ws_url_with_token). An existing `token=` query
 * param is REPLACED so switching identity (account login/logout, token mode)
 * always connects with the currently effective token instead of a stale one
 * baked into the URL.
 */
export function wsUrlWithToken(wsUrl, token) {
  if (!wsUrl || !token) return wsUrl;
  if (/[?&]token=/.test(wsUrl)) {
    return wsUrl.replace(/([?&]token=)[^&]*/, `$1${encodeURIComponent(token)}`);
  }
  return `${wsUrl}${wsUrl.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`;
}

const RECONNECT_DELAY_MS = 2000;

// ---------------------------------------------------------------------------
// CoreClient
// ---------------------------------------------------------------------------

export class CoreClient {
  /**
   * @param {object} opts
   * @param {(changes:any[])=>void} [opts.onChange] called whenever core state changed
   * @param {(info:object)=>void} [opts.onStatus] called whenever WS status/detail changed
   */
  constructor({ onChange, onStatus } = {}) {
    this.onChange = typeof onChange === "function" ? onChange : () => {};
    this.onStatus = typeof onStatus === "function" ? onStatus : () => {};

    this.core = null;
    this.wasmInfo = { protocolVersion: 1, apiVersion: 1, coreVersion: "?" };

    // current session
    this.sessionId = null;
    this.sessionMeta = null; // SessionDto from REST snapshot (id, title, machineId, ...)
    this.restMessages = []; // GET /api/v1/sessions/{id}/messages rows
    this.lastCursor = null; // {epoch, seq} — authoritative cursor used for `client.subscribe.after`

    // websocket
    this.wsUrl = "ws://127.0.0.1:8787/ws/v1/client";
    this.token = "";
    this.ws = null;
    this.wsGen = 0;
    this.wsState = "idle"; // idle | connecting | connected | reconnecting | disconnected | error
    this.detail = "";
    this.welcome = null; // HubWelcome {hubVersion, protocolVersion, apiVersion, ...}
    this._wantConnected = false;
    this._needsReconnectResync = false;
    this._pendingHelloId = null;
    this._idCounter = 0;
    this.reconnectTimer = null;
    this.reconnectDelayMs = RECONNECT_DELAY_MS;

    // resync coordination
    this.resyncInFlight = false;
    this.resyncQueued = false;
    this._queuedReason = null;
    this._pendingFrames = []; // hub.event texts buffered while a resync / snapshot load is in flight
    this._bufferingSnapshot = false;
    this.resyncState = {
      inFlight: false,
      pendingReason: null,
      lastReason: null,
      lastCompletedAt: null,
      lastError: null,
      count: 0,
    };

    this.lastError = null; // last transport/core error (display only)

    this._bootPromise = null;
  }

  /** Initialize the wasm module and the BerryCoreWasm state handle. Idempotent. */
  async init() {
    if (this.core) return;
    if (this._bootPromise) return this._bootPromise;
    this._bootPromise = (async () => {
      await init(); // fetches /pkg/berry_client_wasm_bg.wasm (application/wasm)
      this.wasmInfo = {
        protocolVersion: protocolVersion(),
        apiVersion: apiVersion(),
        coreVersion: coreVersion(),
      };
      this.core = new BerryCoreWasm();
      this.core.setListener((kind, payloadJson) => {
        // IMPORTANT: never call back into the same BerryCoreWasm instance from
        // this callback — wasm-bindgen holds `&mut self` on the Rust side while
        // the listener runs, so any re-entrant method call would throw. Defer
        // to a microtask; the UI reads views lazily on the next render.
        queueMicrotask(() => this._handleCoreListener(kind, payloadJson));
      });
    })();
    return this._bootPromise;
  }

  _handleCoreListener(kind, payloadJson) {
    if (kind !== "state_changes") return;
    this.onChange(safeParseArray(payloadJson));
  }

  // ----- connection configuration -----------------------------------------

  configure({ wsUrl, token } = {}) {
    if (typeof wsUrl === "string") this.wsUrl = wsUrl.trim();
    if (typeof token === "string") this.token = token.trim();
  }

  /**
   * Force a new WebSocket connection. When a session is open this also
   * re-fetches its snapshot after the welcome (same path as reconnect).
   */
  connectNow() {
    if (!this.core) throw new Error("CoreClient.init() must be awaited first");
    this._wantConnected = true;
    this._clearReconnectTimer();
    this._needsReconnectResync = Boolean(this.sessionId);
    this._closeSocket();
    this._connect();
  }

  /** Stop reconnecting and close the socket. */
  disconnect() {
    this._wantConnected = false;
    this._clearReconnectTimer();
    this._closeSocket();
    this.wsGen++;
    this._setStatus("disconnected", "已断开连接");
  }

  /**
   * Drop the currently open session and all per-session transport state
   * (cursor, REST messages, buffered frames). Used on logout / identity
   * switch so the next identity never resyncs or resubscribes a session it
   * may not own. Core-derived per-session views are cleared lazily by
   * `openSession` (it resets a session the core already knows).
   */
  clearSession() {
    if (this.sessionId && this._isWelcomed()) {
      this._send({
        id: this._nextId("unsub"),
        method: "client.unsubscribe",
        params: { sessionId: this.sessionId },
      });
    }
    this.sessionId = null;
    this.sessionMeta = null;
    this.restMessages = [];
    this.lastCursor = null;
    this.lastError = null;
    this._pendingFrames = [];
    this._bufferingSnapshot = false;
    this.resyncQueued = false;
    this._queuedReason = null;
    this._needsReconnectResync = false;
    this.resyncState.pendingReason = null;
    this.resyncState.lastError = null;
  }

  _nextId(prefix) {
    this._idCounter += 1;
    return `${prefix}-${Date.now().toString(36)}-${this._idCounter}`;
  }

  _setStatus(state, detail) {
    if (this.wsState === state && this.detail === detail) return;
    this.wsState = state;
    this.detail = detail || "";
    this.onStatus(this.getConnectionInfo());
  }

  _clearReconnectTimer() {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  _scheduleReconnect() {
    if (this.reconnectTimer !== null) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this._wantConnected) return;
      this._connect();
    }, this.reconnectDelayMs);
  }

  _closeSocket() {
    this.wsGen += 1; // invalidate handlers of the old socket
    const ws = this.ws;
    this.ws = null;
    this.welcome = null;
    this._pendingHelloId = null;
    if (ws) {
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        ws.close();
      } catch {
        /* ignore */
      }
    }
  }

  _isWelcomed() {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN && this.welcome);
  }

  _send(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch (err) {
      this.lastError = `WS send 失败: ${err?.message ?? err}`;
      return false;
    }
  }

  _connect() {
    if (!this._wantConnected) return;
    if (!this.core) return;
    if (!this.token) {
      this._setStatus("error", "缺少 client token，无法连接 hub（在顶部输入并点「连接 / 重连」）");
      return;
    }
    if (!this.wsUrl) {
      this._setStatus("error", "缺少 hub WS URL");
      return;
    }
    const existing = this.ws;
    if (existing && (existing.readyState === WebSocket.OPEN || existing.readyState === WebSocket.CONNECTING)) {
      // Already connecting / connected: web welcome handler drives subscribe.
      if (this._isWelcomed() && this.sessionId) {
        this._sendSubscribe(this.sessionId, this.lastCursor);
      }
      return;
    }

    const gen = ++this.wsGen;
    let ws;
    try {
      ws = new WebSocket(wsUrlWithToken(this.wsUrl, this.token));
    } catch (err) {
      this._setStatus("error", `WebSocket 创建失败: ${err?.message ?? err}`);
      this._needsReconnectResync = Boolean(this.sessionId);
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;
    this._setStatus("connecting", `正在连接 ${this.wsUrl} …`);

    ws.onopen = () => {
      if (gen !== this.wsGen) return;
      this._sendHello();
    };
    ws.onmessage = (ev) => {
      if (gen !== this.wsGen) return;
      if (typeof ev.data !== "string") return; // hub sends JSON text frames only
      this._handleWsText(ev.data);
    };
    ws.onerror = () => {
      if (gen !== this.wsGen) return;
      // Browsers do not expose the HTTP status of a failed WS handshake; the
      // close handler follows and drives the reconnect loop.
      this.lastError = "WebSocket 连接错误（client token 错误，或 hub 不可达 / 非 WS 端口？）";
    };
    ws.onclose = (ev) => {
      if (gen !== this.wsGen) return;
      this.welcome = null;
      this._pendingHelloId = null;
      if (!this._wantConnected) {
        this._setStatus("disconnected", "已断开连接");
        return;
      }
      this._needsReconnectResync = Boolean(this.sessionId);
      const why = ev.code === 1006 ? "握手/连接失败（token 错误或 hub 不可达？）" : `code ${ev.code}${ev.reason ? `: ${ev.reason}` : ""}`;
      this._setStatus("reconnecting", `连接断开（${why}），${this.reconnectDelayMs / 1000}s 后自动重连…`);
      this._scheduleReconnect();
    };
  }

  _sendHello() {
    const id = this._nextId("hello");
    this._pendingHelloId = id;
    const params = {
      protocolVersion: this.wasmInfo.protocolVersion,
      apiVersion: this.wasmInfo.apiVersion,
      clientKind: "client",
      clientVersion: "web-next-0.1.0",
      capabilities: {
        agents: true,
        streaming: true,
        goal: true,
        workflow: true,
        background: true,
      },
    };
    // token is optional in client.hello (auth already happened via ?token=)
    if (this.token) params.token = this.token;
    this._send({ id, method: "client.hello", params });
    this._setStatus("connecting", "已发送 client.hello，等待 hub.welcome…");
  }

  _sendSubscribe(sessionId, after) {
    const params = { sessionId };
    if (after && typeof after.epoch === "number" && typeof after.seq === "number") {
      params.after = { epoch: after.epoch, seq: after.seq };
    }
    this._send({ id: this._nextId("sub"), method: "client.subscribe", params });
  }

  _afterWelcome() {
    const w = this.welcome || {};
    const info = `hub ${w.hubVersion ?? "?"} · protocol ${w.protocolVersion ?? "?"} / api ${w.apiVersion ?? "?"}`;
    if (!this.sessionId) {
      this._setStatus("connected", `已连接 · ${info}`);
      return;
    }
    if (this._needsReconnectResync) {
      this._needsReconnectResync = false;
      this._setStatus("connected", `已连接 · ${info} · 正在重连重建会话…`);
      // 重连后：重新拉 snapshot + messages，再按最新 cursor 重新 subscribe
      this._scheduleResync("reconnect");
    } else {
      this._setStatus("connected", `已连接 · ${info} · 订阅中…`);
      this._sendSubscribe(this.sessionId, this.lastCursor);
    }
  }

  // ----- inbound hub frames ------------------------------------------------

  _handleWsText(text) {
    let frame;
    try {
      frame = JSON.parse(text);
    } catch {
      this.lastError = `收到非 JSON WS 帧: ${text.slice(0, 120)}`;
      return;
    }
    if (!frame || typeof frame !== "object") return;

    // RPC response to client.hello -> HubWelcome.
    if (this._pendingHelloId && frame.id === this._pendingHelloId) {
      this._pendingHelloId = null;
      if (frame.error) {
        const e = frame.error;
        this.lastError = `client.hello 失败: ${e.code ?? "error"} ${e.message ?? ""}`;
        this._setStatus("error", this.lastError);
        return;
      }
      this.welcome = frame.result || {};
      this._afterWelcome();
      return;
    }

    const method = typeof frame.method === "string" ? frame.method : null;
    switch (method) {
      case "hub.welcome":
        this.welcome = frame.params || {};
        this._afterWelcome();
        return;
      case "hub.subscribed": {
        const p = frame.params || {};
        const sameSession = !p.sessionId || p.sessionId === this.sessionId;
        if (sameSession && p.cursor && typeof p.cursor.epoch === "number" && typeof p.cursor.seq === "number") {
          this._advanceCursor({ epoch: p.cursor.epoch, seq: p.cursor.seq });
        }
        if (sameSession) {
          this._setStatus("connected", `已订阅 ${p.sessionId ?? ""}`);
        }
        return;
      }
      case "hub.pong":
        return;
      case "hub.error": {
        const p = frame.params || {};
        this.lastError = `hub.error: ${p.code ?? "error"} — ${p.message ?? ""}`;
        // surface without tearing down the connection status
        this.onChange([]);
        return;
      }
      case "hub.event": {
        // While a resync / snapshot load is in flight, buffer live events.
        // Rationale: feeding a snapshot's older events into a core whose cursor
        // was already advanced by a live event would make the core skip those
        // older events (`seq <= cursor.seq`), leaving the derived view missing
        // the snapshot history. Buffered frames are flushed after the snapshot
        // feed + resubscribe; core dedups by eventId (and ignores seq <= cursor),
        // while hub replay from snapshot.cursor covers anything missed.
        if (this.resyncInFlight || this._bufferingSnapshot) {
          this._pendingFrames.push(text);
          return;
        }
        const ev = frame.params && frame.params.event;
        if (ev && typeof ev.epoch === "number" && typeof ev.seq === "number") {
          this._advanceCursor({ epoch: ev.epoch, seq: ev.seq });
        }
        this._ingestFrame(text);
        return;
      }
      case "hub.snapshot-required":
      case "hub.event-gap": {
        const p = frame.params || {};
        const sid = p.sessionId;
        if (sid && this.sessionId && sid !== this.sessionId) return; // other session
        const reason = method === "hub.snapshot-required" ? p.reason || "snapshot_required" : "event_gap";
        if (this.resyncInFlight) {
          this.resyncQueued = true;
          this._queuedReason = reason;
          return;
        }
        // Let the core flag needs_resync too, then rebuild from a fresh snapshot.
        try {
          this.core.ingestHubFrameJson(text);
        } catch (err) {
          console.warn("[core-client] ingest hub snapshot-required frame failed", err);
        }
        this._scheduleResync(reason, { sessionId: sid });
        return;
      }
      default:
        break;
    }

    // RPC error responses (subscribe / unsubscribe / ...).
    if (typeof frame.id === "string" && frame.error) {
      const e = frame.error;
      this.lastError = `RPC 错误 (${frame.id}): ${e.code ?? "error"} — ${e.message ?? ""}`;
      this.onChange([]);
      return;
    }

    if (this.resyncInFlight) return;
    // Anything else is handed to the core classifier (tolerates unknowns).
    this._ingestFrame(text);
  }

  _ingestFrame(text) {
    let changes = [];
    try {
      changes = safeParseArray(this.core.ingestHubFrameJson(text));
    } catch (err) {
      this.lastError = `ingestHubFrameJson 失败: ${err?.message ?? err}`;
      console.error("[core-client] ingestHubFrameJson failed", err);
      return;
    }
    const reason = this._resyncReasonFromChanges(changes);
    if (reason) this._scheduleResync(reason);
    this.onChange(changes);
  }

  _resyncReasonFromChanges(changes) {
    if (!Array.isArray(changes)) return null;
    for (const ch of changes) {
      if (!ch || typeof ch !== "object") continue;
      if (ch.sessionId && this.sessionId && ch.sessionId !== this.sessionId) continue;
      if (ch.type === "needs_resync") return ch.reason || "needs_resync";
      if (ch.type === "stream_desync") return `stream_desync:${ch.streamId ?? ""}`;
    }
    return null;
  }

  _advanceCursor(cursor) {
    if (!cursor || typeof cursor.epoch !== "number" || typeof cursor.seq !== "number") return;
    const cur = this.lastCursor;
    if (!cur || cursor.epoch > cur.epoch || (cursor.epoch === cur.epoch && cursor.seq > cur.seq)) {
      this.lastCursor = { epoch: cursor.epoch, seq: cursor.seq };
    }
  }

  // ----- resync ------------------------------------------------------------

  _scheduleResync(reason, { sessionId } = {}) {
    if (!this.core) return;
    if (!this.sessionId) return;
    if (sessionId && sessionId !== this.sessionId) return;
    this.resyncState.pendingReason = reason || "manual_resync";
    if (this.resyncInFlight) {
      this.resyncQueued = true;
      this._queuedReason = reason || "manual_resync";
      return;
    }
    const sid = this.sessionId;
    this.resyncInFlight = true;
    this.resyncState.inFlight = true;
    this.resyncState.count += 1;
    this._performResync(sid, reason || "manual_resync")
      .then(() => {
        if (this.sessionId === sid) {
          this.resyncState.lastReason = reason || "manual_resync";
          this.resyncState.lastCompletedAt = Date.now();
          this.resyncState.pendingReason = null;
          this.resyncState.lastError = null;
        }
      })
      .catch((err) => {
        this.resyncState.lastError = formatApiError(err);
        this.lastError = `resync 失败 (${reason || "manual_resync"}): ${this.resyncState.lastError}`;
        console.error("[core-client] resync failed", err);
      })
      .finally(() => {
        this.resyncInFlight = false;
        this.resyncState.inFlight = false;
        this._flushPendingFrames();
        this.onChange([]);
        if (this.resyncQueued) {
          const queued = this._queuedReason || "resync_queued";
          this.resyncQueued = false;
          this._queuedReason = null;
          if (this.sessionId === sid) this._scheduleResync(queued);
        }
      });
  }

  async _performResync(sessionId, reason) {
    // 1) 清空 core 里该会话的派生状态（seen ids / messages / streams / tools / ...）
    //    resetSessionForResync 会把该会话标记为 needs_resync 并清掉 cursor，
    //    同时清空 seen_event_ids，因此可以重新喂 snapshot.recentEvents。
    try {
      this.core.resetSessionForResync(sessionId, reason || "manual_resync");
    } catch (err) {
      console.warn("[core-client] resetSessionForResync failed", err);
    }
    if (this.sessionId !== sessionId) return;
    this.lastCursor = null;
    // 2) 重新拉 REST snapshot（逐条 recentEvents -> applyEventJson）+ messages
    await this._loadSnapshot(sessionId);
    if (this.sessionId !== sessionId) return;
    try {
      await this._loadMessages(sessionId);
    } catch (err) {
      this.lastError = `加载 messages 失败: ${formatApiError(err)}`;
    }
    if (this.sessionId !== sessionId) return;
    // 3) 重新 subscribe（after = 最新 cursor），hub 会从该 cursor 之后 replay
    if (this._isWelcomed()) {
      this._sendSubscribe(sessionId, this.lastCursor);
    }
  }

  _flushPendingFrames() {
    if (!this._pendingFrames.length) return;
    const frames = this._pendingFrames.splice(0);
    for (let i = 0; i < frames.length; i += 1) {
      const text = frames[i];
      try {
        const frame = JSON.parse(text);
        const ev = frame && frame.params && frame.params.event;
        if (ev && typeof ev.epoch === "number" && typeof ev.seq === "number") {
          this._advanceCursor({ epoch: ev.epoch, seq: ev.seq });
        }
      } catch {
        /* ignore */
      }
      this._ingestFrame(text);
      if (this.resyncInFlight) {
        // A gap was reported while flushing: keep the rest for the next resync.
        this._pendingFrames.unshift(...frames.slice(i + 1));
        break;
      }
    }
  }

  // ----- REST: snapshot / messages ----------------------------------------

  async _loadSnapshot(sessionId) {
    // Buffer live hub.event frames from the moment the snapshot request starts
    // until every recentEvent has been fed into the core (see _handleWsText).
    this._bufferingSnapshot = true;
    try {
      const snap = await apiFetch(
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/snapshot?limit=200`,
        { token: this.token },
      );
      if (this.sessionId !== sessionId) return snap;
      this.sessionMeta = snap && snap.session ? snap.session : null;
      const events = snap && Array.isArray(snap.recentEvents) ? snap.recentEvents : [];
      // Feed recentEvents one by one; the core derives SessionView / ClientSnapshot.
      // (Do not trigger resyncs from inside the snapshot feed: a gap inside the
      // hub's own recent window would otherwise loop.)
      for (const event of events) {
        if (this.sessionId !== sessionId) break;
        try {
          this.core.applyEventJson(JSON.stringify(event));
        } catch (err) {
          this.lastError = `applyEventJson 失败: ${err?.message ?? err}`;
          console.error("[core-client] applyEventJson failed", err, event);
        }
      }
      // Overlay the hub's folded `state` projection (B6h) as the baseline at
      // the snapshot cursor. Timeline fields derived from recentEvents
      // (messages/streams) are preserved; derived fields are replaced.
      const stateProjection = snap && snap.state && typeof snap.state === "object" ? snap.state : null;
      if (stateProjection && this.sessionId === sessionId) {
        try {
          this.core.applySnapshotStateJson(sessionId, JSON.stringify(stateProjection));
        } catch (err) {
          this.lastError = `applySnapshotStateJson 失败: ${err?.message ?? err}`;
          console.error("[core-client] applySnapshotStateJson failed", err, stateProjection);
        }
      }
      // Authoritative cursor: REST snapshot.cursor (non-null; {epoch, seq:0} when empty).
      const c = snap && snap.cursor;
      if (c && typeof c.epoch === "number" && typeof c.seq === "number") {
        this.lastCursor = { epoch: c.epoch, seq: c.seq };
      }
      return snap;
    } finally {
      this._bufferingSnapshot = false;
    }
  }

  async _loadMessages(sessionId) {
    const data = await apiFetch(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/messages?limit=100`,
      { token: this.token },
    );
    if (this.sessionId !== sessionId) return;
    this.restMessages = data && Array.isArray(data.messages) ? data.messages : [];
  }

  // ----- public session API ------------------------------------------------

  /**
   * Open a session:
   *   1. GET snapshot -> feed recentEvents[i] via applyEventJson
   *   2. GET messages -> save REST message rows (user messages)
   *   3. connect WS (if not yet) and `client.subscribe {sessionId, after: cursor}`
   */
  async openSession(sessionId) {
    if (!this.core) throw new Error("CoreClient.init() must be awaited first");
    const prev = this.sessionId;
    if (prev && prev !== sessionId && this._isWelcomed()) {
      this._send({ id: this._nextId("unsub"), method: "client.unsubscribe", params: { sessionId: prev } });
    }
    this.sessionId = sessionId;
    this.lastCursor = null;
    this.restMessages = [];
    this.sessionMeta = null;
    this.lastError = null;
    this._pendingFrames = [];
    this.resyncQueued = false;
    this._queuedReason = null;
    this.resyncState.pendingReason = null;
    this.resyncState.lastError = null;

    // Re-opening a session the core already knows: clear its derived state first
    // so the fresh snapshot cannot be polluted by stale tools/streams/messages.
    let alreadyKnown = false;
    try {
      alreadyKnown = Boolean(this.core.sessionViewJson(sessionId));
    } catch {
      alreadyKnown = false;
    }
    if (alreadyKnown) {
      try {
        this.core.resetSessionForResync(sessionId, "open_session");
      } catch (err) {
        console.warn("[core-client] resetSessionForResync on reopen failed", err);
      }
    }

    await this._loadSnapshot(sessionId);
    if (this.sessionId !== sessionId) return null;
    try {
      await this._loadMessages(sessionId);
    } catch (err) {
      this.lastError = `加载 messages 失败: ${formatApiError(err)}`;
    }
    if (this.sessionId !== sessionId) return null;

    if (this._isWelcomed()) {
      this._sendSubscribe(sessionId, this.lastCursor);
    } else {
      if (!this._wantConnected && this.token) this._wantConnected = true;
      if (this._wantConnected) {
        // Snapshot just loaded: after welcome subscribe directly (no extra resync).
        this._needsReconnectResync = false;
        this._connect();
      }
    }
    // 回放 snapshot 加载期间缓冲的实时事件（core 按 eventId 幂等去重）
    this._flushPendingFrames();
    this.onChange([]);
    return this.getView(sessionId);
  }

  /** Refresh REST user messages for the current session. */
  async refreshMessages() {
    if (!this.sessionId) return;
    await this._loadMessages(this.sessionId);
    this.onChange([]);
  }

  /** Request a full resync (snapshot + state overlay + messages + resubscribe)
   * for the open session, e.g. after a local-only `goal show` command. */
  requestResync(reason = "manual_resync") {
    if (!this.sessionId) return;
    this._scheduleResync(reason);
  }

  /** POST /api/v1/sessions/{id}/prompt  body {prompt, clientMessageId, commandId?}. */
  async sendPrompt(sessionId, prompt, clientMessageId, commandId) {
    const body = { prompt, clientMessageId };
    if (commandId) body.commandId = commandId;
    return apiFetch(`/api/v1/sessions/${encodeURIComponent(sessionId)}/prompt`, {
      method: "POST",
      body,
      token: this.token,
    });
  }

  /** POST /api/v1/sessions/{id}/permissions/{requestId}  body {optionId?, commandId?, payload?}. */
  async respondPermission(sessionId, requestId, optionId, { commandId, payload } = {}) {
    const body = {};
    if (optionId !== undefined && optionId !== null) body.optionId = optionId;
    if (commandId) body.commandId = commandId;
    if (payload !== undefined) body.payload = payload;
    return apiFetch(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}`,
      { method: "POST", body, token: this.token },
    );
  }

  /**
   * POST /api/v1/sessions/{id}/questions/{requestId}  body {commandId?, answers?}
   *
   * 202 -> `{commandId, state:"dispatched"}`. The hub's RespondQuestionBody.answers
   * is `Option<Value>`: a non-null value is forwarded as the answer (runner
   * replies `{"action":"accept","content":<answers>}` + `question.resolved`),
   * while null/omitted is None -> the runner declines (`{"action":"decline"}` +
   * `question.cancelled{reason:"declined"}`).
   *
   * `answers === null || undefined` therefore means DECLINE and is sent
   * explicitly as `{"answers": null}`. Never pass `{}` to decline: an empty
   * object is a non-null Some value and would be treated as an accept with an
   * empty content payload.
   */
  async respondQuestion(sessionId, requestId, answers) {
    const body = { answers: answers === undefined ? null : answers };
    return apiFetch(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(requestId)}`,
      { method: "POST", body, token: this.token },
    );
  }

  /** POST /api/v1/sessions/{id}/cancel  body {commandId?, reason?}. */
  async cancel(sessionId, reason) {
    const body = {};
    if (reason) body.reason = reason;
    return apiFetch(`/api/v1/sessions/${encodeURIComponent(sessionId)}/cancel`, {
      method: "POST",
      body,
      token: this.token,
    });
  }

  /**
   * POST /api/v1/sessions/{id}/mode  body {permissionMode?, interactionMode?,
   * commandId?} -> SetSessionModeResponse `{session, mode, dispatched,
   * commandId}`. At least one of permissionMode / interactionMode required.
   * Errors surface as ApiError with the hub code (400
   * invalid_permission_mode / invalid_interaction_mode, 401, 404
   * session_not_found, 409 machine_capability_mismatch). The hub also emits
   * `session.mode.changed` (core updates `view.mode` via applyEventJson).
   */
  async setSessionMode(sessionId, { permissionMode, interactionMode, commandId } = {}) {
    const body = {};
    if (permissionMode) body.permissionMode = permissionMode;
    if (interactionMode) body.interactionMode = interactionMode;
    if (commandId) body.commandId = commandId;
    return apiFetch(`/api/v1/sessions/${encodeURIComponent(sessionId)}/mode`, {
      method: "POST",
      body,
      token: this.token,
    });
  }

  /**
   * POST /api/v1/sessions/{id}/goal  body {command, objective?, tokenBudget?,
   * commandId?} -> GoalCommandResponse `{commandId, command, state, goal?,
   * eventIds}`. `command` is set | show | clear | pause | resume; `show` is
   * local-only (`state: "locally_executed"`). 409 turn_active / goal_conflict /
   * goal_not_found / runner_unavailable surface as ApiError with the code.
   */
  async goalCommand(sessionId, { command, objective, tokenBudget, commandId } = {}) {
    const body = { command };
    if (objective !== undefined && objective !== null) body.objective = objective;
    if (tokenBudget !== undefined && tokenBudget !== null) body.tokenBudget = tokenBudget;
    if (commandId) body.commandId = commandId;
    return apiFetch(`/api/v1/sessions/${encodeURIComponent(sessionId)}/goal`, {
      method: "POST",
      body,
      token: this.token,
    });
  }

  /**
   * POST /api/v1/sessions/{id}/plan/approve  body {planId, decision, feedback?,
   * commandId?} -> 202 PlanResponseResponse `{commandId, planId, decision,
   * state, plan?, eventIds}`. `decision` is approve | reject; `feedback`
   * optional (<=4000 chars). 409 stale_plan / plan_not_proposed /
   * plan_resolved / runner_unavailable surface as ApiError with the code. The
   * hub appends `plan.updated{status:"approved"|"rejected"}` which updates the
   * core view.plan.
   */
  async respondPlan(sessionId, { planId, decision, feedback, commandId } = {}) {
    const body = { planId, decision };
    if (feedback) body.feedback = feedback;
    if (commandId) body.commandId = commandId;
    return apiFetch(`/api/v1/sessions/${encodeURIComponent(sessionId)}/plan/approve`, {
      method: "POST",
      body,
      token: this.token,
    });
  }

  // ----- M4: queue / fork / rewind / models / usage ------------------------

  /**
   * GET /api/v1/sessions/{id}/queue -> `{items: [{clientMessageId, commandId?,
   * prompt?, enqueuedAt}]}` (FIFO order; durable MySQL queue).
   */
  async getQueue(sessionId) {
    return apiFetch(`/api/v1/sessions/${encodeURIComponent(sessionId)}/queue`, {
      token: this.token,
    });
  }

  /**
   * POST /api/v1/sessions/{id}/queue/{clientMessageId}/cancel
   * -> 200 `{clientMessageId, state:"cancelled"}` + `prompt.cancelled{reason:"user"}`.
   * 409 `not_queued` (already dispatched / no longer queued) or 404
   * `queued_prompt_not_found` when the item is gone.
   */
  async cancelQueuedPrompt(sessionId, clientMessageId) {
    return apiFetch(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(clientMessageId)}/cancel`,
      { method: "POST", token: this.token },
    );
  }

  /**
   * POST /api/v1/sessions/{id}/queue/{clientMessageId}/steer
   * -> 200 `{clientMessageId, state:"steered"}`: the queued prompt is dispatched
   * immediately (an active turn is cancelled first with reason "steer").
   */
  async steerQueuedPrompt(sessionId, clientMessageId) {
    return apiFetch(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(clientMessageId)}/steer`,
      { method: "POST", token: this.token },
    );
  }

  /**
   * POST /api/v1/sessions/{id}/fork  body `{uptoSeq?, tag?, newId?}`
   * -> 200 `{session: SessionDto}` (new independent session with cloned history).
   * Body `{}` forks the whole current epoch into a freshly generated id.
   */
  async forkSession(sessionId, { uptoSeq, tag, newId } = {}) {
    const body = {};
    if (uptoSeq !== undefined && uptoSeq !== null) body.uptoSeq = uptoSeq;
    if (tag) body.tag = tag;
    if (newId) body.newId = newId;
    return apiFetch(`/api/v1/sessions/${encodeURIComponent(sessionId)}/fork`, {
      method: "POST",
      body,
      token: this.token,
    });
  }

  /**
   * POST /api/v1/sessions/{id}/rewind  body `{toSeq}`
   * -> 200 `{session: SessionDto}` (epoch + 1, lastSeq 0; subscribers receive
   * `hub.snapshot-required{reason:"epoch_changed"}`). 409 `turn_active` while
   * the session has an active turn; 400 `invalid_request` when toSeq is out
   * of `0..=lastSeq`.
   */
  async rewindSession(sessionId, toSeq) {
    return apiFetch(`/api/v1/sessions/${encodeURIComponent(sessionId)}/rewind`, {
      method: "POST",
      body: { toSeq },
      token: this.token,
    });
  }

  /**
   * GET /api/v1/models[?agent=] -> `{models: [ModelInfo], source, updatedAt?}`
   * (generic models with `agents:null` + models listing the agent).
   */
  async listModels(agent) {
    const ag = typeof agent === "string" ? agent.trim() : "";
    const qs = ag ? `?agent=${encodeURIComponent(ag)}` : "";
    return apiFetch(`/api/v1/models${qs}`, { token: this.token });
  }

  /**
   * GET /api/v1/usage?sessionId=<sid> -> UsageSummaryResponse
   * `{inputTokens,outputTokens,cacheReadTokens,cacheCreationTokens,thoughtTokens,
   *   totalTokens,events,firstTimestamp?,lastTimestamp?,byModel:[...]}`.
   */
  async getUsage(sessionId) {
    return apiFetch(`/api/v1/usage?sessionId=${encodeURIComponent(sessionId)}`, {
      token: this.token,
    });
  }

  // ----- read-only views ---------------------------------------------------

  /** `sessionViewJson(sessionId)` parsed; `null` when unknown. */
  getView(sessionId = this.sessionId) {
    if (!this.core || !sessionId) return null;
    try {
      const raw = this.core.sessionViewJson(sessionId);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch (err) {
      console.error("[core-client] sessionViewJson failed", err);
      return null;
    }
  }

  /**
   * `snapshotJson()` parsed -> ClientSnapshot `{ connection, sessions }`.
   * NOTE: `sessions` is a JSON ARRAY of SessionView (Vec<SessionView> in
   * berry-client-core::view::ClientSnapshot), not a map.
   */
  getSnapshot() {
    if (!this.core) return null;
    try {
      return JSON.parse(this.core.snapshotJson());
    } catch (err) {
      console.error("[core-client] snapshotJson failed", err);
      return null;
    }
  }

  getConnectionInfo() {
    return {
      status: this.wsState,
      detail: this.detail,
      welcome: this.welcome,
      sessionId: this.sessionId,
      lastCursor: this.lastCursor,
      resync: { ...this.resyncState },
      lastError: this.lastError,
      wsUrl: this.wsUrl,
      hasToken: Boolean(this.token),
      wasm: { ...this.wasmInfo },
    };
  }
}