// web-next/serve.ts — thin dev server for the Berry Web (M2) front end.
//
// Responsibilities:
//   * serve web-next static files (index.html, styles.css, src/*.js)
//   * serve the berry-client-wasm pkg at /pkg/* (with application/wasm MIME)
//   * proxy /api/* and /health to HUB_URL so browser REST calls are same-origin
//     (the hub does not send CORS headers; the browser WebSocket connects to the
//     hub directly — WS is not subject to CORS)
//   * expose GET /config with the hub-derived default WS URL
//
// Env:
//   WEB_PORT  listen port (default 3000)
//   WEB_HOST  listen host (default 127.0.0.1; use 0.0.0.0 to expose)
//   HUB_URL   berry-hub base URL (default http://127.0.0.1:8787)
//
// Run:  bun serve.ts   (or: bun run dev)

import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = (() => {
  if (process.env.BERRY_WEB_PKG_DIR) return resolve(process.env.BERRY_WEB_PKG_DIR);
  const monorepo = resolve(HERE, "../rust/crates/berry-client-wasm/pkg");
  if (existsSync(monorepo)) return monorepo;
  return resolve(HERE, "pkg");
})();
const HUB_URL = (process.env.HUB_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const PORT = Number(process.env.WEB_PORT ?? 3000);
const HOST = process.env.WEB_HOST ?? "127.0.0.1";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
};

function jsonResponse(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...(extraHeaders ?? {}),
    },
  });
}

/** Resolve `rel` under `root`, refusing anything that escapes `root`. */
function resolveInside(root: string, rel: string): string | null {
  if (!rel || rel.includes("\0")) return null;
  const abs = resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + sep)) return null;
  return abs;
}

function mimeFor(abs: string): string {
  if (abs.endsWith(".d.ts")) return "text/plain; charset=utf-8";
  const dot = abs.lastIndexOf(".");
  const ext = dot >= 0 ? abs.slice(dot).toLowerCase() : "";
  return MIME[ext] ?? "application/octet-stream";
}

function fileResponse(abs: string): Response | null {
  try {
    if (!existsSync(abs) || !statSync(abs).isFile()) return null;
  } catch {
    return null;
  }
  return new Response(Bun.file(abs), {
    headers: {
      "content-type": mimeFor(abs),
      "cache-control": "no-store",
    },
  });
}

function safeRelSegment(rel: string): boolean {
  // only plain relative paths made of safe characters, never `..`
  if (!rel || rel.startsWith("/") || rel.includes("..") || rel.includes("\\")) return false;
  return /^[A-Za-z0-9._/-]+$/.test(rel);
}

/**
 * Static front-end allowlist. Only these routes are ever served from disk, so
 * serve.ts / package.json / README.md (and anything outside web-next or the
 * wasm pkg dir) are never exposed.
 */
function staticResponse(pathname: string): Response | null {
  if (pathname === "/" || pathname === "/index.html") {
    return fileResponse(join(HERE, "index.html"));
  }
  if (pathname === "/styles.css") {
    return fileResponse(join(HERE, "styles.css"));
  }
  if (pathname.startsWith("/src/")) {
    const rel = pathname.slice("/src/".length);
    if (!safeRelSegment(rel)) return null;
    const abs = resolveInside(join(HERE, "src"), rel);
    return abs ? fileResponse(abs) : null;
  }
  if (pathname.startsWith("/pkg/")) {
    // read-only reference to rust/crates/berry-client-wasm/pkg artifacts
    const rel = pathname.slice("/pkg/".length);
    if (!safeRelSegment(rel)) return null;
    const abs = resolveInside(PKG_DIR, rel);
    return abs ? fileResponse(abs) : null;
  }
  return null;
}

/** Default WS URL derived from HUB_URL (`http→ws`, `https→wss`). */
function hubWsUrl(): string {
  try {
    const u = new URL(HUB_URL);
    const proto = u.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${u.host}/ws/v1/client`;
  } catch {
    return "ws://127.0.0.1:8787/ws/v1/client";
  }
}

/**
 * Public WS URL for reverse-proxy deployments (`BERRY_PUBLIC_URL=https://host`),
 * else derived from the proxy's X-Forwarded-Proto/Host headers so a TLS-terminating
 * nginx produces `wss://public-host/ws/v1/client` instead of an internal address.
 */
function publicWsUrl(req: Request): string | null {
  const configured = (process.env.BERRY_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
  if (configured) {
    try {
      const u = new URL(configured);
      return `${u.protocol === "https:" ? "wss:" : "ws:"}//${u.host}/ws/v1/client`;
    } catch {
      /* fall through to headers */
    }
  }
  const forwardedProto = (req.headers.get("x-forwarded-proto") ?? "").split(",")[0].trim().toLowerCase();
  const host = (req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "").split(",")[0].trim();
  if (!host) return null;
  let proto = forwardedProto;
  if (proto !== "https" && proto !== "http") {
    // Direct (non-proxied) access, e.g. http://127.0.0.1:3000 or LAN http://192.168.x.x:3000:
    // mirror the request URL's scheme so the browser talks WS back to this same host
    // (serve.ts proxies /ws/* to the hub).
    try {
      proto = new URL(req.url).protocol === "https:" ? "https" : "http";
    } catch {
      proto = "http";
    }
  }
  return `${proto === "https" ? "wss" : "ws"}://${host}/ws/v1/client`;
}

/**
 * Same-origin proxy to the hub. Forwards method, Authorization, content-type,
 * accept and request body; relays upstream status, content-type and body.
 * Response encoding headers (content-encoding/content-length) are dropped on
 * purpose: fetch decodes the body, so relaying them would break the client.
 */
async function proxyToHub(req: Request, url: URL): Promise<Response> {
  const target = new URL(url.pathname + url.search, HUB_URL);
  const headers = new Headers();
  const auth = req.headers.get("authorization");
  if (auth) headers.set("authorization", auth);
  const contentType = req.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);
  const accept = req.headers.get("accept");
  if (accept) headers.set("accept", accept);
  // Do not forward accept-encoding: ask for identity so the body we relay
  // matches the headers we relay.
  headers.set("accept-encoding", "identity");

  let body: ArrayBuffer | undefined;
  if (req.method !== "GET" && req.method !== "HEAD") {
    try {
      body = await req.arrayBuffer();
    } catch (err) {
      return jsonResponse(400, {
        error: { code: "invalid_body", message: `could not read request body: ${String(err)}` },
      });
    }
  }

  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: req.method,
      headers,
      body,
      redirect: "manual",
    });
  } catch (err) {
    return jsonResponse(502, {
      error: {
        code: "hub_unreachable",
        message: `web-next proxy could not reach hub at ${HUB_URL}: ${err instanceof Error ? err.message : String(err)}`,
      },
    });
  }

  const respHeaders = new Headers();
  const upstreamType = upstream.headers.get("content-type");
  if (upstreamType) respHeaders.set("content-type", upstreamType);
  for (const name of ["location", "etag", "last-modified"]) {
    const v = upstream.headers.get(name);
    if (v) respHeaders.set(name, v);
  }
  respHeaders.set("cache-control", "no-store");

  const hasBody =
    req.method !== "HEAD" && upstream.status !== 204 && upstream.status !== 304 && upstream.body !== null;
  return new Response(hasBody ? upstream.body : null, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: respHeaders,
  });
}

type WsProxyData = {
  target: string;
  up?: WebSocket;
  pending: (string | Uint8Array)[];
  closed?: boolean;
};

/** WS base for upstream hub derived from HUB_URL (`http→ws`, `https→wss`). */
function hubWsBase(): string | null {
  try {
    const u = new URL(HUB_URL);
    return `${u.protocol === "https:" ? "wss:" : "ws:"}//${u.host}`;
  } catch {
    return null;
  }
}

const server = Bun.serve<WsProxyData>({
  port: PORT,
  hostname: HOST,
  async fetch(req: Request, server): Promise<Response | undefined> {
    const url = new URL(req.url);
    const pathname = url.pathname;

    // WebSocket 透传（/ws/v1/client, /ws/v1/runner, /ws/v1/terminal）→ hub。
    if (pathname.startsWith("/ws/")) {
      const upgrade = (req.headers.get("upgrade") ?? "").toLowerCase();
      if (upgrade === "websocket") {
        const base = hubWsBase();
        if (!base) {
          return jsonResponse(500, { error: { code: "bad_hub_url", message: "cannot derive WS base from HUB_URL" } });
        }
        const target = `${base}${pathname}${url.search}`;
        if (server.upgrade(req, { data: { target, pending: [] } })) return undefined;
        return jsonResponse(400, { error: { code: "upgrade_failed", message: "websocket upgrade failed" } });
      }
    }

    // Default connection hints for the page (WS URL derived from HUB_URL).
    if ((req.method === "GET" || req.method === "HEAD") && pathname === "/config") {
      const body = { hubUrl: HUB_URL, wsUrl: publicWsUrl(req) ?? hubWsUrl(), apiBase: "", pkgBase: "/pkg" };
      if (req.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
        });
      }
      return jsonResponse(200, body);
    }

    // Same-origin proxy: hub REST + health.
    if (pathname === "/health" || pathname.startsWith("/api/")) {
      return proxyToHub(req, url);
    }

    // Static front-end.
    if (req.method === "GET" || req.method === "HEAD") {
      const resp = staticResponse(pathname);
      if (resp) {
        if (req.method === "HEAD") {
          return new Response(null, { status: resp.status, headers: resp.headers });
        }
        return resp;
      }
    }

    return jsonResponse(404, {
      error: { code: "not_found", message: `web-next: no route for ${req.method} ${pathname}` },
    });
  },
  websocket: {
    open(ws) {
      const data = ws.data;
      const up = new WebSocket(data.target);
      up.binaryType = "arraybuffer";
      data.up = up;
      up.onopen = () => {
        for (const m of data.pending.splice(0)) {
          try {
            up.send(m);
          } catch {
            /* upstream closed */
          }
        }
      };
      up.onmessage = (ev) => {
        try {
          ws.send(ev.data);
        } catch {
          /* client closed */
        }
      };
      up.onclose = (ev) => {
        data.closed = true;
        try {
          ws.close(ev.code || 1000, ev.reason || "");
        } catch {
          /* already closed */
        }
      };
      up.onerror = () => {
        try {
          ws.close(1011, "upstream_error");
        } catch {
          /* already closed */
        }
      };
    },
    message(ws, message) {
      const data = ws.data;
      const up = data.up;
      const payload: string | Uint8Array = typeof message === "string" ? message : new Uint8Array(message);
      if (!up) {
        data.pending.push(payload);
        return;
      }
      if (up.readyState === WebSocket.OPEN) {
        try {
          up.send(payload);
        } catch {
          /* ignore */
        }
      } else if (up.readyState === WebSocket.CONNECTING) {
        data.pending.push(payload);
      }
    },
    close(ws) {
      const data = ws.data;
      data.closed = true;
      try {
        data.up?.close();
      } catch {
        /* ignore */
      }
    },
  },
});

console.log(
  `[web-next] static=${HERE} pkg=${PKG_DIR} hub=${HUB_URL} listening on http://${HOST}:${server.port}`,
);