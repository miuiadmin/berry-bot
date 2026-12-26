// src/main.js — wiring for Berry Web (M2/M3).
//
// Credentials (two switchable modes, top bar tabs):
//   * 账号登录 (account): username + password -> POST /api/v1/auth/login
//     -> {accessToken, expiresAt, user:{id,username,namespace}}. The
//     accessToken is stored in localStorage `berry_next_auth` and used as the
//     client bearer token for every REST call and the WS `?token=`. Identity
//     (username @ namespace) comes from GET /api/v1/auth/me. Logout posts
//     /api/v1/auth/logout and clears local state. 注册首个用户 -> POST
//     /api/v1/auth/register {username,password,namespace?} (allowed only while
//     no user exists, or with an admin token) then auto-login.
//   * 静态 Token（管理员） (token): BERRY_CLIENT_TOKEN typed in (old flow).
//     Also fed by `?token=` URL param.
//
// Search: sidebar box -> GET /api/v1/search?q=&limit=20 (or, when
// 「仅当前会话」 is checked, GET /api/v1/sessions/{id}/messages/search?q=).
// Results replace the session list until cleared. Snippets are rendered with
// <mark> built from text nodes only (see render.js).
//
// Top connection bar: WS URL, machine id, agent, status. Left sidebar: search
// + machines + sessions + 新建会话. Right pane: session header, status panel,
// permissions, timeline, composer.
//
// All REST calls are same-origin (`/api/v1/...`) and proxied by serve.ts to
// HUB_URL with `Authorization: Bearer <effective token>`. The WS connection
// goes directly to the hub (no CORS on WebSockets).

import { ApiError, CoreClient, apiFetch, formatApiError } from "./core-client.js";
import {
  clear,
  clearGoalDraft,
  clearPlanFeedbackDraft,
  h,
  renderConnStatus,
  renderComposer,
  renderMachines,
  renderPermissions,
  renderQueuePanel,
  renderQuestions,
  renderSearchResults,
  renderSessions,
  renderSessionHeader,
  renderStatusPanel,
  renderTimeline,
} from "./render.js";
import { TerminalPanel } from "./terminal.js";

const LS = {
  wsUrl: "berry.webnext.wsUrl",
  token: "berry.webnext.token", // static admin token (token mode only)
  machineId: "berry.webnext.machineId",
  agent: "berry.webnext.agent",
  authMode: "berry.webnext.authMode", // "account" | "token"
};
// Account session (accessToken + display hints). Kept separate from the
// static token key so the two credential modes never clobber each other.
const AUTH_LS_KEY = "berry_next_auth";

const FALLBACK_WS_URL = "ws://127.0.0.1:8787/ws/v1/client";

const params = new URLSearchParams(location.search);
const $ = (id) => document.getElementById(id);

let client = null;
let authBusy = false;

function freshSearch() {
  return {
    query: "",
    loading: false,
    error: null,
    results: null, // {sessions, messages, scoped} | null
    scopeCurrent: false,
    scopedSessionId: null,
    requestSeq: 0,
  };
}

const state = {
  wsUrl: FALLBACK_WS_URL,
  defaultWsUrl: FALLBACK_WS_URL,
  authMode: "account", // "account" | "token"
  staticToken: "", // token input value (token mode)
  token: "", // effective bearer token currently applied to REST/WS
  account: null, // {accessToken, username, namespace, userId, expiresAt}
  identity: null, // {scopes:"admin"} | {scopes:"client", username, namespace, userId}
  identityInvalid: false,
  identityKey: null, // "<mode>:<token>" the identity/list state belongs to
  authError: null,
  machineId: "m1",
  agent: "mock",
  machineExplicit: false,
  sessions: [],
  machines: [],
  selectedSessionId: null,
  sessionMeta: null,
  optimistic: [], // [{clientMessageId, text, createdAt}]
  permissionBusy: null, // requestId currently being answered
  // ---- questions (M3 interactive cards, POST /questions/{requestId}) ----
  questionBusy: null, // requestId currently being POSTed
  questionErrors: {}, // `${sid}:${requestId}` -> inline error (card kept for retry)
  questionAwaiting: {}, // `${sid}:${requestId}` -> true after 202 until resolved/cancelled event
  questionSubmitted: {}, // `${sid}:${requestId}` -> {kind, answers, prompt}
  questionSnapshots: {}, // `${sid}:${requestId}` -> {prompt} (for outcome lines)
  questionPendingSeen: {}, // `${sid}:${requestId}` -> true while the card/episode is live
  questionOutcomes: [], // [{sessionId, requestId, prompt, resolution, reason, answers, at}]
  questionOutcomeKeys: new Set(), // dedupe outcomes within the current episode
  composerError: null,
  sending: false,
  listError: null,
  search: freshSearch(),
  // ---- M4: new-session agent / model catalog ----
  models: [], // ModelInfo[] for newSessionAgent
  modelsAgent: null, // agent the list was fetched for
  modelsLoading: false,
  modelsRequestSeq: 0,
  newSessionAgent: "mock",
  newSessionModel: "", // selected model id ("" = 默认（不指定）)
  // ---- M4: queued prompts panel ----
  queue: {
    sessionId: null,
    items: [],
    loading: false,
    error: null, // load error (GET queue)
    actionError: null, // last cancel/steer error (kept across refresh)
    busyId: null, // clientMessageId currently being cancelled/steered
    rowErrors: {}, // clientMessageId -> inline error
    requestSeq: 0,
    lastRefreshedAt: null,
  },
  // ---- M4: fork / rewind controls ----
  sessionAction: { busy: null, error: null, note: null },
  // ---- daily UX: title editor / pin / archive / read state ----
  sessionsFilter: "all", // archived filter: all | exclude | archived
  titleDraft: { sessionId: null, value: "", dirty: false },
  sessionManage: { busy: null },
  rewind: { sessionId: null, dirty: false, value: "0" },
  // ---- M4: usage summary (defensive; hidden on 404/5xx/network) ----
  usage: { sessionId: null, data: null, requestSeq: 0 },
  // ---- M5: session mode / goal / plan controls ----
  modeDraft: { sessionId: null, permissionMode: null, interactionMode: null },
  modeAction: { busy: false, error: null, note: null },
  goalAction: { busy: false, error: null },
  planAction: { planId: null, busy: false, error: null },
};

const els = {
  wsUrl: $("ws-url"),
  token: $("client-token"),
  machineId: $("machine-id"),
  agent: $("agent"),
  tag: $("tag"),
  connectBtn: $("connect-btn"),
  connStatus: $("conn-status"),
  connDetail: $("conn-detail"),
  identityBadge: $("identity-badge"),
  tabAccount: $("tab-account"),
  tabToken: $("tab-token"),
  authAccountPanel: $("auth-account-panel"),
  authTokenPanel: $("auth-token-panel"),
  accountLoginForm: $("account-login-form"),
  accountLoggedIn: $("account-logged-in"),
  accountWho: $("account-who"),
  authError: $("auth-error"),
  loginUsername: $("login-username"),
  loginPassword: $("login-password"),
  registerNamespace: $("register-namespace"),
  loginBtn: $("login-btn"),
  registerBtn: $("register-btn"),
  logoutBtn: $("logout-btn"),
  searchInput: $("search-input"),
  searchBtn: $("search-btn"),
  searchClearBtn: $("search-clear-btn"),
  searchCurrent: $("search-current-session"),
  searchScopeLabel: $("search-scope-label"),
  searchPanel: $("search-panel"),
  searchStatus: $("search-status"),
  searchResults: $("search-results"),
  machinesList: $("machines-list"),
  sessionsList: $("sessions-list"),
  refreshMachinesBtn: $("refresh-machines-btn"),
  refreshSessionsBtn: $("refresh-sessions-btn"),
  newSessionMachine: $("new-session-machine"),
  newSessionAgent: $("new-session-agent"),
  newSessionModel: $("new-session-model"),
  newSessionBtn: $("new-session-btn"),
  sessionsArchivedFilter: $("sessions-archived-filter"),
  sessionHeader: $("session-header"),
  sessionTitleBar: $("session-title-bar"),
  sessionTitleInput: $("session-title-input"),
  sessionTitleSaveBtn: $("session-title-save-btn"),
  sessionTitleNote: $("session-title-note"),
  modeBar: $("mode-bar"),
  modePermission: $("mode-permission"),
  modeInteraction: $("mode-interaction"),
  modeApplyBtn: $("mode-apply-btn"),
  modeNote: $("mode-note"),
  modeError: $("mode-error"),
  sessionActions: $("session-actions"),
  forkBtn: $("fork-btn"),
  rewindSeq: $("rewind-seq"),
  rewindBtn: $("rewind-btn"),
  pinSessionBtn: $("pin-session-btn"),
  archiveSessionBtn: $("archive-session-btn"),
  deleteSessionBtn: $("delete-session-btn"),
  sessionActionError: $("session-action-error"),
  sessionActionNote: $("session-action-note"),
  scrollArea: $("scroll-area"),
  statusPanel: $("status-panel"),
  permissionsPanel: $("permissions-panel"),
  questionsPanel: $("questions-panel"),
  queuePanel: $("queue-panel"),
  terminalToggleBtn: $("terminal-toggle-btn"),
  terminalPanel: $("terminal-panel"),
  terminalOutput: $("terminal-output"),
  terminalInput: $("terminal-input"),
  terminalSendBtn: $("terminal-send-btn"),
  terminalCloseBtn: $("terminal-close-btn"),
  terminalStatus: $("terminal-status"),
  terminalExit: $("terminal-exit"),
  terminalError: $("terminal-error"),
  timeline: $("timeline"),
  composer: $("composer"),
  composerError: $("composer-error"),
  promptInput: $("prompt-input"),
  sendBtn: $("send-btn"),
  cancelBtn: $("cancel-btn"),
  toast: $("toast"),
};

// Terminal panel (/ws/v1/terminal): owns its own WS + DOM; reads the current
// sessionId / effective token / client WS URL fresh on every connect/send.
const terminal = new TerminalPanel({
  els: {
    toggleBtn: els.terminalToggleBtn,
    panel: els.terminalPanel,
    output: els.terminalOutput,
    input: els.terminalInput,
    sendBtn: els.terminalSendBtn,
    closeBtn: els.terminalCloseBtn,
    status: els.terminalStatus,
    exit: els.terminalExit,
    error: els.terminalError,
  },
  getContext: () => ({
    sessionId: state.selectedSessionId,
    token: state.token || effectiveToken(),
    wsUrl: state.wsUrl || state.defaultWsUrl,
  }),
  onToast: (msg, tone) => toast(msg, tone),
});

// ---------------------------------------------------------------------------
// localStorage helpers
// ---------------------------------------------------------------------------

function readStore(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStore(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode etc. */
  }
}

function removeStore(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

function readAccount() {
  try {
    const raw = localStorage.getItem(AUTH_LS_KEY);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (!obj || typeof obj.accessToken !== "string" || !obj.accessToken) return null;
    return {
      accessToken: obj.accessToken,
      username: typeof obj.username === "string" ? obj.username : "",
      namespace: typeof obj.namespace === "string" && obj.namespace ? obj.namespace : "default",
      userId: obj.userId ?? null,
      expiresAt: obj.expiresAt ?? null,
    };
  } catch {
    return null;
  }
}

function writeAccount(account) {
  writeStore(AUTH_LS_KEY, JSON.stringify(account));
}

function clearAccount() {
  state.account = null;
  removeStore(AUTH_LS_KEY);
}

function persist() {
  writeStore(LS.wsUrl, state.wsUrl);
  writeStore(LS.token, state.staticToken);
  writeStore(LS.machineId, state.machineId);
  writeStore(LS.agent, state.agent);
  writeStore(LS.authMode, state.authMode);
}

/** Token the current auth mode would use once applied. */
function effectiveToken() {
  if (state.authMode === "account") return state.account ? state.account.accessToken : "";
  return state.staticToken;
}

// ---------------------------------------------------------------------------
// toast + render scheduling
// ---------------------------------------------------------------------------

let toastTimer = null;
function toast(message, tone = "info") {
  const el = els.toast;
  if (!el) return;
  el.textContent = message;
  el.className = `toast${tone === "bad" ? " toast-bad" : tone === "ok" ? " toast-ok" : ""}`;
  el.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 3500);
}

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (cb) => setTimeout(cb, 16);
  raf(() => {
    renderQueued = false;
    render();
  });
}

function showFatal(message) {
  if (els.composerError) {
    els.composerError.hidden = false;
    els.composerError.textContent = message;
  }
  if (els.timeline) {
    clear(els.timeline);
    els.timeline.appendChild(h("div", { class: "composer-error" }, message));
  }
  console.error(message);
}

// ---------------------------------------------------------------------------
// auth UI rendering
// ---------------------------------------------------------------------------

function renderAuthUi() {
  const mode = state.authMode;
  const isAccount = mode === "account";
  if (els.tabAccount) {
    els.tabAccount.classList.toggle("active", isAccount);
    els.tabAccount.setAttribute("aria-selected", isAccount ? "true" : "false");
  }
  if (els.tabToken) {
    els.tabToken.classList.toggle("active", !isAccount);
    els.tabToken.setAttribute("aria-selected", !isAccount ? "true" : "false");
  }
  if (els.authAccountPanel) els.authAccountPanel.hidden = !isAccount;
  if (els.authTokenPanel) els.authTokenPanel.hidden = isAccount;

  const loggedIn = Boolean(state.account && state.account.accessToken);
  if (els.accountLoginForm) els.accountLoginForm.hidden = loggedIn;
  if (els.accountLoggedIn) els.accountLoggedIn.hidden = !loggedIn;
  if (loggedIn && els.accountWho) {
    const idn = state.identity && state.identity.scopes === "client" ? state.identity : null;
    const name = idn?.username || state.account.username || "?";
    const ns = idn?.namespace || state.account.namespace || "default";
    els.accountWho.textContent = `${name} @ ${ns}`;
  }
  if (els.authError) {
    if (state.authError) {
      els.authError.hidden = false;
      els.authError.textContent = state.authError;
    } else {
      els.authError.hidden = true;
      els.authError.textContent = "";
    }
  }
  if (els.loginBtn) els.loginBtn.disabled = authBusy;
  if (els.registerBtn) els.registerBtn.disabled = authBusy;
  if (els.logoutBtn) els.logoutBtn.disabled = authBusy;

  // Status-bar identity badge (visible in both modes).
  let text = "未登录";
  let tone = "muted";
  let title = "当前身份";
  if (!isAccount) {
    if (!state.token) {
      text = state.staticToken ? "token 未连接" : "未设置 token";
    } else if (state.identityInvalid) {
      text = "token 无效";
      tone = "bad";
      title = "静态 token 被 hub 拒绝（401）";
    } else if (state.identity?.scopes === "admin") {
      text = "admin（管理员）";
      tone = "info";
      title = "静态管理员 token（可访问所有 namespace）";
    } else if (state.identity?.scopes === "client") {
      text = `${state.identity.username} @ ${state.identity.namespace}`;
      tone = "info";
    } else {
      text = "验证身份中…";
    }
  } else if (loggedIn) {
    const idn = state.identity && state.identity.scopes === "client" ? state.identity : null;
    const name = idn?.username || state.account.username || "?";
    const ns = idn?.namespace || state.account.namespace || "default";
    text = `${name} @ ${ns}`;
    tone = "info";
    title = `账号登录 · user ${name} · namespace ${ns}`;
  }
  if (els.identityBadge) {
    els.identityBadge.textContent = text;
    els.identityBadge.className = `badge badge-${tone}`;
    els.identityBadge.title = title;
  }
}

// ---------------------------------------------------------------------------
// search UI plumbing
// ---------------------------------------------------------------------------

function searchActive() {
  const s = state.search;
  return Boolean(s.query || s.loading || s.error || s.results);
}

function resetSearchState() {
  const seq = state.search ? state.search.requestSeq + 1 : 1;
  state.search = freshSearch();
  state.search.requestSeq = seq;
  if (els.searchInput) els.searchInput.value = "";
  if (els.searchCurrent) els.searchCurrent.checked = false;
}

function renderSearchUi() {
  const active = searchActive();
  if (els.searchPanel) els.searchPanel.hidden = !active;
  if (els.searchClearBtn) els.searchClearBtn.hidden = !active;
  if (els.searchScopeLabel) els.searchScopeLabel.hidden = !state.selectedSessionId;
  if (els.sessionsList) els.sessionsList.hidden = active;
  renderSearchResults(els.searchStatus, els.searchResults, {
    search: state.search,
    selectedSessionId: state.selectedSessionId,
    onOpenSession: (sid) => {
      openSearchSession(sid);
    },
  });
}

async function runSearch() {
  const q = els.searchInput.value.trim();
  if (!q) {
    clearSearch();
    return;
  }
  const seq = (state.search.requestSeq || 0) + 1;
  const base = { query: q, loading: true, error: null, results: null, scopeCurrent: false, scopedSessionId: null, requestSeq: seq };
  if (q.length > 200) {
    state.search = { ...base, loading: false, error: "搜索词过长（最多 200 字符）" };
    scheduleRender();
    return;
  }
  if (!state.token) {
    state.search = { ...base, loading: false, error: "请先登录或填写 token 后再搜索" };
    scheduleRender();
    return;
  }
  const wantScoped = Boolean(els.searchCurrent && els.searchCurrent.checked);
  const sid = state.selectedSessionId;
  if (wantScoped && !sid) {
    state.search = { ...base, loading: false, error: "「仅当前会话」需要先打开一个会话（或取消勾选）" };
    scheduleRender();
    return;
  }
  state.search = { ...base, scopeCurrent: wantScoped, scopedSessionId: wantScoped ? sid : null };
  scheduleRender();
  try {
    const path = wantScoped
      ? `/api/v1/sessions/${encodeURIComponent(sid)}/messages/search?q=${encodeURIComponent(q)}&limit=20`
      : `/api/v1/search?q=${encodeURIComponent(q)}&limit=20`;
    const data = await apiFetch(path, { token: state.token });
    if (state.search.requestSeq !== seq) return; // superseded by a newer search / clear
    state.search.loading = false;
    state.search.error = null;
    state.search.results = {
      sessions: data && Array.isArray(data.sessions) ? data.sessions : [],
      messages: data && Array.isArray(data.messages) ? data.messages : [],
      scoped: wantScoped,
    };
    scheduleRender();
  } catch (err) {
    if (state.search.requestSeq !== seq) return;
    state.search.loading = false;
    if (err instanceof ApiError && err.status === 401 && state.authMode === "account") {
      toast("登录已失效，请重新登录", "bad");
      await handleAccountExpired();
      return;
    }
    state.search.error = `搜索失败：${formatApiError(err)}`;
    scheduleRender();
  }
}

function clearSearch() {
  resetSearchState();
  scheduleRender();
}

async function openSearchSession(sessionId) {
  if (!sessionId) return;
  await openSession(sessionId);
  // Keep the search results visible; refresh the (hidden) session list so the
  // opened session is present once the search is cleared.
  refreshSessions();
}

// ---------------------------------------------------------------------------
// questions (M3): answer / decline REST + outcome status lines
// ---------------------------------------------------------------------------

function qkey(sessionId, requestId) {
  return `${sessionId}:${requestId}`;
}

/**
 * Core `StateChange` for question_resolved / question_cancelled carries only
 * requestId (no answers), so the submitted answers come from
 * `questionSubmitted` (recorded after the 202 response). Used both for live
 * events and for the "question vanished via resync / snapshot" fallback.
 */
function recordQuestionOutcome(sessionId, requestId, resolution, reason) {
  if (!sessionId || !requestId) return;
  const key = qkey(sessionId, requestId);
  if (state.questionOutcomeKeys.has(key)) {
    delete state.questionAwaiting[key];
    return;
  }
  state.questionOutcomeKeys.add(key);
  const submitted = state.questionSubmitted[key] || null;
  const snap = state.questionSnapshots[key] || null;
  state.questionOutcomes.push({
    sessionId,
    requestId,
    prompt: (submitted && submitted.prompt) || (snap && snap.prompt) || "",
    resolution,
    reason: reason || null,
    answers: submitted && submitted.kind === "answer" ? submitted.answers : null,
    at: Date.now(),
  });
  if (state.questionOutcomes.length > 40) {
    state.questionOutcomes.splice(0, state.questionOutcomes.length - 40);
  }
  delete state.questionErrors[key];
  delete state.questionAwaiting[key];
  delete state.questionPendingSeen[key];
}

/** Fresh pending-question episode (requestId can repeat across turns). */
function resetQuestionEpisode(key) {
  state.questionOutcomeKeys.delete(key);
  delete state.questionAwaiting[key];
  delete state.questionErrors[key];
  delete state.questionSubmitted[key];
}

/** Core state-change hook (question.resolved / question.cancelled events). */
function handleCoreChanges(changes) {
  if (!Array.isArray(changes) || !changes.length) return;
  for (const ch of changes) {
    if (!ch || typeof ch !== "object") continue;
    if (ch.type === "question_resolved") {
      recordQuestionOutcome(ch.sessionId, ch.requestId, "resolved", null);
    } else if (ch.type === "question_cancelled") {
      recordQuestionOutcome(ch.sessionId, ch.requestId, "cancelled", ch.reason || null);
    } else if (ch.type === "session_mode_changed") {
      if (!ch.sessionId || ch.sessionId !== state.selectedSessionId) continue;
      const meta = (client && client.sessionMeta) || state.sessionMeta;
      if (meta && typeof meta === "object") {
        const next = { ...meta };
        if (ch.permissionMode) next.permissionMode = ch.permissionMode;
        if (ch.interactionMode) next.interactionMode = ch.interactionMode;
        state.sessionMeta = next;
        if (client) client.sessionMeta = next;
      }
      // The event is authoritative: drop pending select drafts so the bar
      // reflects the new effective mode.
      state.modeDraft = { sessionId: ch.sessionId, permissionMode: null, interactionMode: null };
    } else if (ch.type === "session_title_changed") {
      const sid = ch.sessionId;
      const title = typeof ch.title === "string" ? ch.title : "";
      if (!sid) continue;
      state.sessions = state.sessions.map((s) => (s.id === sid ? { ...s, title } : s));
      if (sid === state.selectedSessionId) {
        const meta = (client && client.sessionMeta) || state.sessionMeta;
        if (meta && typeof meta === "object") {
          const next = { ...meta, title };
          state.sessionMeta = next;
          if (client) client.sessionMeta = next;
        }
        if (state.titleDraft.sessionId === sid && !state.titleDraft.dirty) {
          state.titleDraft.value = title;
        }
      }
    }
  }
}

/** M4: prompt.* / turn.* / usage.* changes drive debounced queue + usage refreshes. */
function noteCoreChanges(changes) {
  if (!Array.isArray(changes) || !changes.length) return;
  let queue = false;
  let usage = false;
  let sawSelectedActivity = false;
  for (const ch of changes) {
    if (!ch || typeof ch.type !== "string") continue;
    const t = ch.type;
    if (t.startsWith("prompt") || t === "turn_started" || t === "turn_ended") queue = true;
    if (t === "usage_changed" || t === "message_settled" || t === "turn_ended") usage = true;
    if (state.selectedSessionId && ch.sessionId === state.selectedSessionId) {
      sawSelectedActivity = true;
    }
  }
  if (queue) scheduleQueueRefresh(200);
  if (usage) scheduleUsageRefresh(700);
  if (sawSelectedActivity) scheduleMarkRead(state.selectedSessionId);
}

/**
 * Track the pending questions of the open session. If a previously pending
 * question disappears from the view without a core change event (e.g. a
 * resync/snapshot dropped it), still remove the card and append a status line.
 */
function reconcileQuestionPresence(sessionId, questions) {
  if (!sessionId) return;
  const prefix = `${sessionId}:`;
  const currentIds = new Set();
  for (const q of questions) {
    if (!q || !q.requestId) continue;
    const key = qkey(sessionId, q.requestId);
    currentIds.add(q.requestId);
    state.questionSnapshots[key] = { prompt: q.prompt || "" };
    if (!state.questionPendingSeen[key]) {
      // A fresh pending episode. requestIds can repeat across turns (the mock
      // agent always uses `q-req-1`), so clear the previous episode's outcome
      // dedupe / submitted snapshot / awaiting flag.
      resetQuestionEpisode(key);
      state.questionPendingSeen[key] = true;
    }
  }
  for (const k of Object.keys(state.questionSnapshots)) {
    if (!k.startsWith(prefix)) continue;
    const rid = k.slice(prefix.length);
    if (!currentIds.has(rid)) {
      if (state.questionPendingSeen[k]) {
        if (!state.questionOutcomeKeys.has(k)) {
          recordQuestionOutcome(sessionId, rid, "closed", "removed");
        }
        delete state.questionPendingSeen[k];
      }
      delete state.questionSnapshots[k];
    }
  }
}

/**
 * POST the answer (or decline) for one pending question.
 *   kind === "answer": body {answers: <object>} -> runner accepts -> question.resolved
 *   kind === "decline": body {answers: null}    -> runner declines -> question.cancelled{reason:"declined"}
 * Errors (409 runner_unavailable / 404 session_not_found / 401) are shown
 * inline on the card and leave it retryable.
 */
async function respondQuestionCard(requestId, { kind, answers }) {
  const sid = state.selectedSessionId;
  if (!sid || !requestId) return;
  const key = qkey(sid, requestId);
  if (state.questionBusy || state.questionAwaiting[key]) return;
  if (!state.token) {
    state.questionErrors[key] = "缺少凭据：请先登录或填写 Client Token";
    scheduleRender();
    return;
  }
  state.questionBusy = requestId;
  delete state.questionErrors[key];
  const snap = state.questionSnapshots[key];
  // Record the submitted payload BEFORE the POST: the runner emits
  // question.resolved / question.cancelled as soon as it processes the
  // command, and that WS event can beat the HTTP response back to the UI.
  // recordQuestionOutcome() reads these answers; if the POST fails we roll
  // this back so the card stays retryable.
  state.questionSubmitted[key] = {
    kind,
    answers: kind === "answer" ? answers : null,
    prompt: (snap && snap.prompt) || "",
  };
  scheduleRender();
  try {
    const resp = await client.respondQuestion(sid, requestId, kind === "decline" ? null : answers);
    // Only mark awaiting if the outcome event has not arrived already.
    if (!state.questionOutcomeKeys.has(key)) state.questionAwaiting[key] = true;
    // If the outcome event already arrived, its status line was recorded
    // without our answers snapshot (only prompt); fill it in retroactively.
    const recorded = state.questionOutcomes.find((o) => o.sessionId === sid && o.requestId === requestId);
    if (recorded && kind === "answer" && recorded.answers === null) recorded.answers = answers;
    if (kind === "decline") {
      toast(`已发送拒绝/跳过（202 ${resp?.state ?? "dispatched"}），等待 question.cancelled…`, "ok");
    } else {
      toast(`已提交回答（202 ${resp?.state ?? "dispatched"}），等待 question.resolved…`, "ok");
    }
  } catch (err) {
    delete state.questionSubmitted[key];
    const verb = kind === "decline" ? "拒绝" : "提交回答";
    state.questionErrors[key] = `${verb}失败: ${formatApiError(err)}（卡片保留，可重试）`;
    toast(`${verb}失败: ${formatApiError(err)}`, "bad");
  } finally {
    state.questionBusy = null;
    scheduleRender();
  }
}

// ---------------------------------------------------------------------------
// M4: new-session machine / agent / model selection
// ---------------------------------------------------------------------------

/** Rebuild `#new-session-machine` from state.machines (online first). */
function syncNewSessionMachineSelect() {
  const sel = els.newSessionMachine;
  if (!sel) return;
  clear(sel);
  const machines = Array.isArray(state.machines) ? state.machines.slice() : [];
  machines.sort((a, b) => {
    const ao = a && a.onlineState === "online" ? 0 : 1;
    const bo = b && b.onlineState === "online" ? 0 : 1;
    return ao - bo;
  });
  if (!machines.length) {
    const fallback = state.machineId || "m1";
    sel.appendChild(h("option", { value: fallback }, `${fallback}（未发现机器）`));
    sel.value = fallback;
    return;
  }
  for (const m of machines) {
    if (!m || !m.id) continue;
    const label = m.onlineState ? `${m.id} · ${m.onlineState}` : m.id;
    sel.appendChild(h("option", { value: m.id }, label));
  }
  const has = machines.some((m) => m && m.id === state.machineId);
  if (!has) {
    const online = machines.find((m) => m && m.onlineState === "online") || machines[0];
    if (online && online.id) {
      state.machineId = online.id;
      if (els.machineId) els.machineId.value = online.id;
    }
  }
  sel.value = state.machineId;
}

/** Rebuild `#new-session-model` from state.models; keeps the selection when
 *  the model is still offered, otherwise resets to 默认（不指定）. */
function syncNewSessionModelSelect() {
  const sel = els.newSessionModel;
  if (!sel) return;
  const keep = state.newSessionModel || "";
  clear(sel);
  sel.appendChild(h("option", { value: "" }, "默认（不指定）"));
  const models = Array.isArray(state.models) ? state.models : [];
  for (const m of models) {
    if (!m || !m.id) continue;
    const labelBits = [m.name && m.name !== m.id ? `${m.name} · ${m.id}` : m.id];
    if (m.provider) labelBits.push(m.provider);
    if (Array.isArray(m.agents) && m.agents.length) labelBits.push(m.agents.join("/"));
    else labelBits.push("通用");
    sel.appendChild(
      h(
        "option",
        { value: m.id, title: m.description || m.id, dataset: { modelId: m.id } },
        labelBits.join(" · "),
      ),
    );
  }
  const ok = keep && models.some((m) => m && m.id === keep);
  state.newSessionModel = ok ? keep : "";
  sel.value = state.newSessionModel;
}

/** GET /api/v1/models?agent=<agent> (agent change / after login). Failure is
 *  silent: the dropdown degrades to just「默认（不指定）」. */
async function refreshModels(agent = state.newSessionAgent) {
  if (!state.token) return;
  const ag = String(agent ?? "").trim();
  state.modelsAgent = ag;
  state.modelsLoading = true;
  const seq = (state.modelsRequestSeq += 1);
  try {
    const data = await apiFetch(`/api/v1/models${ag ? `?agent=${encodeURIComponent(ag)}` : ""}`, {
      token: state.token,
    });
    if (seq !== state.modelsRequestSeq) return;
    state.models = data && Array.isArray(data.models) ? data.models : [];
  } catch {
    if (seq !== state.modelsRequestSeq) return;
    // 静默退化：仅保留「默认（不指定）」
    state.models = [];
  } finally {
    if (seq === state.modelsRequestSeq) {
      state.modelsLoading = false;
      syncNewSessionModelSelect();
      scheduleRender();
    }
  }
}

let modelsDebounce = null;
function scheduleModelsRefresh() {
  if (modelsDebounce) clearTimeout(modelsDebounce);
  modelsDebounce = setTimeout(() => {
    modelsDebounce = null;
    refreshModels(state.newSessionAgent);
  }, 250);
}

// ---------------------------------------------------------------------------
// M4: queued prompts panel (GET /queue, cancel, steer, 2s polling)
// ---------------------------------------------------------------------------

const QUEUE_POLL_MS = 2000;
let queueDebounce = null;
let queuePollTimer = null;

function resetQueueForSession(sid) {
  if (queueDebounce) {
    clearTimeout(queueDebounce);
    queueDebounce = null;
  }
  state.queue.sessionId = sid || null;
  state.queue.items = [];
  state.queue.loading = false;
  state.queue.error = null;
  state.queue.actionError = null;
  state.queue.busyId = null;
  state.queue.rowErrors = {};
  state.queue.requestSeq += 1;
  state.queue.lastRefreshedAt = null;
}

function scheduleQueueRefresh(delay = 300) {
  if (queueDebounce) clearTimeout(queueDebounce);
  queueDebounce = setTimeout(() => {
    queueDebounce = null;
    refreshQueue();
  }, delay);
}

async function refreshQueue() {
  const sid = state.selectedSessionId;
  if (!sid || !state.token) return;
  if (state.queue.sessionId !== sid) resetQueueForSession(sid);
  const seq = (state.queue.requestSeq += 1);
  state.queue.loading = true;
  try {
    const data = await apiFetch(`/api/v1/sessions/${encodeURIComponent(sid)}/queue`, {
      token: state.token,
    });
    if (state.selectedSessionId !== sid || seq !== state.queue.requestSeq) return;
    state.queue.items = data && Array.isArray(data.items) ? data.items : [];
    state.queue.error = null;
    state.queue.lastRefreshedAt = Date.now();
  } catch (err) {
    if (state.selectedSessionId !== sid || seq !== state.queue.requestSeq) return;
    state.queue.error = `加载队列失败: ${formatApiError(err)}`;
  } finally {
    if (state.selectedSessionId === sid && seq === state.queue.requestSeq) {
      state.queue.loading = false;
      scheduleRender();
    }
  }
}

function startQueuePolling() {
  if (queuePollTimer !== null) return;
  queuePollTimer = setInterval(() => {
    if (typeof document !== "undefined" && document.hidden) return; // 页面隐藏时停
    if (!state.selectedSessionId || !state.token) return;
    if (state.queue.busyId) return;
    refreshQueue();
  }, QUEUE_POLL_MS);
}

async function cancelQueuedPrompt(clientMessageId) {
  const sid = state.selectedSessionId;
  if (!sid || !clientMessageId || state.queue.busyId) return;
  if (!state.token) {
    state.queue.actionError = "缺少凭据：请先登录或填写 Client Token";
    scheduleRender();
    return;
  }
  state.queue.busyId = clientMessageId;
  state.queue.actionError = null;
  delete state.queue.rowErrors[clientMessageId];
  scheduleRender();
  try {
    const resp = await apiFetch(
      `/api/v1/sessions/${encodeURIComponent(sid)}/queue/${encodeURIComponent(clientMessageId)}/cancel`,
      { method: "POST", token: state.token },
    );
    toast(`已取消排队 prompt（${resp?.state ?? "cancelled"}）`, "ok");
  } catch (err) {
    const msg = `取消排队失败: ${formatApiError(err)}`;
    if (state.selectedSessionId === sid) {
      state.queue.rowErrors[clientMessageId] = msg;
      state.queue.actionError = msg;
    }
    toast(msg, "bad");
  } finally {
    if (state.selectedSessionId === sid) {
      state.queue.busyId = null;
      scheduleRender();
      refreshQueue();
    }
  }
}

async function steerQueuedPrompt(clientMessageId) {
  const sid = state.selectedSessionId;
  if (!sid || !clientMessageId || state.queue.busyId) return;
  if (!state.token) {
    state.queue.actionError = "缺少凭据：请先登录或填写 Client Token";
    scheduleRender();
    return;
  }
  state.queue.busyId = clientMessageId;
  state.queue.actionError = null;
  delete state.queue.rowErrors[clientMessageId];
  scheduleRender();
  try {
    const resp = await apiFetch(
      `/api/v1/sessions/${encodeURIComponent(sid)}/queue/${encodeURIComponent(clientMessageId)}/steer`,
      { method: "POST", token: state.token },
    );
    toast(`已插队（${resp?.state ?? "steered"}），立即派发该 prompt`, "ok");
  } catch (err) {
    const msg = `插队(steer)失败: ${formatApiError(err)}`;
    if (state.selectedSessionId === sid) {
      state.queue.rowErrors[clientMessageId] = msg;
      state.queue.actionError = msg;
    }
    toast(msg, "bad");
  } finally {
    if (state.selectedSessionId === sid) {
      state.queue.busyId = null;
      scheduleRender();
      refreshQueue();
    }
  }
}

// ---------------------------------------------------------------------------
// M4: fork / rewind (session header actions)
// ---------------------------------------------------------------------------

function defaultRewindSeq(sid) {
  const view = client && sid ? client.getView(sid) : null;
  const meta = (client && client.sessionMeta) || state.sessionMeta;
  const candidates = [view && view.cursor ? view.cursor.seq : null, view ? view.lastSeq : null, meta ? meta.lastSeq : null];
  for (const c of candidates) {
    if (typeof c === "number" && Number.isFinite(c)) return String(Math.max(0, c));
  }
  return "0";
}

function updateSessionActionsUi() {
  const el = els.sessionActions;
  if (!el) return;
  const sid = state.selectedSessionId;
  el.hidden = !sid;
  if (!sid) return;
  const busy = state.sessionAction.busy;
  const manageBusy = state.sessionManage ? state.sessionManage.busy : null;
  const anyBusy = Boolean(busy || manageBusy);
  const meta = (client && client.sessionMeta) || state.sessionMeta || {};
  if (els.forkBtn) {
    els.forkBtn.disabled = anyBusy;
    els.forkBtn.textContent = busy === "fork" ? "Fork 中…" : "Fork 新会话";
  }
  if (els.rewindBtn) {
    els.rewindBtn.disabled = anyBusy;
    els.rewindBtn.textContent = busy === "rewind" ? "Rewind 中…" : "Rewind";
  }
  if (els.pinSessionBtn) {
    els.pinSessionBtn.disabled = anyBusy;
    els.pinSessionBtn.textContent = manageBusy === "pin" ? "置顶更新中…" : meta.pinned ? "取消置顶" : "置顶";
  }
  if (els.archiveSessionBtn) {
    els.archiveSessionBtn.disabled = anyBusy;
    els.archiveSessionBtn.textContent =
      manageBusy === "archive" ? "归档处理中…" : meta.status === "archived" ? "恢复会话" : "归档";
  }
  if (els.deleteSessionBtn) {
    els.deleteSessionBtn.hidden = meta.status !== "archived";
    els.deleteSessionBtn.disabled = anyBusy;
    els.deleteSessionBtn.textContent = manageBusy === "delete" ? "删除中…" : "删除归档";
  }
  if (els.rewindSeq) {
    els.rewindSeq.disabled = anyBusy;
    if (state.rewind.sessionId !== sid) {
      state.rewind.sessionId = sid;
      state.rewind.dirty = false;
      state.rewind.value = defaultRewindSeq(sid);
    } else if (!state.rewind.dirty) {
      state.rewind.value = defaultRewindSeq(sid);
    }
    if (els.rewindSeq.value !== state.rewind.value) els.rewindSeq.value = state.rewind.value;
  }
  if (els.sessionActionError) {
    if (state.sessionAction.error) {
      els.sessionActionError.hidden = false;
      els.sessionActionError.textContent = state.sessionAction.error;
    } else {
      els.sessionActionError.hidden = true;
      els.sessionActionError.textContent = "";
    }
  }
  if (els.sessionActionNote) els.sessionActionNote.textContent = state.sessionAction.note || "";
}

async function forkCurrentSession() {
  const sid = state.selectedSessionId;
  if (!sid || state.sessionAction.busy || (state.sessionManage && state.sessionManage.busy)) return;
  if (!state.token) {
    state.sessionAction.error = "缺少凭据：请先登录或填写 Client Token";
    scheduleRender();
    return;
  }
  state.sessionAction.busy = "fork";
  state.sessionAction.error = null;
  state.sessionAction.note = "Fork 中…";
  scheduleRender();
  try {
    const data = await apiFetch(`/api/v1/sessions/${encodeURIComponent(sid)}/fork`, {
      method: "POST",
      body: {},
      token: state.token,
    });
    const session = data && data.session;
    if (!session || !session.id) throw new Error("fork 响应缺少 session.id");
    toast(`已 Fork 新会话 ${session.id}`, "ok");
    await refreshSessions();
    await openSession(session.id);
    state.sessionAction.note = `已 Fork 自 ${sid} → ${session.id}`;
    scheduleRender();
  } catch (err) {
    state.sessionAction.error = `Fork 失败: ${formatApiError(err)}`;
    toast(`Fork 失败: ${formatApiError(err)}`, "bad");
  } finally {
    state.sessionAction.busy = null;
    scheduleRender();
  }
}

async function rewindCurrentSession() {
  const sid = state.selectedSessionId;
  if (!sid || state.sessionAction.busy || (state.sessionManage && state.sessionManage.busy)) return;
  if (!state.token) {
    state.sessionAction.error = "缺少凭据：请先登录或填写 Client Token";
    scheduleRender();
    return;
  }
  const raw = String(els.rewindSeq ? els.rewindSeq.value : state.rewind.value).trim();
  const toSeq = Number(raw);
  if (raw === "" || !Number.isInteger(toSeq) || toSeq < 0) {
    state.sessionAction.error = `Rewind 失败: toSeq 必须是非负整数（当前 "${raw}"）`;
    scheduleRender();
    return;
  }
  state.sessionAction.busy = "rewind";
  state.sessionAction.error = null;
  state.sessionAction.note = "Rewind 中…";
  scheduleRender();
  try {
    const data = await apiFetch(`/api/v1/sessions/${encodeURIComponent(sid)}/rewind`, {
      method: "POST",
      body: { toSeq },
      token: state.token,
    });
    const session = data && data.session;
    if (session) {
      state.sessionMeta = session;
      if (client) client.sessionMeta = session;
    }
    // 服务端已向订阅者广播 hub.snapshot-required{reason:"epoch_changed"}；
    // core-client 会自动 resync（snapshot + messages + resubscribe）。
    // 这里只刷新列表/元信息，并让 rewind 输入重新取默认值。
    state.rewind.dirty = false;
    state.rewind.sessionId = null;
    state.sessionAction.note = `已 Rewind 到 seq ${toSeq}${session ? ` → epoch ${session.epoch ?? "?"}` : ""}`;
    toast(`已 Rewind（toSeq=${toSeq}${session ? `，epoch ${session.epoch ?? "?"}` : ""}）`, "ok");
    await refreshSessions();
    scheduleRender();
  } catch (err) {
    state.sessionAction.error = `Rewind 失败: ${formatApiError(err)}`;
    toast(`Rewind 失败: ${formatApiError(err)}`, "bad");
  } finally {
    state.sessionAction.busy = null;
    scheduleRender();
  }
}

// ---------------------------------------------------------------------------
// M5: session mode / goal / plan controls (D-03 / D-05 / D-06)
// ---------------------------------------------------------------------------

/** Canonical mode vocabulary (mirrors hub modes.rs / shared/src/modes.ts). */
const MODE_VOCAB = [
  "default",
  "acceptEdits",
  "auto",
  "bypassPermissions",
  "plan",
  "ask",
  "debug",
  "autoReview",
  "read-only",
  "safe-yolo",
  "yolo",
  "request-review",
  "always-proceed",
];

function syncModeSelect(select, current, draftValue) {
  if (!select) return;
  const cur = current || "";
  const options = MODE_VOCAB.slice();
  if (cur && !options.includes(cur)) options.unshift(cur);
  // Rebuild <option>s only when the option set changes (keeps an open
  // dropdown stable across streaming re-renders).
  const key = `${cur ? `cur:${cur}` : "placeholder"}|${options.join("|")}`;
  if (select.dataset.optionsKey !== key) {
    clear(select);
    if (!cur) select.appendChild(h("option", { value: "" }, "（未设置）"));
    for (const m of options) select.appendChild(h("option", { value: m }, m));
    select.dataset.optionsKey = key;
  }
  const desired = draftValue ?? cur;
  if (select.value !== desired) select.value = desired;
}

function updateModeBarUi(view, sessionMeta) {
  const bar = els.modeBar;
  if (!bar) return;
  const sid = state.selectedSessionId;
  if (!sid) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const meta = sessionMeta || {};
  const modeInfo = (view && view.mode) || {};
  const currentP = modeInfo.permissionMode ?? meta.permissionMode ?? "";
  const currentI = modeInfo.interactionMode ?? meta.interactionMode ?? "";
  if (state.modeDraft.sessionId !== sid) {
    state.modeDraft = { sessionId: sid, permissionMode: null, interactionMode: null };
  }
  syncModeSelect(els.modePermission, currentP, state.modeDraft.permissionMode);
  syncModeSelect(els.modeInteraction, currentI, state.modeDraft.interactionMode);
  const busy = Boolean(state.modeAction.busy);
  if (els.modeApplyBtn) {
    els.modeApplyBtn.disabled = busy;
    els.modeApplyBtn.textContent = busy ? "应用中…" : "应用模式";
  }
  if (els.modePermission) els.modePermission.disabled = busy;
  if (els.modeInteraction) els.modeInteraction.disabled = busy;
  if (els.modeNote) els.modeNote.textContent = state.modeAction.note || "";
  if (els.modeError) {
    if (state.modeAction.error) {
      els.modeError.hidden = false;
      els.modeError.textContent = state.modeAction.error;
    } else {
      els.modeError.hidden = true;
      els.modeError.textContent = "";
    }
  }
}

async function applySessionMode() {
  const sid = state.selectedSessionId;
  if (!sid || state.modeAction.busy) return;
  if (!state.token) {
    state.modeAction.error = "缺少凭据：请先登录或填写 Client Token";
    scheduleRender();
    return;
  }
  const view = client ? client.getView(sid) : null;
  const meta = (client && client.sessionMeta) || state.sessionMeta || {};
  const modeInfo = (view && view.mode) || {};
  const currentP = modeInfo.permissionMode ?? meta.permissionMode ?? "";
  const currentI = modeInfo.interactionMode ?? meta.interactionMode ?? "";
  const selP = els.modePermission ? els.modePermission.value : "";
  const selI = els.modeInteraction ? els.modeInteraction.value : "";
  const body = {};
  if (selP && selP !== currentP) body.permissionMode = selP;
  if (selI && selI !== currentI) body.interactionMode = selI;
  if (!body.permissionMode && !body.interactionMode) {
    state.modeAction.error = "模式未变化：请选择与当前不同的模式";
    scheduleRender();
    return;
  }
  state.modeAction = { busy: true, error: null, note: "" };
  scheduleRender();
  try {
    const resp = await client.setSessionMode(sid, body);
    if (state.selectedSessionId === sid) {
      if (resp && resp.session) {
        state.sessionMeta = resp.session;
        if (client) client.sessionMeta = resp.session;
      }
      state.modeDraft = { sessionId: sid, permissionMode: null, interactionMode: null };
      state.modeAction.note = `已更新模式（${resp && resp.dispatched ? "已下发 runner" : "仅记录到会话"}）`;
      const parts = [];
      if (body.permissionMode) parts.push(`permissionMode=${body.permissionMode}`);
      if (body.interactionMode) parts.push(`interactionMode=${body.interactionMode}`);
      toast(`模式已更新：${parts.join(" · ")}`, "ok");
    }
  } catch (err) {
    const msg = `设置模式失败: ${formatApiError(err)}`;
    if (state.selectedSessionId === sid) state.modeAction.error = msg;
    toast(msg, "bad");
  } finally {
    if (state.selectedSessionId === sid) {
      state.modeAction.busy = false;
      scheduleRender();
    }
  }
}

async function issueGoalCommand(command, payload = {}) {
  const sid = state.selectedSessionId;
  if (!sid || state.goalAction.busy) return;
  if (!state.token) {
    state.goalAction.error = "缺少凭据：请先登录或填写 Client Token";
    scheduleRender();
    return;
  }
  const body = { command };
  if (command === "set") {
    const objective = String(payload.objective ?? "").trim();
    if (!objective) {
      state.goalAction.error = "设置目标需要非空的 objective";
      scheduleRender();
      return;
    }
    if (objective.length > 4000) {
      state.goalAction.error = "objective 不能超过 4000 字符";
      scheduleRender();
      return;
    }
    body.objective = objective;
    const rawBudget = String(payload.budgetRaw ?? "").trim();
    if (rawBudget !== "") {
      const budget = Number(rawBudget);
      if (!Number.isInteger(budget) || budget < 0) {
        state.goalAction.error = `tokenBudget 必须是非负整数（当前 "${rawBudget}"）`;
        scheduleRender();
        return;
      }
      body.tokenBudget = budget;
    }
  }
  state.goalAction = { busy: true, error: null };
  scheduleRender();
  try {
    const resp = await client.goalCommand(sid, body);
    if (state.selectedSessionId === sid) {
      if (command === "set") clearGoalDraft(sid);
      if (command === "show") {
        const objective = resp && resp.goal ? resp.goal.objective : "";
        toast(objective ? `goal show 已执行：${objective}` : "goal show 已执行：当前无 goal", "ok");
        if (client && typeof client.requestResync === "function") {
          client.requestResync("goal_show");
        }
      } else {
        toast(`goal ${command} 已提交（${resp?.state ?? "dispatched"}），等待 goal.updated / goal.cleared 事件…`, "ok");
      }
    }
  } catch (err) {
    const msg = `Goal ${command} 失败: ${formatApiError(err)}`;
    if (state.selectedSessionId === sid) state.goalAction = { busy: false, error: msg };
    toast(msg, "bad");
  } finally {
    if (state.selectedSessionId === sid && state.goalAction.busy) {
      state.goalAction.busy = false;
      scheduleRender();
    }
  }
}

async function respondPlanDecision(planId, decision, feedback) {
  const sid = state.selectedSessionId;
  if (!sid || !planId || state.planAction.busy) return;
  if (!state.token) {
    state.planAction = { planId, busy: false, error: "缺少凭据：请先登录或填写 Client Token" };
    scheduleRender();
    return;
  }
  const body = { planId, decision };
  const fb = typeof feedback === "string" ? feedback.trim() : "";
  if (decision === "reject" && fb) body.feedback = fb;
  state.planAction = { planId, busy: true, error: null };
  scheduleRender();
  try {
    const resp = await client.respondPlan(sid, body);
    if (state.selectedSessionId === sid) {
      clearPlanFeedbackDraft(sid, planId);
      const verb = decision === "approve" ? "批准" : "拒绝";
      toast(`已提交 plan ${verb}（202 ${resp?.state ?? "dispatched"}），等待 plan.updated 事件…`, "ok");
    }
  } catch (err) {
    const msg = `Plan ${decision === "approve" ? "批准" : "拒绝"} 失败: ${formatApiError(err)}`;
    if (state.selectedSessionId === sid) state.planAction = { planId, busy: false, error: msg };
    toast(msg, "bad");
  } finally {
    if (state.selectedSessionId === sid && state.planAction.planId === planId && state.planAction.busy) {
      state.planAction.busy = false;
      scheduleRender();
    }
  }
}

// ---------------------------------------------------------------------------
// M4: usage summary (defensive; GET /api/v1/usage may not exist yet)
// ---------------------------------------------------------------------------

let usageDebounce = null;

function resetUsageForSession(sid) {
  if (usageDebounce) {
    clearTimeout(usageDebounce);
    usageDebounce = null;
  }
  state.usage.sessionId = sid || null;
  state.usage.data = null;
  state.usage.requestSeq += 1;
}

function scheduleUsageRefresh(delay = 600) {
  if (usageDebounce) clearTimeout(usageDebounce);
  usageDebounce = setTimeout(() => {
    usageDebounce = null;
    refreshUsage();
  }, delay);
}

async function refreshUsage() {
  const sid = state.selectedSessionId;
  if (!sid || !state.token) return;
  if (state.usage.sessionId !== sid) resetUsageForSession(sid);
  const seq = (state.usage.requestSeq += 1);
  try {
    const data = await apiFetch(`/api/v1/usage?sessionId=${encodeURIComponent(sid)}`, {
      token: state.token,
    });
    if (state.selectedSessionId !== sid || seq !== state.usage.requestSeq) return;
    if (data && typeof data === "object" && (typeof data.totalTokens === "number" || typeof data.events === "number")) {
      state.usage.data = data;
    } else {
      state.usage.data = null;
    }
    scheduleRender();
  } catch {
    // 404 (endpoint not deployed) / 5xx / network -> silently hide, no error UI.
    if (state.selectedSessionId === sid && seq === state.usage.requestSeq) {
      state.usage.data = null;
      scheduleRender();
    }
  }
}

// ---------------------------------------------------------------------------
// render
// ---------------------------------------------------------------------------

function render() {
  renderAuthUi();
  renderSearchUi();
  if (!client) return;
  const scroller = els.scrollArea;
  const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 96;
  const prevTop = scroller.scrollTop;

  const conn = client.getConnectionInfo();
  renderConnStatus(els.connStatus, els.connDetail, conn);

  renderMachines(els.machinesList, {
    machines: state.machines,
    selectedMachineId: state.machineId,
    onPick: pickMachine,
  });
  renderSessions(els.sessionsList, {
    sessions: state.sessions,
    selectedSessionId: state.selectedSessionId,
    onSelect: openSession,
    onTogglePin: (sid, pinned) => setSessionPinned(sid, pinned),
    onToggleArchive: (sid, archived) => setSessionArchived(sid, archived),
    onDeleteSession: (sid) => deleteArchivedSession(sid),
  });

  const sid = state.selectedSessionId;
  const view = sid ? client.getView(sid) : null;
  const snapshot = client.getSnapshot();
  const sessionMeta = client.sessionMeta || state.sessionMeta;
  updateSessionActionsUi();
  updateTitleBarUi(view, sessionMeta);
  updateModeBarUi(view, sessionMeta);
  renderSessionHeader(els.sessionHeader, { sessionId: sid, view, sessionMeta, connection: conn, snapshot });
  const usageSummary = state.usage.sessionId === sid ? state.usage.data : null;
  renderStatusPanel(els.statusPanel, {
    sessionId: sid,
    view,
    sessionMeta,
    connection: conn,
    snapshot,
    usageSummary,
    goalState: state.goalAction,
    onGoalCommand: (command, payload) => issueGoalCommand(command, payload),
    planState: state.planAction,
    onPlanDecision: (planId, decision, feedback) => respondPlanDecision(planId, decision, feedback),
  });
  if (state.listError) {
    els.statusPanel.appendChild(
      h("div", { class: "card" }, h("span", { class: "bad-text small" }, state.listError)),
    );
  }
  renderPermissions(els.permissionsPanel, {
    sessionId: sid,
    permissions: view && Array.isArray(view.pendingPermissions) ? view.pendingPermissions : [],
    busyRequestId: state.permissionBusy,
    onSubmit: respondPermission,
  });
  // Interactive question cards + outcome status lines (sticky above composer;
  // rendered alongside the permissions panel so both can coexist).
  const questions = view && Array.isArray(view.questions) ? view.questions : [];
  reconcileQuestionPresence(sid, questions);
  renderQuestions(els.questionsPanel, {
    sessionId: sid,
    questions,
    busyRequestId: state.questionBusy,
    awaiting: state.questionAwaiting,
    errors: state.questionErrors,
    outcomes: sid ? state.questionOutcomes.filter((o) => o.sessionId === sid) : [],
    onSubmit: (requestId, answers) => respondQuestionCard(requestId, { kind: "answer", answers }),
    onDecline: (requestId) => respondQuestionCard(requestId, { kind: "decline", answers: null }),
  });
  renderTimeline(els.timeline, {
    view,
    restMessages: client.restMessages || [],
    optimistic: state.optimistic,
  });
  // Queued prompts (M4): shown above the composer while a session is open.
  const queueItems = state.queue.sessionId === sid ? state.queue.items : [];
  renderQueuePanel(els.queuePanel, {
    sessionId: sid,
    items: queueItems,
    busyId: state.queue.busyId,
    rowErrors: state.queue.sessionId === sid ? state.queue.rowErrors : {},
    error: state.queue.sessionId === sid ? state.queue.error : null,
    actionError: state.queue.sessionId === sid ? state.queue.actionError : null,
    loading: state.queue.loading,
    onRefresh: () => refreshQueue(),
    onCancel: (cmid) => cancelQueuedPrompt(cmid),
    onSteer: (cmid) => steerQueuedPrompt(cmid),
  });
  renderComposer(els.composer, {
    sendDisabled: !sid || state.sending,
    cancelDisabled: !sid,
    sending: state.sending,
    error: state.composerError,
    selected: Boolean(sid),
  });

  if (nearBottom) scroller.scrollTop = scroller.scrollHeight;
  else scroller.scrollTop = prevTop;
}

// ---------------------------------------------------------------------------
// REST operations: sessions list / machines / new session
// ---------------------------------------------------------------------------

async function refreshMachines() {
  if (!state.token) {
    scheduleRender();
    return;
  }
  try {
    const data = await apiFetch("/api/v1/machines", { token: state.token });
    state.machines = data && Array.isArray(data.machines) ? data.machines : [];
    if (state.listError && state.listError.startsWith("加载机器失败")) state.listError = null;
    // Default machineId: m1, else the first online machine (only if the user
    // has not explicitly chosen one).
    if (!state.machineExplicit && state.machines.length) {
      const hasCurrent = state.machines.some((m) => m.id === state.machineId);
      if (!hasCurrent) {
        const online = state.machines.find((m) => m.onlineState === "online") || state.machines[0];
        if (online && online.id) {
          state.machineId = online.id;
          els.machineId.value = online.id;
        }
      }
    }
  } catch (err) {
    state.listError = `加载机器失败: ${formatApiError(err)}`;
  }
  syncNewSessionMachineSelect();
  scheduleRender();
}

async function refreshSessions() {
  if (!state.token) {
    scheduleRender();
    return;
  }
  try {
    const archived = state.sessionsFilter || "all";
    const data = await apiFetch(`/api/v1/sessions?limit=100&archived=${encodeURIComponent(archived)}`, { token: state.token });
    state.sessions = data && Array.isArray(data.sessions) ? data.sessions : [];
    if (state.selectedSessionId) {
      const fresh = state.sessions.find((s) => s.id === state.selectedSessionId);
      if (fresh) {
        state.sessionMeta = client && client.sessionId === fresh.id ? { ...(client.sessionMeta || {}), ...fresh } : fresh;
        if (client && client.sessionId === fresh.id) client.sessionMeta = state.sessionMeta;
      }
    }
    if (state.listError && (state.listError.startsWith("加载会话失败") || state.listError.startsWith("新建会话失败"))) {
      state.listError = null;
    }
  } catch (err) {
    state.listError = `加载会话失败: ${formatApiError(err)}`;
  }
  scheduleRender();
}

// ---------------------------------------------------------------------------
// daily UX: title edit / pin / archive / delete / read state
// ---------------------------------------------------------------------------

let markReadTimer = null;
let markReadTarget = null;

/** Debounced POST /api/v1/sessions/{id}/read for the open session. */
function scheduleMarkRead(sessionId) {
  if (!sessionId || sessionId !== state.selectedSessionId) return;
  markReadTarget = sessionId;
  if (markReadTimer) return;
  markReadTimer = setTimeout(() => {
    markReadTimer = null;
    const target = markReadTarget;
    markReadTarget = null;
    if (target && target === state.selectedSessionId) markSessionRead(target);
  }, 1200);
}

/** Mark the session read up to its current lastSeq (read state is per caller). */
async function markSessionRead(sessionId, lastReadSeq) {
  if (!sessionId || !state.token) return;
  if (state.selectedSessionId !== sessionId) return;
  const body = typeof lastReadSeq === "number" ? { lastReadSeq } : {};
  try {
    const data = await apiFetch(`/api/v1/sessions/${encodeURIComponent(sessionId)}/read`, {
      method: "POST",
      body,
      token: state.token,
    });
    if (!data || typeof data.lastReadSeq !== "number") return;
    state.sessions = state.sessions.map((s) =>
      s.id === sessionId ? { ...s, unreadCount: data.unreadCount ?? 0, lastReadSeq: data.lastReadSeq } : s,
    );
    if (state.selectedSessionId === sessionId) {
      const meta = (client && client.sessionMeta) || state.sessionMeta;
      if (meta && typeof meta === "object") {
        const next = { ...meta, unreadCount: data.unreadCount ?? 0, lastReadSeq: data.lastReadSeq };
        state.sessionMeta = next;
        if (client) client.sessionMeta = next;
      }
    }
    scheduleRender();
  } catch {
    // Read-state updates are best effort; never surface an error toast.
  }
}

/** Update the inline title editor (value only replaced when not dirty/focused). */
function updateTitleBarUi(view, sessionMeta) {
  const bar = els.sessionTitleBar;
  const input = els.sessionTitleInput;
  if (!bar || !input) return;
  const sid = state.selectedSessionId;
  if (!sid) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const meta = sessionMeta || {};
  const currentTitle = (meta && typeof meta.title === "string" && meta.title) || (view && view.title) || "";
  if (!state.titleDraft || state.titleDraft.sessionId !== sid) {
    state.titleDraft = { sessionId: sid, value: currentTitle, dirty: false };
  } else if (!state.titleDraft.dirty) {
    state.titleDraft.value = currentTitle;
  }
  if (document.activeElement !== input && input.value !== state.titleDraft.value) {
    input.value = state.titleDraft.value;
  }
  const busy = Boolean(state.sessionManage && state.sessionManage.busy);
  if (els.sessionTitleSaveBtn) {
    els.sessionTitleSaveBtn.disabled = busy;
    els.sessionTitleSaveBtn.textContent = busy === "title" ? "保存中…" : "保存标题";
  }
  if (els.sessionTitleNote) {
    if (busy === "title") els.sessionTitleNote.textContent = "保存中…";
    else if (meta.titleLocked) els.sessionTitleNote.textContent = "已锁定：自动标题不会覆盖（留空保存可清除并解锁）";
    else if (meta.title) els.sessionTitleNote.textContent = "未锁定（自动标题仅在无标题时生成）";
    else els.sessionTitleNote.textContent = "未命名：首条 prompt 会生成自动标题";
  }
}

function updateSessionListRow(session) {
  if (!session || !session.id) return;
  const exists = state.sessions.some((s) => s.id === session.id);
  if (!exists) return;
  state.sessions = state.sessions.map((s) => (s.id === session.id ? { ...s, ...session } : s));
}

async function saveCurrentSessionTitle() {
  const sid = state.selectedSessionId;
  if (!sid || (state.sessionManage && state.sessionManage.busy)) return;
  if (!state.token) {
    state.sessionAction.error = "缺少凭据：请先登录或填写 Client Token";
    scheduleRender();
    return;
  }
  const raw = els.sessionTitleInput ? els.sessionTitleInput.value : state.titleDraft.value;
  const title = String(raw ?? "").trim();
  if (title.length > 200) {
    state.sessionAction.error = `保存标题失败: title 最多 200 个字符（当前 ${title.length}）`;
    scheduleRender();
    return;
  }
  state.sessionManage.busy = "title";
  state.sessionAction.error = null;
  scheduleRender();
  try {
    const data = await apiFetch(`/api/v1/sessions/${encodeURIComponent(sid)}`, {
      method: "PATCH",
      body: { title },
      token: state.token,
    });
    const session = data && data.session;
    if (session) {
      updateSessionListRow(session);
      state.sessionMeta = session;
      if (client) client.sessionMeta = session;
      if (state.titleDraft && state.titleDraft.sessionId === sid) {
        state.titleDraft = { sessionId: sid, value: session.title || "", dirty: false };
      }
      if (els.sessionTitleInput) els.sessionTitleInput.value = session.title || "";
    }
    state.sessionAction.note = title ? "已保存标题并锁定（自动标题不再覆盖）" : "已清除标题并解锁";
    toast(title ? "标题已保存并锁定" : "标题已清除并解锁", "ok");
    await refreshSessions();
  } catch (err) {
    state.sessionAction.error = `保存标题失败: ${formatApiError(err)}`;
    toast(`保存标题失败: ${formatApiError(err)}`, "bad");
  } finally {
    state.sessionManage.busy = null;
    scheduleRender();
  }
}

async function patchSessionFields(sid, fields, { note, busyKey }) {
  if (!sid || !state.token || (state.sessionManage && state.sessionManage.busy)) return null;
  state.sessionManage.busy = busyKey || "patch";
  state.sessionAction.error = null;
  scheduleRender();
  try {
    const data = await apiFetch(`/api/v1/sessions/${encodeURIComponent(sid)}`, {
      method: "PATCH",
      body: fields,
      token: state.token,
    });
    const session = data && data.session;
    if (session) {
      updateSessionListRow(session);
      if (state.selectedSessionId === sid) {
        state.sessionMeta = session;
        if (client) client.sessionMeta = session;
      }
    }
    if (note) {
      state.sessionAction.note = note;
      toast(note, "ok");
    }
    await refreshSessions();
    return session;
  } catch (err) {
    state.sessionAction.error = `${busyKey === "archive" ? "归档/恢复" : "置顶"}失败: ${formatApiError(err)}`;
    toast(state.sessionAction.error, "bad");
    return null;
  } finally {
    state.sessionManage.busy = null;
    scheduleRender();
  }
}

async function setSessionPinned(sid, pinned) {
  const session = await patchSessionFields(sid, { pinned: Boolean(pinned) }, {
    note: pinned ? "已置顶会话" : "已取消置顶",
    busyKey: "pin",
  });
  return session;
}

async function setSessionArchived(sid, archived) {
  const session = await patchSessionFields(
    sid,
    { status: archived ? "archived" : "active" },
    { note: archived ? "已归档会话（可在「仅归档」筛选下查看/恢复）" : "已恢复会话", busyKey: "archive" },
  );
  return session;
}

async function deleteArchivedSession(sid) {
  if (!sid || !state.token || (state.sessionManage && state.sessionManage.busy)) return;
  if (typeof window !== "undefined" && typeof window.confirm === "function") {
    if (!window.confirm(`永久删除已归档会话 ${sid}？此操作会级联删除其事件/消息/搜索索引等数据。`)) return;
  }
  state.sessionManage.busy = "delete";
  state.sessionAction.error = null;
  scheduleRender();
  try {
    await apiFetch(`/api/v1/sessions/${encodeURIComponent(sid)}`, {
      method: "DELETE",
      token: state.token,
    });
    state.sessions = state.sessions.filter((s) => s.id !== sid);
    if (state.selectedSessionId === sid) {
      state.selectedSessionId = null;
      state.sessionMeta = null;
      state.titleDraft = { sessionId: null, value: "", dirty: false };
      if (client) {
        client.sessionMeta = null;
        if (typeof client.clearSession === "function") client.clearSession();
      }
    }
    state.sessionAction.note = `已删除归档会话 ${sid}`;
    toast(`已删除归档会话 ${sid}`, "ok");
    await refreshSessions();
  } catch (err) {
    state.sessionAction.error = `删除会话失败: ${formatApiError(err)}`;
    toast(`删除会话失败: ${formatApiError(err)}`, "bad");
  } finally {
    state.sessionManage.busy = null;
    scheduleRender();
  }
}

function pickMachine(id) {
  state.machineId = id;
  state.machineExplicit = true;
  els.machineId.value = id;
  if (els.newSessionMachine) {
    const hasOpt = Array.from(els.newSessionMachine.options || []).some((o) => o.value === id);
    if (hasOpt) els.newSessionMachine.value = id;
  }
  persist();
  scheduleRender();
}

async function newSession() {
  if (!state.token) {
    toast("缺少凭据：请先登录（或填写 Client Token 并点「连接 / 重连」）", "bad");
    return;
  }
  const machineId =
    (els.newSessionMachine && els.newSessionMachine.value) ||
    els.machineId.value.trim() ||
    state.machineId ||
    "m1";
  const agent =
    String((els.newSessionAgent && els.newSessionAgent.value) || els.agent.value || "mock").trim() || "mock";
  const model = els.newSessionModel ? String(els.newSessionModel.value || "").trim() : "";
  const tag = els.tag.value.trim();
  state.machineId = machineId;
  state.agent = agent;
  writeStore(LS.machineId, machineId);
  writeStore(LS.agent, agent);
  const body = { machineId, agent };
  if (model) body.model = model;
  if (tag) body.tag = tag;
  try {
    const data = await apiFetch("/api/v1/sessions", { method: "POST", body, token: state.token });
    const session = data && data.session;
    await Promise.all([refreshSessions(), refreshMachines()]);
    if (session && session.id) {
      state.sessionMeta = session;
      await openSession(session.id);
    } else {
      toast("新建会话成功，但响应缺少 session.id", "bad");
    }
  } catch (err) {
    state.listError = `新建会话失败: ${formatApiError(err)}`;
    toast(`新建会话失败: ${formatApiError(err)}`, "bad");
    scheduleRender();
  }
}

// ---------------------------------------------------------------------------
// session open / prompt / permission / cancel
// ---------------------------------------------------------------------------

async function openSession(sessionId) {
  if (!sessionId || !client) return;
  // Switching sessions closes any terminal belonging to the previous session
  // (the hub kills PTYs of closed terminal WS anyway; reconnect fresh).
  if (terminal.isActive() && terminal.sessionId && terminal.sessionId !== sessionId) {
    terminal.closeForContextChange();
  }
  state.selectedSessionId = sessionId;
  state.sessionMeta = state.sessions.find((s) => s.id === sessionId) || null;
  state.optimistic = [];
  state.permissionBusy = null;
  state.questionBusy = null;
  state.composerError = null;
  // M4 per-session state: start empty while the snapshot/queue/usage load.
  resetQueueForSession(sessionId);
  resetUsageForSession(sessionId);
  state.sessionAction.error = null;
  state.sessionAction.note = null;
  state.titleDraft = { sessionId: null, value: "", dirty: false };
  state.sessionManage = { busy: null };
  state.rewind = { sessionId: null, dirty: false, value: "0" };
  state.modeDraft = { sessionId: null, permissionMode: null, interactionMode: null };
  state.modeAction = { busy: false, error: null, note: null };
  state.goalAction = { busy: false, error: null };
  state.planAction = { planId: null, busy: false, error: null };
  scheduleRender();
  try {
    await client.openSession(sessionId);
    state.sessionMeta = client.sessionMeta || state.sessionMeta;
    if (state.selectedSessionId === sessionId) {
      // Mark the freshly opened session read (per-caller read state, B-09).
      markSessionRead(sessionId);
      refreshQueue();
      refreshUsage();
    }
  } catch (err) {
    state.composerError = `打开会话失败: ${formatApiError(err)}`;
    toast(`打开会话失败: ${formatApiError(err)}`, "bad");
  }
  scheduleRender();
}

async function sendPrompt() {
  const input = els.promptInput;
  const sid = state.selectedSessionId;
  const text = input.value.trim();
  if (!sid || !text || state.sending) return;
  if (!state.token) {
    state.composerError = "缺少凭据：请先登录或填写 Client Token";
    scheduleRender();
    return;
  }
  const clientMessageId = crypto.randomUUID();
  state.composerError = null;
  state.sending = true;
  // 乐观发送：先本地追加 user 消息并清空输入框，再 POST /prompt；
  // 失败（409 runner_unavailable / 404 / 401 ...）时回滚乐观消息并显示错误。
  state.optimistic.push({ clientMessageId, text, createdAt: Date.now() });
  input.value = "";
  scheduleRender();
  try {
    const resp = await client.sendPrompt(sid, text, clientMessageId);
    if (resp && resp.state === "queued") {
      toast("有活跃 turn：prompt 已排队", "info");
    }
    // Hub projected the user message synchronously into the `messages` table;
    // refreshing REST rows lets dedupe drop the optimistic copy.
    client.refreshMessages().catch(() => {});
    // The prompt may have been queued (active turn) -> refresh the queue panel.
    if (state.selectedSessionId === sid) {
      refreshQueue();
      scheduleUsageRefresh(600);
    }
  } catch (err) {
    state.optimistic = state.optimistic.filter((o) => o.clientMessageId !== clientMessageId);
    if (!input.value.trim()) input.value = text;
    state.composerError = `发送失败: ${formatApiError(err)}`;
    toast(`发送失败: ${formatApiError(err)}`, "bad");
  } finally {
    state.sending = false;
    scheduleRender();
  }
}

async function respondPermission(requestId, optionId) {
  const sid = state.selectedSessionId;
  if (!sid || state.permissionBusy) return;
  state.permissionBusy = requestId;
  state.composerError = null;
  scheduleRender();
  try {
    await client.respondPermission(sid, requestId, optionId);
    toast(`已提交权限决定 (${optionId})，等待 permission.resolved 事件推进`, "ok");
  } catch (err) {
    state.composerError = `权限响应失败: ${formatApiError(err)}`;
    toast(`权限响应失败: ${formatApiError(err)}`, "bad");
  } finally {
    state.permissionBusy = null;
    scheduleRender();
  }
}

async function cancelTurn() {
  const sid = state.selectedSessionId;
  if (!sid) return;
  try {
    await client.cancel(sid, "cancelled from web-next");
    toast("已发送 cancel", "ok");
  } catch (err) {
    state.composerError = `取消失败: ${formatApiError(err)}`;
    toast(`取消失败: ${formatApiError(err)}`, "bad");
    scheduleRender();
  }
}

// ---------------------------------------------------------------------------
// identity lifecycle: activate / login / register / logout / mode switch
// ---------------------------------------------------------------------------

/** Drop everything scoped to the previous identity (lists, open session, search, WS). */
function resetIdentityScopedState() {
  state.sessions = [];
  state.machines = [];
  state.selectedSessionId = null;
  state.sessionMeta = null;
  state.optimistic = [];
  state.permissionBusy = null;
  state.questionBusy = null;
  state.questionErrors = {};
  state.questionAwaiting = {};
  state.questionSubmitted = {};
  state.questionSnapshots = {};
  state.questionPendingSeen = {};
  state.questionOutcomes = [];
  state.questionOutcomeKeys = new Set();
  state.composerError = null;
  state.listError = null;
  // M4: drop scoped model catalog / queue / usage / fork-rewind state.
  state.models = [];
  state.modelsAgent = null;
  state.newSessionModel = "";
  state.modelsRequestSeq += 1;
  state.modelsLoading = false;
  if (modelsDebounce) {
    clearTimeout(modelsDebounce);
    modelsDebounce = null;
  }
  resetQueueForSession(null);
  resetUsageForSession(null);
  state.sessionAction = { busy: null, error: null, note: null };
  state.rewind = { sessionId: null, dirty: false, value: "0" };
  state.modeDraft = { sessionId: null, permissionMode: null, interactionMode: null };
  state.modeAction = { busy: false, error: null, note: null };
  state.goalAction = { busy: false, error: null };
  state.planAction = { planId: null, busy: false, error: null };
  syncNewSessionModelSelect();
  // Close + hide any terminal owned by the previous identity / session.
  terminal.closeForContextChange();
  resetSearchState();
  if (client) {
    try {
      client.disconnect();
    } catch {
      /* ignore */
    }
    try {
      client.clearSession();
    } catch {
      /* ignore */
    }
  }
  scheduleRender();
}

/** GET /api/v1/auth/me for `token` -> {ok, status, identity?, error?}. */
async function fetchMe(token) {
  try {
    const me = await apiFetch("/api/v1/auth/me", { token });
    if (me && me.scopes === "admin") {
      return { ok: true, status: 200, identity: { scopes: "admin", username: null, namespace: null, userId: null } };
    }
    const user = me && me.user ? me.user : null;
    const username = (user && user.username) || state.account?.username || "?";
    const namespace = (me && me.namespace) || (user && user.namespace) || state.account?.namespace || "default";
    return {
      ok: true,
      status: 200,
      identity: { scopes: (me && me.scopes) || "client", username, namespace, userId: user?.id ?? null },
    };
  } catch (err) {
    if (err instanceof ApiError) return { ok: false, status: err.status, error: err };
    return { ok: false, status: 0, error: err };
  }
}

/**
 * Apply the token of the current auth mode: verify via /auth/me, reconnect the
 * WS with that token, refresh machines/sessions. Clears identity-scoped state
 * whenever the mode/token pair changed.
 */
async function activateIdentity({ initial = false, urlSession = null } = {}) {
  const token = effectiveToken();
  const key = `${state.authMode}:${token}`;
  const identityChanged = state.identityKey !== key;
  if (identityChanged) {
    state.identityKey = key;
    state.identity = null;
    state.identityInvalid = false;
    state.authError = null;
    resetIdentityScopedState();
  }
  state.token = token;
  if (!token) {
    if (client) client.disconnect();
    scheduleRender();
    return false;
  }

  const me = await fetchMe(token);
  if (state.identityKey !== key) return false; // superseded by another identity switch

  if (!me.ok && me.status === 401) {
    if (state.authMode === "account" && state.account && state.account.accessToken === token) {
      // Stored account token expired / revoked (hub restart, logout elsewhere, TTL).
      clearAccount();
      state.authError = "登录已失效，请重新登录";
      state.identity = null;
      state.identityInvalid = false;
      state.identityKey = null;
      state.token = "";
      resetIdentityScopedState();
      scheduleRender();
      return false;
    }
    // Static token rejected: do NOT open a WS reconnect loop with a bad token.
    state.identity = null;
    state.identityInvalid = true;
    state.listError = "认证失败：token 无效或已过期（401 unauthorized）";
    if (client) client.disconnect();
    scheduleRender();
    return false;
  }
  if (me.ok) {
    state.identity = me.identity;
    state.identityInvalid = false;
    if (state.listError && state.listError.startsWith("认证失败")) state.listError = null;
  } else {
    state.listError = `身份校验失败: ${formatApiError(me.error)}`;
  }

  if (client) {
    client.configure({ wsUrl: state.wsUrl, token });
    client.connectNow();
  }
  scheduleRender();

  // M4: model catalog for the new-session agent dropdown (silent on failure).
  refreshModels(state.newSessionAgent);

  if (initial) {
    await Promise.all([refreshMachines(), refreshSessions()]);
    scheduleRender();
    if (urlSession) await openSession(urlSession);
  } else {
    refreshMachines();
    refreshSessions();
  }
  scheduleRender();
  return true;
}

async function handleAccountExpired() {
  if (state.authMode !== "account" || !state.account) return;
  clearAccount();
  state.authError = "登录已失效，请重新登录";
  state.identity = null;
  state.identityInvalid = false;
  state.identityKey = null;
  state.token = "";
  resetIdentityScopedState();
  scheduleRender();
}

async function setAuthMode(mode) {
  if (mode !== "account" && mode !== "token") return;
  if (state.authMode === mode) return;
  state.authMode = mode;
  state.authError = null;
  writeStore(LS.authMode, mode);
  scheduleRender();
  await activateIdentity();
}

async function loginWith(username, password) {
  if (authBusy) return;
  if (state.authMode !== "account") {
    state.authMode = "account";
    writeStore(LS.authMode, "account");
  }
  state.authError = null;
  authBusy = true;
  scheduleRender();
  try {
    const data = await apiFetch("/api/v1/auth/login", {
      method: "POST",
      body: { username, password },
    });
    const user = (data && data.user) || {};
    state.account = {
      accessToken: data.accessToken,
      expiresAt: data.expiresAt ?? null,
      username: user.username ?? username,
      namespace: user.namespace ?? "default",
      userId: user.id ?? null,
    };
    writeAccount(state.account);
    if (els.loginPassword) els.loginPassword.value = "";
    authBusy = false;
    toast(`已登录：${state.account.username} @ ${state.account.namespace}`, "ok");
    scheduleRender();
    await activateIdentity();
  } catch (err) {
    authBusy = false;
    if (err instanceof ApiError && err.status === 401) {
      state.authError = `登录失败：用户名或密码错误（401 ${err.code || "invalid_credentials"}）。首次使用请点「注册首个用户」。`;
    } else {
      state.authError = `登录失败：${formatApiError(err)}`;
    }
    scheduleRender();
  }
}

async function registerFirstUser() {
  if (authBusy) return;
  const username = (els.loginUsername.value || "").trim();
  const password = els.loginPassword.value || "";
  const namespace = (els.registerNamespace?.value || "").trim();
  if (!username || !password) {
    state.authError = "注册需要填写用户名和密码（用户名 1-191 字符，密码至少 8 位）";
    scheduleRender();
    return;
  }
  if (state.authMode !== "account") {
    state.authMode = "account";
    writeStore(LS.authMode, "account");
  }
  state.authError = null;
  authBusy = true;
  scheduleRender();
  try {
    const body = { username, password };
    if (namespace) body.namespace = namespace;
    // Register is open only while no user exists; once users exist an admin
    // token is required (Server responds 403 forbidden otherwise). If a static
    // admin token was saved in token mode, offer it (harmless when user_count=0).
    const data = await apiFetch("/api/v1/auth/register", {
      method: "POST",
      body,
      token: state.staticToken || undefined,
    });
    const user = (data && data.user) || {};
    state.authError = null;
    toast(
      `注册成功：${user.username ?? username} @ ${user.namespace ?? namespace ?? "default"}，正在自动登录…`,
      "ok",
    );
    authBusy = false;
    await loginWith(username, password);
  } catch (err) {
    authBusy = false;
    if (err instanceof ApiError && err.status === 403) {
      state.authError =
        "注册被拒绝（403 forbidden）：系统中已有用户，注册需要管理员 token。请切换到「静态 Token（管理员）」模式填入管理员 token，再切回本页点「注册首个用户」（或保留 token 后重试）。";
    } else if (err instanceof ApiError && err.status === 409) {
      state.authError = `注册失败：用户名已被占用（409 ${err.code || "username_taken"}）`;
    } else if (err instanceof ApiError && err.status === 400) {
      state.authError = `注册失败：${err.message}（${err.code || "invalid_request"}；密码 8-256 字符）`;
    } else {
      state.authError = `注册失败：${formatApiError(err)}`;
    }
    scheduleRender();
  }
}

async function logoutAccount() {
  if (authBusy) return;
  const acct = state.account;
  state.authError = null;
  authBusy = true;
  scheduleRender();
  if (acct && acct.accessToken) {
    try {
      await apiFetch("/api/v1/auth/logout", { method: "POST", token: acct.accessToken });
    } catch {
      /* token may already be invalid/revoked — clear local state regardless */
    }
  }
  authBusy = false;
  clearAccount();
  state.identity = null;
  state.identityInvalid = false;
  if (state.authMode === "account") {
    state.identityKey = null;
    state.token = "";
    resetIdentityScopedState();
  }
  toast("已登出", "ok");
  scheduleRender();
}

// ---------------------------------------------------------------------------
// connection bar
// ---------------------------------------------------------------------------

function readInputsToState() {
  state.wsUrl = els.wsUrl.value.trim() || state.defaultWsUrl || FALLBACK_WS_URL;
  if (state.authMode === "token") state.staticToken = els.token.value.trim();
  state.machineId = els.machineId.value.trim() || "m1";
  state.agent = els.agent.value.trim() || "mock";
  persist();
}

async function applyAndConnect() {
  readInputsToState();
  if (state.authMode === "account" && !state.account) {
    toast("请先登录或注册首个用户，再连接", "bad");
    return;
  }
  if (!client) return;
  await activateIdentity();
}

function maybeCloseTerminalOnClientStatus() {
  if (!client) return;
  let info;
  try {
    info = client.getConnectionInfo();
  } catch {
    return;
  }
  // Client WS dropped / reconnecting / disconnected: close the old terminal
  // (hub kills client terminals when the terminal WS closes; reconnect fresh).
  if (info && info.status !== "connected" && terminal.isActive()) {
    terminal.closeForContextChange();
  }
}

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------

function bindAuthListeners() {
  els.tabAccount?.addEventListener("click", () => setAuthMode("account"));
  els.tabToken?.addEventListener("click", () => setAuthMode("token"));
  els.loginBtn?.addEventListener("click", () => loginWith((els.loginUsername.value || "").trim(), els.loginPassword.value || ""));
  els.registerBtn?.addEventListener("click", () => registerFirstUser());
  els.logoutBtn?.addEventListener("click", () => logoutAccount());
  for (const input of [els.loginUsername, els.loginPassword, els.registerNamespace]) {
    input?.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing) {
        ev.preventDefault();
        loginWith((els.loginUsername.value || "").trim(), els.loginPassword.value || "");
      }
    });
  }
}

function bindSearchListeners() {
  els.searchBtn?.addEventListener("click", () => runSearch());
  els.searchClearBtn?.addEventListener("click", () => clearSearch());
  els.searchInput?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.isComposing) {
      ev.preventDefault();
      runSearch();
    } else if (ev.key === "Escape") {
      if (searchActive()) clearSearch();
    }
  });
  // If the user unchecks/checks 「仅当前会话」 while results are showing, no
  // automatic request: the next Enter / 搜索 applies the new scope.
}

async function main() {
  // Default WS URL: /config (serve.ts) derives it from HUB_URL; otherwise fall
  // back to ws://127.0.0.1:8787/ws/v1/client.
  let defaultWsUrl = FALLBACK_WS_URL;
  try {
    const cfg = await apiFetch("/config");
    if (cfg && typeof cfg.wsUrl === "string" && cfg.wsUrl) defaultWsUrl = cfg.wsUrl;
  } catch {
    /* serve.ts /config missing -> keep fallback */
  }
  state.defaultWsUrl = defaultWsUrl;

  const urlToken = params.get("token");
  const urlWs = params.get("ws");
  const urlMachine = params.get("machine");
  const urlAgent = params.get("agent");
  const urlSession = params.get("session");

  state.wsUrl = urlWs || readStore(LS.wsUrl) || defaultWsUrl;
  state.staticToken = urlToken || readStore(LS.token) || "";
  state.account = readAccount();
  state.machineId = urlMachine || readStore(LS.machineId) || "m1";
  state.agent = urlAgent || readStore(LS.agent) || "mock";
  state.newSessionAgent = state.agent;
  state.newSessionModel = "";
  state.machineExplicit = Boolean(urlMachine || readStore(LS.machineId));

  // Auth mode: explicit ?token= always means 静态 Token (legacy links); else
  // restore the last used mode; else infer from stored credentials; else
  // default to 账号登录 with the 注册首个用户 CTA.
  const storedMode = readStore(LS.authMode);
  if (urlToken) state.authMode = "token";
  else if (storedMode === "account" || storedMode === "token") state.authMode = storedMode;
  else if (state.account) state.authMode = "account";
  else if (state.staticToken) state.authMode = "token";
  else state.authMode = "account";

  els.wsUrl.value = state.wsUrl;
  els.token.value = state.staticToken;
  els.machineId.value = state.machineId;
  els.agent.value = state.agent;
  if (els.newSessionAgent) els.newSessionAgent.value = state.newSessionAgent;
  syncNewSessionMachineSelect();
  syncNewSessionModelSelect();
  if (els.loginUsername && state.account?.username) els.loginUsername.value = state.account.username;
  persist();

  client = new CoreClient({
    onChange: (changes) => {
      handleCoreChanges(changes);
      noteCoreChanges(changes);
      scheduleRender();
    },
    onStatus: () => {
      maybeCloseTerminalOnClientStatus();
      scheduleRender();
    },
  });
  try {
    await client.init();
  } catch (err) {
    renderAuthUi();
    showFatal(`wasm core 初始化失败: ${formatApiError(err)}`);
    return;
  }

  // Debug handle for the console / smoke tests.
  window.__berry = {
    client,
    state,
    terminal,
    refreshQueue,
    refreshModels,
    refreshUsage,
    forkCurrentSession,
    rewindCurrentSession,
    applySessionMode,
    issueGoalCommand,
    respondPlanDecision,
    saveCurrentSessionTitle,
    setSessionPinned,
    setSessionArchived,
    deleteArchivedSession,
    markSessionRead,
  };

  // input persistence (top bar params -> localStorage)
  els.wsUrl.addEventListener("input", () => {
    state.wsUrl = els.wsUrl.value.trim() || defaultWsUrl;
    writeStore(LS.wsUrl, state.wsUrl);
  });
  els.token.addEventListener("input", () => {
    state.staticToken = els.token.value.trim();
    writeStore(LS.token, state.staticToken);
    scheduleRender();
  });
  els.machineId.addEventListener("input", () => {
    state.machineId = els.machineId.value.trim() || "m1";
    state.machineExplicit = true;
    writeStore(LS.machineId, state.machineId);
    if (els.newSessionMachine) {
      const hasOpt = Array.from(els.newSessionMachine.options || []).some((o) => o.value === state.machineId);
      if (hasOpt) els.newSessionMachine.value = state.machineId;
    }
  });
  els.agent.addEventListener("input", () => {
    state.agent = els.agent.value.trim() || "mock";
    writeStore(LS.agent, state.agent);
    // Keep the new-session agent selector in sync and refresh its models.
    state.newSessionAgent = state.agent;
    if (els.newSessionAgent && els.newSessionAgent.value !== state.agent) {
      els.newSessionAgent.value = state.agent;
    }
    scheduleModelsRefresh();
  });
  // ---- M4: new-session machine / agent / model controls ----
  els.newSessionMachine?.addEventListener("change", () => {
    const id = els.newSessionMachine.value;
    if (!id) return;
    state.machineId = id;
    state.machineExplicit = true;
    els.machineId.value = id;
    writeStore(LS.machineId, id);
    scheduleRender();
  });
  els.newSessionAgent?.addEventListener("input", () => {
    const ag = els.newSessionAgent.value.trim() || "mock";
    state.newSessionAgent = ag;
    state.agent = ag;
    if (els.agent.value !== ag) els.agent.value = ag;
    writeStore(LS.agent, ag);
    scheduleModelsRefresh();
  });
  els.newSessionModel?.addEventListener("change", () => {
    state.newSessionModel = els.newSessionModel.value || "";
  });
  // ---- M4: fork / rewind buttons ----
  els.forkBtn?.addEventListener("click", () => forkCurrentSession());
  els.rewindBtn?.addEventListener("click", () => rewindCurrentSession());
  els.rewindSeq?.addEventListener("input", () => {
    state.rewind.value = els.rewindSeq.value;
    state.rewind.dirty = true;
  });
  // ---- daily UX: title edit / pin / archive / delete / archived filter ----
  els.sessionTitleInput?.addEventListener("input", () => {
    if (!state.titleDraft || state.titleDraft.sessionId !== state.selectedSessionId) {
      state.titleDraft = { sessionId: state.selectedSessionId, value: els.sessionTitleInput.value, dirty: true };
    } else {
      state.titleDraft.value = els.sessionTitleInput.value;
      state.titleDraft.dirty = true;
    }
  });
  els.sessionTitleInput?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.isComposing) {
      ev.preventDefault();
      saveCurrentSessionTitle();
    }
  });
  els.sessionTitleSaveBtn?.addEventListener("click", () => saveCurrentSessionTitle());
  els.pinSessionBtn?.addEventListener("click", () => {
    const sid = state.selectedSessionId;
    if (!sid) return;
    const meta = (client && client.sessionMeta) || state.sessionMeta || {};
    setSessionPinned(sid, !meta.pinned);
  });
  els.archiveSessionBtn?.addEventListener("click", () => {
    const sid = state.selectedSessionId;
    if (!sid) return;
    const meta = (client && client.sessionMeta) || state.sessionMeta || {};
    setSessionArchived(sid, meta.status !== "archived");
  });
  els.deleteSessionBtn?.addEventListener("click", () => {
    const sid = state.selectedSessionId;
    if (!sid) return;
    deleteArchivedSession(sid);
  });
  els.sessionsArchivedFilter?.addEventListener("change", () => {
    state.sessionsFilter = els.sessionsArchivedFilter.value || "all";
    refreshSessions();
  });
  if (els.sessionsArchivedFilter) els.sessionsArchivedFilter.value = state.sessionsFilter || "all";
  // ---- M5: session mode / goal / plan controls ----
  els.modeApplyBtn?.addEventListener("click", () => applySessionMode());
  els.modePermission?.addEventListener("change", () => {
    const sid = state.selectedSessionId;
    if (!sid) return;
    if (state.modeDraft.sessionId !== sid) {
      state.modeDraft = { sessionId: sid, permissionMode: null, interactionMode: null };
    }
    state.modeDraft.permissionMode = els.modePermission.value;
    state.modeAction.error = null;
    scheduleRender();
  });
  els.modeInteraction?.addEventListener("change", () => {
    const sid = state.selectedSessionId;
    if (!sid) return;
    if (state.modeDraft.sessionId !== sid) {
      state.modeDraft = { sessionId: sid, permissionMode: null, interactionMode: null };
    }
    state.modeDraft.interactionMode = els.modeInteraction.value;
    state.modeAction.error = null;
    scheduleRender();
  });

  els.connectBtn.addEventListener("click", () => {
    applyAndConnect();
  });
  els.refreshMachinesBtn.addEventListener("click", () => refreshMachines());
  els.refreshSessionsBtn.addEventListener("click", () => refreshSessions());
  els.newSessionBtn.addEventListener("click", () => newSession());
  els.sendBtn.addEventListener("click", () => sendPrompt());
  els.cancelBtn.addEventListener("click", () => cancelTurn());
  els.promptInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      sendPrompt();
    }
  });
  bindAuthListeners();
  bindSearchListeners();
  terminal.bind();
  startQueuePolling();

  render();

  await activateIdentity({ initial: true, urlSession });
}

main().catch((err) => {
  showFatal(`页面初始化失败: ${formatApiError(err)}`);
});
