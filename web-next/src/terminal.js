// src/terminal.js — Berry terminal panel client (/ws/v1/terminal, protocol v1 §10).
//
// The hub exposes a small PTY channel for the client at:
//
//   ws://<hub-host>/ws/v1/terminal?token=<effective client token>&sessionId=<sid>
//
// (the URL is derived from the top connection bar's client WS URL by replacing
//  `/ws/v1/client` with `/ws/v1/terminal`; when the path is missing we build it
//  from the same host). `sessionId` is informational — the hub authorizes the
//  session carried by `terminal.open`.
//
// client -> hub frames (JSON `{method, params}`, no `id` needed):
//   terminal.open  {terminalId, sessionId, cols, rows, cwd?, shell?}
//   terminal.input {terminalId, data}   // data = base64(UTF-8 bytes), <= 64 KiB decoded
//   terminal.resize{terminalId, cols, rows}
//   terminal.close {terminalId}
//
// hub -> client notifications:
//   terminal.opened {terminalId, sessionId, cols, rows, shell?}
//   terminal.output {terminalId, data}  // data = base64(raw PTY bytes)
//   terminal.exit   {terminalId, exitCode?, signal?}
//   terminal.error  {terminalId?, code, message}
//     code: invalid_frame | session_not_found | runner_unavailable |
//           terminal_exists | terminal_not_found | terminal_failed | internal_error
//
// Thin-front-end limitations (on purpose, no xterm / no extra dependencies):
//   * Output is rendered in a plain <pre>; the most common ANSI escape
//     sequences (CSI SGR cursor/colour codes, OSC titles/hyperlinks, charset
//     selects) are stripped so `echo`/`pwd`/shell prompts stay readable.
//     Full-screen TUIs (vim, htop, less), colours, cursor movement, `\r`
//     progress overwrite and backspace overstrike are NOT emulated.
//   * Fixed geometry (cols 120 / rows 30). No resize handling and no scrollback
//     replay / reconnect reattach (the hub protocol itself does not implement
//     reattach: closing the WS kills the PTY; reopening starts a fresh shell).
//   * Output is capped at 200,000 characters; older output is dropped with a
//     visible truncation marker.
//   * On session switch / logout / client WS disconnect the terminal is closed
//     and the panel reset (the hub cleans up terminals of a dropped client WS).

/** Cap on accumulated terminal output text (characters; ~200 KB for ASCII). */
export const MAX_OUTPUT_CHARS = 200_000;

/** RFC 4648 base64 of the UTF-8 bytes of `text`. */
export function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(String(text ?? ""));
  let bin = "";
  // Chunked to avoid blowing the argument limit of String.fromCharCode.
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/** Decode standard base64 into raw bytes. Throws on malformed base64. */
export function base64ToBytes(data) {
  const bin = atob(String(data ?? ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * Rough ANSI escape stripping for display in a plain <pre>:
 *   - OSC sequences   ESC ] ... (BEL | ESC \)
 *   - CSI sequences   ESC [ params intermediates final
 *   - charset selects ESC ( X / ESC ) X
 *   - other 2-byte ESC sequences
 */
export function stripAnsi(text) {
  return String(text ?? "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[()][0-9A-Za-z]/g, "")
    .replace(/\x1b[@-_]/g, "");
}

/**
 * Derive the hub terminal WS endpoint from the client WS URL shown in the
 * connection bar: replace `/ws/v1/client` with `/ws/v1/terminal`; if the URL
 * has no `/ws/v1/...` path, build `/ws/v1/terminal` on the same host.
 */
export function deriveTerminalWsUrl(wsUrl) {
  if (!wsUrl || typeof wsUrl !== "string") return "";
  let u;
  try {
    u = new URL(wsUrl);
  } catch {
    return "";
  }
  let path = u.pathname || "";
  if (/\/ws\/v1\/client\/?$/.test(path)) {
    path = path.replace(/\/ws\/v1\/client\/?$/, "/ws/v1/terminal");
  } else if (/\/ws\/v1\/[^/]+\/?$/.test(path)) {
    path = path.replace(/\/ws\/v1\/[^/]+\/?$/, "/ws/v1/terminal");
  } else {
    path = "/ws/v1/terminal";
  }
  return `${u.protocol}//${u.host}${path}`;
}

/** Full terminal WS URL including `token` + `sessionId` query params. */
export function buildTerminalWsUrl(wsUrl, token, sessionId) {
  const base = deriveTerminalWsUrl(wsUrl);
  if (!base) return "";
  const qs = new URLSearchParams();
  if (token) qs.set("token", token);
  if (sessionId) qs.set("sessionId", sessionId);
  const q = qs.toString();
  return q ? `${base}?${q}` : base;
}

function randomId() {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    /* fall through */
  }
  return `term-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const STATUS_LABEL = {
  idle: "未连接",
  connecting: "连接中…",
  open: "已连接",
  exited: "已退出",
  error: "错误",
  closed: "已关闭",
};
const STATUS_TONE = {
  idle: "muted",
  connecting: "warn",
  open: "ok",
  exited: "muted",
  error: "bad",
  closed: "muted",
};

/**
 * TerminalPanel — owns the terminal WebSocket + panel DOM.
 *
 * `els`     : {toggleBtn, panel, output, input, sendBtn, closeBtn, status, exit, error}
 * `getContext()` must return `{ sessionId, token, wsUrl }` of the current
 *           identity / open session (read fresh on every connect / send).
 * `onToast(msg, tone)` optional UI feedback.
 */
export class TerminalPanel {
  constructor({ els, getContext, onToast } = {}) {
    this.els = els || {};
    this.getContext = typeof getContext === "function" ? getContext : () => ({});
    this.onToast = typeof onToast === "function" ? onToast : () => {};

    this.state = {
      visible: false,
      ws: null,
      wsGen: 0,
      terminalId: null,
      sessionId: null,
      status: "idle", // idle | connecting | open | exited | error | closed
      exitCode: null,
      signal: null,
      shell: null,
      error: null,
      output: "",
      inputEnabled: false,
      closingByUser: false,
      exitAppended: false,
    };
    this._closeTimer = null;
    this._decoder = new TextDecoder("utf-8");
    this._bound = false;
  }

  /** sessionId the active terminal belongs to (null when none). */
  get sessionId() {
    return this.state.sessionId;
  }

  /** True while the panel is visible or a terminal connection exists. */
  isActive() {
    return Boolean(this.state.visible || this.state.ws || this.state.terminalId);
  }

  /** Attach DOM event listeners (called once from main.js). */
  bind() {
    if (this._bound) return;
    this._bound = true;
    const { toggleBtn, input, sendBtn, closeBtn, output } = this.els;
    toggleBtn?.addEventListener("click", () => this.toggle());
    sendBtn?.addEventListener("click", () => this.sendInput());
    closeBtn?.addEventListener("click", () => this.closeUserInitiated());
    input?.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing) {
        ev.preventDefault();
        this.sendInput();
      }
    });
    output?.addEventListener("click", () => {
      if (this.state.inputEnabled && input && !input.disabled) input.focus();
    });
    this._sync();
  }

  // -------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------

  /** 终端 button: show + connect, or hide + close a live terminal, or reconnect. */
  toggle() {
    if (!this.state.visible) {
      this.startSession();
      return;
    }
    if (this._isLive()) {
      this.hideAndClose();
      return;
    }
    // Panel visible but terminal closed/exited/error: start a fresh shell.
    this.startSession();
  }

  _isLive() {
    const s = this.state;
    return Boolean(s.ws) && (s.status === "connecting" || s.status === "open");
  }

  /** Show the panel and open a terminal for the current session + token. */
  startSession() {
    const ctx = this.getContext() || {};
    const sessionId = ctx.sessionId;
    const token = ctx.token;
    if (!sessionId) {
      this.onToast("请先打开一个会话再开终端", "bad");
      return false;
    }
    if (!token) {
      this.onToast("缺少凭据：请先登录或填写 Client Token", "bad");
      return false;
    }
    const wsUrl = ctx.wsUrl || "";
    const target = buildTerminalWsUrl(wsUrl, token, sessionId);
    if (!target) {
      this.onToast("终端 WS URL 无效（请检查顶部 WS URL）", "bad");
      return false;
    }
    // Drop any previous connection without a close frame (already inactive).
    this._clearCloseTimer();
    this._closeSocket();

    const s = this.state;
    s.visible = true;
    s.sessionId = sessionId;
    s.terminalId = randomId();
    s.status = "connecting";
    s.exitCode = null;
    s.signal = null;
    s.shell = null;
    s.error = null;
    s.output = "";
    s.inputEnabled = false;
    s.closingByUser = false;
    s.exitAppended = false;
    this._decoder = new TextDecoder("utf-8");
    if (this.els.output) this.els.output.textContent = "";

    const gen = ++s.wsGen;
    let ws;
    try {
      ws = new WebSocket(target);
    } catch (err) {
      s.status = "error";
      s.error = `终端 WebSocket 创建失败: ${err?.message ?? err}`;
      this._sync();
      this.onToast(s.error, "bad");
      return false;
    }
    s.ws = ws;
    this._sync();

    ws.onopen = () => {
      if (gen !== s.wsGen) return;
      this._send({
        method: "terminal.open",
        params: {
          terminalId: s.terminalId,
          sessionId: s.sessionId,
          cols: 120,
          rows: 30,
        },
      });
    };
    ws.onmessage = (ev) => {
      if (gen !== s.wsGen) return;
      if (typeof ev.data !== "string") return;
      this._handleFrame(ev.data);
    };
    ws.onerror = () => {
      if (gen !== s.wsGen) return;
      // Browsers do not expose why the WS failed; onclose follows.
      if (!s.error) s.error = "终端 WebSocket 连接错误（token 无效 / runner 不可达 / hub 不可达？）";
    };
    ws.onclose = (ev) => {
      if (gen !== s.wsGen) return;
      s.ws = null;
      if (s.status === "closed" || s.status === "exited") return;
      if (s.closingByUser) {
        this._finalizeClosed(true);
        return;
      }
      const why =
        ev.code === 1006
          ? "握手/连接失败（token 无效或 hub 不可达？）"
          : `code ${ev.code}${ev.reason ? `: ${ev.reason}` : ""}`;
      s.status = "error";
      s.error = `终端 WS 已断开（${why}）`;
      s.inputEnabled = false;
      this._append(`[disconnected ${why}]\n`);
      this._sync();
    };
    return true;
  }

  /** 「关闭终端」: send terminal.close, wait briefly for terminal.exit, reset state. */
  closeUserInitiated() {
    const s = this.state;
    if (!s.visible && !s.ws) return;
    if (!this._isLive() || !s.terminalId) {
      this._finalizeClosed(false);
      return;
    }
    s.closingByUser = true;
    s.inputEnabled = false;
    this._send({ method: "terminal.close", params: { terminalId: s.terminalId } });
    this._sync();
    // Fallback: if the hub's `terminal.exit` never arrives, finish locally.
    this._clearCloseTimer();
    this._closeTimer = setTimeout(() => {
      this._closeTimer = null;
      if (s.closingByUser) this._finalizeClosed(false);
    }, 600);
  }

  /** Close + hide + clear everything (session switch / logout / client WS drop). */
  closeForContextChange() {
    const s = this.state;
    if (!s.visible && !s.ws && !s.terminalId && s.status === "idle") return;
    if (s.ws && s.ws.readyState === WebSocket.OPEN && s.terminalId && (s.status === "open" || s.status === "connecting")) {
      // Best effort: ask the hub to kill the PTY; the hub also cleans up on WS close.
      try {
        s.ws.send(JSON.stringify({ method: "terminal.close", params: { terminalId: s.terminalId } }));
      } catch {
        /* ignore */
      }
    }
    this._clearCloseTimer();
    this._closeSocket();
    s.visible = false;
    s.sessionId = null;
    s.terminalId = null;
    s.status = "idle";
    s.exitCode = null;
    s.signal = null;
    s.shell = null;
    s.error = null;
    s.output = "";
    s.inputEnabled = false;
    s.closingByUser = false;
    s.exitAppended = false;
    if (this.els.output) this.els.output.textContent = "";
    this._sync();
  }

  /** 终端 button toggle when the panel is visible with a live terminal. */
  hideAndClose() {
    const s = this.state;
    if (s.ws && s.ws.readyState === WebSocket.OPEN && s.terminalId) {
      try {
        s.ws.send(JSON.stringify({ method: "terminal.close", params: { terminalId: s.terminalId } }));
      } catch {
        /* ignore */
      }
    }
    this._clearCloseTimer();
    this._closeSocket();
    s.visible = false;
    s.sessionId = null;
    s.terminalId = null;
    s.status = "idle";
    s.exitCode = null;
    s.signal = null;
    s.shell = null;
    s.error = null;
    s.output = "";
    s.inputEnabled = false;
    s.closingByUser = false;
    s.exitAppended = false;
    if (this.els.output) this.els.output.textContent = "";
    this._sync();
  }

  /** Finish a user-requested close: close WS, clear terminal state, keep panel + output. */
  _finalizeClosed(fromExit) {
    const s = this.state;
    this._clearCloseTimer();
    this._closeSocket();
    const hadTerminal = Boolean(s.terminalId);
    s.terminalId = null;
    s.inputEnabled = false;
    s.closingByUser = false;
    s.status = "closed";
    if (!fromExit && hadTerminal && !s.exitAppended) {
      this._append("[closed]\n");
    }
    this._sync();
  }

  // -------------------------------------------------------------------------
  // inbound frames
  // -------------------------------------------------------------------------

  _handleFrame(text) {
    let frame;
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    if (!frame || typeof frame !== "object") return;
    const method = typeof frame.method === "string" ? frame.method : null;
    const p = frame.params && typeof frame.params === "object" ? frame.params : {};
    const s = this.state;

    switch (method) {
      case "terminal.opened": {
        // The hub generates the terminal id server-side (H-01/L-06) and
        // ignores the client-suggested one; adopt whatever it returns.
        if (typeof p.terminalId === "string" && p.terminalId) s.terminalId = p.terminalId;
        s.status = "open";
        s.inputEnabled = true;
        s.shell = typeof p.shell === "string" ? p.shell : null;
        s.error = null;
        this._sync();
        if (this.els.input && !this.els.input.disabled) this.els.input.focus();
        return;
      }
      case "terminal.output": {
        if (p.terminalId && s.terminalId && p.terminalId !== s.terminalId) return;
        let bytes;
        try {
          bytes = base64ToBytes(p.data);
        } catch {
          return;
        }
        const decoded = this._decoder.decode(bytes, { stream: true });
        if (!decoded) return;
        this._append(stripAnsi(decoded));
        return;
      }
      case "terminal.exit": {
        if (p.terminalId && s.terminalId && p.terminalId !== s.terminalId) return;
        const code = p.exitCode === null || p.exitCode === undefined ? "null" : String(p.exitCode);
        const sig = p.signal === null || p.signal === undefined ? "null" : String(p.signal);
        s.exitCode = p.exitCode ?? null;
        s.signal = p.signal ?? null;
        s.inputEnabled = false;
        this._append(`[exited code=${code} signal=${sig}]\n`);
        s.exitAppended = true;
        if (s.closingByUser) {
          this._finalizeClosed(true);
        } else {
          s.status = "exited";
          this._sync();
        }
        return;
      }
      case "terminal.error": {
        // Errors (including ones raised before `terminal.opened`, e.g.
        // too_many_terminals with no id) must always surface.
        const msg = `${p.code || "error"}: ${p.message || ""}`;
        s.error = msg;
        s.status = "error";
        s.inputEnabled = false;
        this._append(`[terminal.error ${msg}]\n`);
        this.onToast(`终端错误: ${msg}`, "bad");
        this._closeSocket();
        this._sync();
        return;
      }
      default:
        // RPC acks (`{id, result}` / `{id, error}`) carry no `method` — ignore.
        return;
    }
  }

  // -------------------------------------------------------------------------
  // outbound: input
  // -------------------------------------------------------------------------

  /** Send the input row contents to the PTY (always appends a newline). */
  sendInput() {
    const s = this.state;
    if (s.status !== "open" || !s.terminalId) return;
    if (!s.ws || s.ws.readyState !== WebSocket.OPEN) return;
    const text = this.els.input ? this.els.input.value : "";
    const data = utf8ToBase64(`${text}\n`);
    const ok = this._send({
      method: "terminal.input",
      params: { terminalId: s.terminalId, data },
    });
    if (!ok) return;
    if (this.els.input) {
      this.els.input.value = "";
      this.els.input.focus();
    }
  }

  // -------------------------------------------------------------------------
  // helpers + DOM sync
  // -------------------------------------------------------------------------

  _send(frame) {
    const s = this.state;
    if (!s.ws || s.ws.readyState !== WebSocket.OPEN) return false;
    try {
      s.ws.send(JSON.stringify(frame));
      return true;
    } catch (err) {
      s.error = `终端发送失败: ${err?.message ?? err}`;
      this._sync();
      return false;
    }
  }

  _append(text) {
    if (!text) return;
    const s = this.state;
    let next = s.output + text;
    if (next.length > MAX_OUTPUT_CHARS) {
      next = `[…输出过大，已截断前面 ${next.length - MAX_OUTPUT_CHARS} 字符…]\n` + next.slice(next.length - MAX_OUTPUT_CHARS);
    }
    s.output = next;
    if (this.els.output) {
      this.els.output.textContent = next;
      this.els.output.scrollTop = this.els.output.scrollHeight;
    }
  }

  _clearCloseTimer() {
    if (this._closeTimer !== null) {
      clearTimeout(this._closeTimer);
      this._closeTimer = null;
    }
  }

  _closeSocket() {
    const s = this.state;
    s.wsGen += 1; // invalidate handlers of the old socket
    const ws = s.ws;
    s.ws = null;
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

  _sync() {
    const s = this.state;
    const { panel, toggleBtn, status, exit, error, input, sendBtn, closeBtn } = this.els;
    if (panel) panel.hidden = !s.visible;
    if (toggleBtn) {
      toggleBtn.classList.toggle("active", s.visible);
      toggleBtn.setAttribute("aria-pressed", s.visible ? "true" : "false");
    }
    if (status) {
      const label = STATUS_LABEL[s.status] || s.status;
      status.className = `badge badge-${STATUS_TONE[s.status] || "muted"}`;
      status.textContent = s.status === "open" && s.shell ? `${label} · ${s.shell}` : label;
      status.title = s.terminalId ? `terminalId=${s.terminalId}${s.sessionId ? ` · sessionId=${s.sessionId}` : ""}` : "";
    }
    if (exit) {
      if (s.exitCode !== null || s.signal !== null) {
        exit.textContent = `exit code=${s.exitCode === null ? "null" : s.exitCode} · signal=${s.signal === null ? "null" : s.signal}`;
      } else {
        exit.textContent = "";
      }
    }
    if (error) {
      if (s.error) {
        error.hidden = false;
        error.textContent = s.error;
      } else {
        error.hidden = true;
        error.textContent = "";
      }
    }
    const canInput =
      s.status === "open" && s.inputEnabled && Boolean(s.ws) && s.ws.readyState === WebSocket.OPEN;
    if (input) {
      input.disabled = !canInput;
      input.placeholder = canInput
        ? "输入命令，Enter 发送（PTY，追加换行）"
        : s.status === "connecting"
          ? "等待 terminal.opened…"
          : s.status === "closed"
            ? "终端已关闭"
            : "终端未连接";
    }
    if (sendBtn) sendBtn.disabled = !canInput;
    if (closeBtn) closeBtn.disabled = !(s.visible && (s.status === "open" || s.status === "connecting" || s.status === "closed" || s.status === "exited" || s.status === "error"));
  }
}