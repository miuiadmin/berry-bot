#!/usr/bin/env bun
/**
 * load-smoke.ts — zero-dependency Berry Rust stack load smoke test.
 *
 * Run against an already-running berry-hub (this script does NOT start hub or
 * MySQL):
 *
 *   bun rust/scripts/load-smoke.ts --hub http://127.0.0.1:18899 \
 *     --token ct --runner-token rt \
 *     [--sessions 8] [--events 100] [--clients 8] [--batch 10] [--machine m-load]
 *
 * Positional form: `bun load-smoke.ts <hub> <token> <runner-token>`.
 *
 * Flow:
 *   1. POST /api/v1/sessions {machineId, agent:"mock"} x sessions.
 *   2. Fake runner WS /ws/v1/runner (Authorization: Bearer <runner-token>) -> runner.hello
 *      {machineId, runnerVersion:"load", capabilities:{}} (RPC, id "hello-1").
 *   3. One or more client WS /ws/v1/client (Authorization: Bearer <token>) connections;
 *      each session is assigned round-robin to a connection and subscribed
 *      with client.subscribe {sessionId}; wait for hub.subscribed.
 *   4. Send `events` `message.delta` events per session over the runner WS in
 *      batches of `batch` events per `runner.event` notification frame
 *      (interleaved across sessions). Measures send time + eventsPerSec.
 *   5. Wait until every client received all M events for its sessions
 *      (timeout, default 30s). Per-event latency = Date.now() - event.timestamp.
 *      Validates: contiguous hub seq 1..M, unique expected eventIds, no
 *      duplicate/extra/missing/out-of-order events.
 *   6. REST pagination: GET /api/v1/sessions/{id}/events?limit=500 until all M
 *      events are fetched; validates seq continuity; measures restMs.
 *   7. Prints one JSON summary line:
 *      {sessions, eventsPerSession, totalEvents, clients, sendMs,
 *       eventsPerSec, recvMs, latencyMs:{p50,p95,p99,max}, restMs, errors, ok}
 *      errors > 0 -> exit 1.
 *
 * Exit code: 0 when ok, 1 on any validation error or fatal failure.
 */

type Json = any;

interface Options {
  hub: string;
  token: string;
  runnerToken: string;
  sessions: number;
  events: number;
  clients: number;
  batch: number;
  machine: string;
  timeoutMs: number;
}

function usage(): never {
  console.error(
    "usage: bun rust/scripts/load-smoke.ts --hub <url> --token <client-token> --runner-token <runner-token> " +
      "[--sessions 8] [--events 100] [--clients 8] [--batch 10] [--machine m-load] [--timeout-ms 30000]",
  );
  process.exit(2);
}

function parseIntStrict(name: string, raw: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new Error(`${name} must be an integer (got ${raw})`);
  }
  return n;
}

function parseOptions(argv: string[]): Options {
  const flags: Record<string, string> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") usage();
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          throw new Error(`flag --${key} requires a value`);
        }
        flags[key] = next;
        i++;
      }
    } else if (arg === "-t") {
      // short alias for --token
      const next = argv[++i];
      if (next === undefined) throw new Error("-t requires a value");
      flags.token = next;
    } else {
      positional.push(arg);
    }
  }

  const hub = flags.hub ?? positional[0] ?? "http://127.0.0.1:8787";
  const token = flags.token ?? positional[1];
  const runnerToken = flags["runner-token"] ?? flags.runnerToken ?? positional[2];
  if (!token) throw new Error("missing --token (or positional token)");
  if (!runnerToken) throw new Error("missing --runner-token (or positional runner token)");

  const sessions = parseIntStrict("sessions", flags.sessions ?? "8");
  const events = parseIntStrict("events", flags.events ?? "100");
  const clients = parseIntStrict("clients", flags.clients ?? "8");
  const batch = parseIntStrict("batch", flags.batch ?? "10");
  const timeoutMs = parseIntStrict("timeout-ms", flags["timeout-ms"] ?? "30000");
  const machine = flags.machine ?? "m-load";
  if (sessions < 1) throw new Error("sessions must be >= 1");
  if (events < 1) throw new Error("events must be >= 1");
  if (clients < 1) throw new Error("clients must be >= 1");
  if (batch < 1) throw new Error("batch must be >= 1");
  if (timeoutMs < 1) throw new Error("timeout-ms must be >= 1");
  return { hub, token, runnerToken, sessions, events, clients, batch, machine, timeoutMs };
}

function httpBase(hub: string): string {
  return hub.replace(/\/+$/, "");
}

function wsUrl(hub: string, path: string): string {
  const u = new URL(hub);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = path;
  u.search = "";
  u.hash = "";
  return u.toString();
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  }) as Promise<T>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Minimal WebSocket wrapper: parsed JSON frames fanned out to callbacks. */
class WsConn {
  readonly ws: WebSocket;
  private listeners: Array<(frame: Json) => void> = [];
  private opened: Promise<void>;
  private resolveOpen!: () => void;
  private rejectOpen!: (err: Error) => void;
  private openSettled = false;
  closed = false;
  closeReason = "";

  constructor(url: string, label: string, token: string) {
    // Bun's WebSocket accepts handshake headers in its options object.
    this.ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } } as any);
    this.opened = new Promise<void>((resolve, reject) => {
      this.resolveOpen = resolve;
      this.rejectOpen = reject;
    });
    // Prevent unhandled rejections if open fails before anyone awaits.
    this.opened.catch(() => {});
    this.ws.onopen = () => {
      if (this.openSettled) return;
      this.openSettled = true;
      this.resolveOpen();
    };
    this.ws.onerror = () => {
      const err = new Error(`${label}: WebSocket error`);
      if (!this.openSettled) {
        this.openSettled = true;
        this.rejectOpen(err);
      }
    };
    this.ws.onclose = () => {
      this.closed = true;
      const err = new Error(`${label}: WebSocket closed before open`);
      if (!this.openSettled) {
        this.openSettled = true;
        this.rejectOpen(err);
      }
    };
    this.ws.onmessage = (ev: MessageEvent) => {
      const raw = typeof ev.data === "string" ? ev.data : "";
      if (!raw) return;
      let frame: Json;
      try {
        frame = JSON.parse(raw);
      } catch {
        return;
      }
      for (const listener of this.listeners) {
        try {
          listener(frame);
        } catch (err) {
          console.error(`[load-smoke] listener error: ${(err as Error).message}`);
        }
      }
    };
  }

  waitOpen(ms: number, label: string): Promise<void> {
    return withTimeout(this.opened, ms, `${label} open`);
  }

  onFrame(listener: (frame: Json) => void): void {
    this.listeners.push(listener);
  }

  send(obj: Json): void {
    this.ws.send(JSON.stringify(obj));
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

interface SessionState {
  id: string;
  subscribed: boolean;
  subscribedWaiters: Array<() => void>;
  received: number;
  expectedSeq: number;
  seenEventIds: Set<string>;
  latencies: number[];
  done: boolean;
  doneWaiters: Array<() => void>;
}

interface Pct {
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  const idx = Math.min(sorted.length - 1, Math.max(0, rank));
  return sorted[idx];
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

async function main(): Promise<void> {
  let opts: Options;
  try {
    opts = parseOptions(process.argv.slice(2));
  } catch (err) {
    console.error(`[load-smoke] ${(err as Error).message}`);
    usage();
  }

  const base = httpBase(opts.hub);
  const totalEvents = opts.sessions * opts.events;
  let errors = 0;

  const recordError = (msg: string): void => {
    errors++;
    console.error(`[load-smoke] error: ${msg}`);
  };

  const states = new Map<string, SessionState>();
  const stateList: SessionState[] = [];

  // ---- 1. create sessions -------------------------------------------------
  const createStart = Date.now();
  let createdIds: string[];
  try {
    const results = await Promise.all(
      Array.from({ length: opts.sessions }, async (_, i) => {
        const resp = await fetch(`${base}/api/v1/sessions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${opts.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ machineId: opts.machine, agent: "mock", tag: `load-${i}` }),
        });
        const text = await resp.text();
        if (resp.status !== 200 && resp.status !== 201) {
          throw new Error(`POST /api/v1/sessions -> ${resp.status}: ${text}`);
        }
        const body = JSON.parse(text);
        const id: string | undefined = body?.session?.id;
        if (!id) throw new Error(`POST /api/v1/sessions missing session.id: ${text}`);
        return id;
      }),
    );
    createdIds = results;
  } catch (err) {
    console.error(`[load-smoke] failed to create sessions: ${(err as Error).message}`);
    printSummary({
      sessions: opts.sessions,
      eventsPerSession: opts.events,
      totalEvents,
      clients: opts.clients,
      sendMs: 0,
      eventsPerSec: 0,
      recvMs: 0,
      latencyMs: { p50: 0, p95: 0, p99: 0, max: 0 },
      restMs: 0,
      errors: 1,
      ok: false,
      error: (err as Error).message,
    });
    process.exit(1);
  }
  console.error(
    `[load-smoke] created ${createdIds.length} sessions in ${Date.now() - createStart}ms (machine=${opts.machine})`,
  );

  for (const id of createdIds) {
    const st: SessionState = {
      id,
      subscribed: false,
      subscribedWaiters: [],
      received: 0,
      expectedSeq: 1,
      seenEventIds: new Set<string>(),
      latencies: [],
      done: false,
      doneWaiters: [],
    };
    states.set(id, st);
    stateList.push(st);
  }

  // Expected event ids per session (evt_load_<sid>_<i>, i = 0..events-1).
  const expectedIds = new Map<string, Set<string>>();
  for (const st of stateList) {
    const set = new Set<string>();
    for (let i = 0; i < opts.events; i++) set.add(`evt_load_${st.id}_${i}`);
    expectedIds.set(st.id, set);
  }

  // ---- 2. fake runner WS + runner.hello -----------------------------------
  const runner = new WsConn(wsUrl(opts.hub, "/ws/v1/runner"), "runner", opts.runnerToken);
  let runnerClosed = false;
  runner.onFrame((frame) => {
    if (frame?.method === "hub.command.prompt" || frame?.method === "hub.command.cancel") {
      console.error(`[load-smoke] note: ignoring unexpected ${frame.method}`);
    }
  });

  let helloResult: { ok: boolean; error?: string } | null = null;
  let helloWaiter: ((v: { ok: boolean; error?: string }) => void) | null = null;
  runner.onFrame((frame) => {
    if (frame?.id === "hello-1") {
      const res = frame.error
        ? { ok: false, error: `${frame.error.code}: ${frame.error.message}` }
        : { ok: true };
      if (helloWaiter) {
        const w = helloWaiter;
        helloWaiter = null;
        w(res);
      } else {
        helloResult = res;
      }
    } else if (frame?.method === "hub.welcome" && helloResult === null && helloWaiter === null) {
      helloResult = { ok: true };
    }
  });

  try {
    await runner.waitOpen(10000, "runner WS");
  } catch (err) {
    console.error(`[load-smoke] runner WS connect failed: ${(err as Error).message}`);
    printSummary(fatalSummary(opts, totalEvents, 1, (err as Error).message));
    process.exit(1);
  }

  const helloPromise = new Promise<{ ok: boolean; error?: string }>((resolve) => {
    if (helloResult) {
      resolve(helloResult);
    } else {
      helloWaiter = resolve;
    }
    runner.send({
      id: "hello-1",
      method: "runner.hello",
      params: { machineId: opts.machine, runnerVersion: "load", capabilities: {} },
    });
  });

  try {
    const hello = await withTimeout(helloPromise, 10000, "runner.hello");
    if (!hello.ok) throw new Error(`runner.hello rejected: ${hello.error}`);
  } catch (err) {
    console.error(`[load-smoke] runner.hello failed: ${(err as Error).message}`);
    printSummary(fatalSummary(opts, totalEvents, 1, (err as Error).message));
    process.exit(1);
  }
  console.error("[load-smoke] runner.hello accepted");

  // ---- 3. client WS connections + subscribe --------------------------------
  const clientConns: WsConn[] = [];
  const openPromises: Promise<void>[] = [];
  for (let c = 0; c < opts.clients; c++) {
    const conn = new WsConn(wsUrl(opts.hub, "/ws/v1/client"), `client-${c}`, opts.token);
    clientConns.push(conn);
    conn.onFrame((frame) => handleClientFrame(frame));
    openPromises.push(conn.waitOpen(10000, `client-${c} WS`));
  }

  function handleClientFrame(frame: Json): void {
    const method = frame?.method;
    if (method === "hub.subscribed") {
      const sid = frame?.params?.sessionId;
      const st = typeof sid === "string" ? states.get(sid) : undefined;
      if (!st) return;
      if (st.subscribed) return;
      st.subscribed = true;
      const waiters = st.subscribedWaiters;
      st.subscribedWaiters = [];
      for (const w of waiters) w();
      return;
    }
    if (method === "hub.event") {
      const sid = frame?.params?.sessionId;
      const event = frame?.params?.event;
      const st = typeof sid === "string" ? states.get(sid) : undefined;
      if (!st || !event) {
        recordError(`hub.event for unknown session or missing event (sessionId=${sid})`);
        return;
      }
      const recvAt = Date.now();
      if (st.done) {
        recordError(`extra event for session ${sid} after all ${opts.events} received`);
        return;
      }
      // Envelope checks.
      if (event.sessionId !== sid) {
        recordError(`event.sessionId mismatch: frame=${sid} event=${event.sessionId}`);
      }
      if (event.schemaVersion !== 1) {
        recordError(`event.schemaVersion=${event.schemaVersion} (expected 1) id=${event.eventId}`);
      }
      if (event?.payload?.type !== "message.delta") {
        recordError(`unexpected payload.type=${event?.payload?.type} id=${event.eventId}`);
      }
      // eventId uniqueness + membership in the expected set.
      const eid = event.eventId;
      if (typeof eid !== "string") {
        recordError(`missing eventId for session ${sid}`);
      } else {
        const expected = expectedIds.get(sid)!;
        if (!expected.has(eid)) {
          recordError(`unexpected eventId ${eid} for session ${sid}`);
        }
        if (st.seenEventIds.has(eid)) {
          recordError(`duplicate eventId ${eid} for session ${sid}`);
        } else {
          st.seenEventIds.add(eid);
        }
      }
      // Hub-assigned seq must arrive contiguously 1..M in order.
      if (event.seq !== st.expectedSeq) {
        recordError(
          `session ${sid}: expected seq ${st.expectedSeq}, got ${event.seq} (eventId=${eid})`,
        );
      }
      st.expectedSeq = (typeof event.seq === "number" ? event.seq : st.expectedSeq) + 1;
      st.received++;
      const latency = recvAt - (typeof event.timestamp === "number" ? event.timestamp : recvAt);
      st.latencies.push(latency);
      if (st.received === opts.events) {
        st.done = true;
        const waiters = st.doneWaiters;
        st.doneWaiters = [];
        for (const w of waiters) w();
      } else if (st.received > opts.events) {
        recordError(`session ${sid}: received ${st.received} events (expected ${opts.events})`);
      }
      return;
    }
    if (method === "hub.snapshot-required") {
      recordError(`hub.snapshot-required for ${frame?.params?.sessionId}: ${frame?.params?.reason}`);
      return;
    }
    if (method === "hub.error") {
      recordError(`hub.error: ${frame?.params?.code}: ${frame?.params?.message}`);
      return;
    }
  }

  try {
    await withTimeout(Promise.all(openPromises), 10000, "client WS open");
  } catch (err) {
    console.error(`[load-smoke] client WS connect failed: ${(err as Error).message}`);
    printSummary(fatalSummary(opts, totalEvents, 1, (err as Error).message));
    process.exit(1);
  }

  // Assign sessions round-robin to client connections and subscribe.
  for (let i = 0; i < stateList.length; i++) {
    const st = stateList[i];
    const conn = clientConns[i % clientConns.length];
    conn.send({ method: "client.subscribe", params: { sessionId: st.id } });
  }

  try {
    await withTimeout(
      Promise.all(
        stateList.map((st) => {
          if (st.subscribed) return Promise.resolve();
          return new Promise<void>((resolve) => st.subscribedWaiters.push(resolve));
        }),
      ),
      10000,
      "client subscriptions",
    );
  } catch (err) {
    console.error(`[load-smoke] subscribe failed: ${(err as Error).message}`);
    printSummary(fatalSummary(opts, totalEvents, 1, (err as Error).message));
    process.exit(1);
  }
  console.error(`[load-smoke] ${stateList.length} sessions subscribed across ${opts.clients} clients`);

  // ---- 4. send events over the runner WS -----------------------------------
  const batchesPerSession = Math.ceil(opts.events / opts.batch);
  const sendStart = performance.now();
  for (let round = 0; round < batchesPerSession; round++) {
    const from = round * opts.batch;
    const to = Math.min(opts.events, from + opts.batch);
    for (const st of stateList) {
      const now = Date.now();
      const events: Json[] = [];
      for (let i = from; i < to; i++) {
        events.push({
          schemaVersion: 1,
          eventId: `evt_load_${st.id}_${i}`,
          sessionId: st.id,
          timestamp: now,
          source: { kind: "agent", agent: "mock" },
          channel: "transcript",
          payload: {
            type: "message.delta",
            stream: { streamId: "s-load", kind: "text" },
            offset: i,
            delta: "x",
          },
        });
      }
      runner.send({ method: "runner.event", params: { events } });
    }
  }
  const sendMsRaw = performance.now() - sendStart;
  const sendMs = sendMsRaw;
  const eventsPerSec = totalEvents / (Math.max(sendMs, 1) / 1000);
  console.error(
    `[load-smoke] sent ${totalEvents} events in ${batchesPerSession * stateList.length} frames (batch=${opts.batch}) in ${sendMs.toFixed(1)}ms`,
  );

  // ---- 5. wait for all client deliveries + latency -------------------------
  const recvStart = Date.now();
  try {
    await withTimeout(
      Promise.all(
        stateList.map((st) => {
          if (st.done) return Promise.resolve();
          return new Promise<void>((resolve) => st.doneWaiters.push(resolve));
        }),
      ),
      opts.timeoutMs,
      "event delivery",
    );
  } catch (err) {
    recordError(`event delivery: ${(err as Error).message}`);
    console.error(`[load-smoke] delivery wait: ${(err as Error).message}`);
  }
  const recvMs = Date.now() - recvStart;

  // Missing/sequence bookkeeping at the end (also for timed-out sessions).
  for (const st of stateList) {
    if (st.received === opts.events && st.expectedSeq !== opts.events + 1) {
      recordError(`session ${st.id}: final expected seq ${opts.events + 1}, got ${st.expectedSeq}`);
    }
    for (let i = 0; i < opts.events; i++) {
      const eid = `evt_load_${st.id}_${i}`;
      if (!st.seenEventIds.has(eid)) {
        recordError(`session ${st.id}: missing eventId ${eid} (not seen)`);
      }
    }
  }

  const allLatencies: number[] = [];
  for (const st of stateList) allLatencies.push(...st.latencies);
  allLatencies.sort((a, b) => a - b);
  const latencyMs: Pct = {
    p50: percentile(allLatencies, 50),
    p95: percentile(allLatencies, 95),
    p99: percentile(allLatencies, 99),
    max: allLatencies.length ? allLatencies[allLatencies.length - 1] : 0,
  };

  // ---- 6. REST pagination --------------------------------------------------
  const restStart = performance.now();
  let restFetched = 0;
  try {
    for (const st of stateList) {
      let after: string | null = null;
      let fetched = 0;
      let pages = 0;
      let nextSeqCheck = 1;
      while (fetched < opts.events) {
        const url = new URL(`${base}/api/v1/sessions/${st.id}/events`);
        url.searchParams.set("limit", "500");
        if (after) url.searchParams.set("after", after);
        const resp = await fetch(url.toString(), {
          headers: { Authorization: `Bearer ${opts.token}` },
        });
        const text = await resp.text();
        if (resp.status !== 200) {
          throw new Error(`GET events for ${st.id} -> ${resp.status}: ${text}`);
        }
        const page = JSON.parse(text);
        if (page.kind !== "events") {
          throw new Error(`GET events for ${st.id}: kind=${page.kind} reason=${page.reason}`);
        }
        const events: Json[] = Array.isArray(page.events) ? page.events : [];
        for (const ev of events) {
          if (ev.sessionId !== st.id) {
            recordError(`REST event sessionId mismatch for ${st.id}: ${ev.sessionId}`);
          }
          if (ev.seq !== nextSeqCheck) {
            recordError(`REST ${st.id}: expected seq ${nextSeqCheck}, got ${ev.seq}`);
          }
          nextSeqCheck++;
          fetched++;
        }
        pages++;
        if (page.hasMore && page.nextCursor) {
          after = `${page.nextCursor.epoch}:${page.nextCursor.seq}`;
        } else {
          break;
        }
        if (pages > 100) {
          recordError(`REST ${st.id}: too many pages (${pages})`);
          break;
        }
      }
      restFetched += fetched;
      if (fetched !== opts.events) {
        recordError(`REST ${st.id}: fetched ${fetched}/${opts.events} events`);
      }
    }
  } catch (err) {
    recordError(`REST pagination failed: ${(err as Error).message}`);
  }
  const restMs = performance.now() - restStart;
  console.error(`[load-smoke] REST fetched ${restFetched}/${totalEvents} events in ${restMs.toFixed(1)}ms`);

  // ---- 7. summary + exit ---------------------------------------------------
  const summary = {
    sessions: opts.sessions,
    eventsPerSession: opts.events,
    totalEvents,
    clients: opts.clients,
    sendMs: round1(sendMs),
    eventsPerSec: round1(eventsPerSec),
    recvMs,
    latencyMs: {
      p50: round1(latencyMs.p50),
      p95: round1(latencyMs.p95),
      p99: round1(latencyMs.p99),
      max: round1(latencyMs.max),
    },
    restMs: round1(restMs),
    errors,
    ok: errors === 0,
  };

  for (const conn of clientConns) conn.close();
  runner.close();
  printSummary(summary);
  // Give close frames a brief chance to flush, then exit strictly.
  await sleep(50);
  process.exit(errors === 0 ? 0 : 1);
}

function fatalSummary(opts: Options, totalEvents: number, errorsCount: number, message: string) {
  return {
    sessions: opts.sessions,
    eventsPerSession: opts.events,
    totalEvents,
    clients: opts.clients,
    sendMs: 0,
    eventsPerSec: 0,
    recvMs: 0,
    latencyMs: { p50: 0, p95: 0, p99: 0, max: 0 },
    restMs: 0,
    errors: errorsCount,
    ok: false,
    error: message,
  };
}

function printSummary(summary: Json): void {
  console.log(JSON.stringify(summary));
}

main().catch((err) => {
  console.error(`[load-smoke] fatal: ${(err as Error)?.stack ?? err}`);
  console.log(
    JSON.stringify({
      sessions: 0,
      eventsPerSession: 0,
      totalEvents: 0,
      clients: 0,
      sendMs: 0,
      eventsPerSec: 0,
      recvMs: 0,
      latencyMs: { p50: 0, p95: 0, p99: 0, max: 0 },
      restMs: 0,
      errors: 1,
      ok: false,
      error: String((err as Error)?.message ?? err),
    }),
  );
  process.exit(1);
});