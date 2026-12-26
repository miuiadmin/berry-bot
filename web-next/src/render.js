// src/render.js — DOM rendering for Berry Web (M2).
//
// Data sources (all read-only):
//   * core `SessionView` (`sessionViewJson(sessionId)`): assistant/thinking
//     settled messages, in-flight streams, tools, pending permissions, plan,
//     goal, workflows, background, subagents, usage, errors, notices,
//     compactions, prompts, waiting, turns, mode, title, cursor ...
//   * core `ClientSnapshot` (`snapshotJson()`): `{ connection, sessions: [SessionView...] }`
//   * REST messages (`GET /api/v1/sessions/{id}/messages`): ONLY user rows
//     are rendered from REST. Assistant settled text comes exclusively from
//     core `message.settled` (view.messages) — never from REST — so settled
//     assistant text is never duplicated. If core `messages` already carries
//     a user item (e.g. fed from a `prompt.queued` event), the REST row for
//     the same id / localId is deduplicated.
//   * optimistic local user messages (pending until REST or core catches up)
//
// No frameworks, no innerHTML with untrusted strings: everything is built
// with `document.createElement` / text nodes via `h()`.

// ---------------------------------------------------------------------------
// tiny DOM builder
// ---------------------------------------------------------------------------

function appendChildren(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    el.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "class") el.className = value;
      else if (key === "dataset") Object.assign(el.dataset, value);
      else if (key === "style" && typeof value === "object") Object.assign(el.style, value);
      else if (key.startsWith("on") && typeof value === "function") {
        el.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (key === "disabled" || key === "checked" || key === "hidden" || key === "open") {
        el[key] = Boolean(value);
      } else {
        el.setAttribute(key, value === true ? "" : String(value));
      }
    }
  }
  appendChildren(el, children);
  return el;
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

export function badge(text, tone = "muted") {
  return h("span", { class: `badge badge-${tone}` }, String(text ?? ""));
}

// ---------------------------------------------------------------------------
// formatting helpers
// ---------------------------------------------------------------------------

export function fmtNum(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return String(n ?? "");
  return num.toLocaleString("en-US");
}

function fmtNumOrDash(n) {
  return n === null || n === undefined ? "–" : fmtNum(n);
}

export function fmtTime(ms) {
  if (ms === null || ms === undefined) return "";
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return "";
  const pad = (v) => String(v).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function fmtDateTime(ms) {
  if (ms === null || ms === undefined) return "";
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function truncate(text, max = 200) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  return `${s.slice(0, max)}… (共 ${s.length} 字符)`;
}

/** Compact one-line rendering of any JSON value. */
export function shortValue(value, max = 200) {
  if (value === null || value === undefined) return "";
  let text;
  if (typeof value === "string") text = value;
  else if (typeof value === "number" || typeof value === "boolean") text = String(value);
  else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  return truncate(text, max);
}

/** One tool input summary line (prefers likely command/path fields). */
export function summarizeInput(input) {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") return truncate(input, 200);
  if (typeof input === "object") {
    for (const key of ["command", "cmd", "path", "file_path", "filePath", "query", "pattern", "url", "prompt", "title"]) {
      const v = input[key];
      if (typeof v === "string" && v.trim()) return truncate(v, 200);
    }
  }
  return shortValue(input, 200);
}

/** Tool output as text (strings verbatim, objects as indented JSON). */
function valueToText(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** Extract text from a REST message row `content` (`{type:"text", text:...}` or string). */
export function messageContentText(content) {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  if (typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    if (Array.isArray(content.parts)) {
      return content.parts
        .map((p) => (typeof p === "string" ? p : p && typeof p.text === "string" ? p.text : ""))
        .join("");
    }
    return shortValue(content, 2000);
  }
  return String(content);
}

// ---------------------------------------------------------------------------
// status / tone maps
// ---------------------------------------------------------------------------

const TOOL_STATUS_TONE = {
  pending: "muted",
  in_progress: "info",
  awaiting_approval: "warn",
  completed: "ok",
  failed: "bad",
  cancelled: "muted",
  interrupted: "warn",
  unverifiable: "warn",
};

const GOAL_TONE = {
  active: "info",
  paused: "warn",
  blocked: "bad",
  usage_limited: "warn",
  budget_limited: "warn",
  complete: "ok",
};

const WORKFLOW_TONE = {
  running: "info",
  waiting: "warn",
  paused: "warn",
  completed: "ok",
  failed: "bad",
  cancelled: "muted",
  backgrounded: "muted",
  unknown: "muted",
};

const BG_TONE = {
  running: "info",
  monitoring: "info",
  waiting: "warn",
  blocked: "bad",
  completed: "ok",
  failed: "bad",
  cancelled: "muted",
  lost: "muted",
  unknown: "muted",
};

function phaseTone(status) {
  switch (status) {
    case "completed":
    case "done":
    case "succeeded":
      return "ok";
    case "running":
    case "in_progress":
    case "active":
    case "monitoring":
      return "info";
    case "failed":
    case "error":
    case "blocked":
      return "bad";
    case "waiting":
    case "paused":
    case "pending":
      return "warn";
    default:
      return "muted";
  }
}

const CONN_TONE = {
  idle: "muted",
  connecting: "warn",
  connected: "ok",
  reconnecting: "warn",
  disconnected: "muted",
  error: "bad",
};

const CONN_LABEL = {
  idle: "未配置",
  connecting: "连接中",
  connected: "已连接",
  reconnecting: "重连中",
  disconnected: "已断开",
  error: "连接错误",
};

// ---------------------------------------------------------------------------
// timeline model
// ---------------------------------------------------------------------------

const KIND_ORDER = { user: 0, thinking: 1, assistant: 2 };

function compareTimelineItems(a, b) {
  const ta = a.timestamp ?? Number.POSITIVE_INFINITY;
  const tb = b.timestamp ?? Number.POSITIVE_INFINITY;
  if (ta !== tb) return ta - tb;
  const pa = KIND_ORDER[a.kind] ?? 3;
  const pb = KIND_ORDER[b.kind] ?? 3;
  if (pa !== pb) return pa - pb;
  if (a.index !== b.index) return a.index - b.index;
  return (a.seq ?? 0) - (b.seq ?? 0);
}

/**
 * Merge timeline sources without duplicating settled text:
 *   - assistant / thinking items come ONLY from core `view.messages`
 *     (settled `message.settled` / `thinking.settled` events);
 *   - user items come from REST `/messages` (durable projection), plus any
 *     user items the core already knows from `prompt.queued`, plus optimistic
 *     local items not yet visible in either source.
 *   - REST assistant rows are deliberately ignored (settled text source is
 *     core only).
 */
export function buildTimelineModel({ view, restMessages = [], optimistic = [] }) {
  const core = view || {};
  const coreMessages = Array.isArray(core.messages) ? core.messages : [];
  const rest = Array.isArray(restMessages) ? restMessages : [];

  let order = 0;
  const nextIndex = () => {
    order += 1;
    return order;
  };

  // 1) REST messages: user rows only.
  const restUserIds = new Set();
  const restUserLocalIds = new Set();
  const restUserItems = [];
  for (const m of rest) {
    if (!m || m.role !== "user") continue;
    if (m.id) restUserIds.add(m.id);
    if (m.localId) restUserLocalIds.add(m.localId);
    restUserItems.push({
      index: nextIndex(),
      key: `rest:${m.id}`,
      kind: "user",
      role: "user",
      text: messageContentText(m.content),
      timestamp: m.createdAt ?? null,
      seq: m.seq ?? null,
      localId: m.localId ?? null,
      source: "rest",
      deliveryState: m.deliveryState ?? null,
    });
  }

  // 2) core messages: thinking + assistant settled text always; user items only
  //    when core knows them and REST does not (dedupe by id / localId).
  const coreItemByKey = new Map();
  const coreUserLocalIds = new Set();
  for (const m of coreMessages) {
    if (!m) continue;
    const role = m.role ?? "assistant";
    const kind = m.kind ?? "message";
    const id = m.id ?? "";
    const localId = m.localId ?? null;
    if (role === "user") {
      if ((id && restUserIds.has(id)) || (localId && restUserLocalIds.has(localId))) continue;
      if (localId) coreUserLocalIds.add(localId);
      coreItemByKey.set(`core:${id || localId}`, {
        index: nextIndex(),
        key: `core:${id || localId}`,
        kind: "user",
        role: "user",
        text: m.text ?? "",
        timestamp: m.timestamp ?? null,
        seq: m.seq ?? null,
        localId,
        source: "core",
      });
      continue;
    }
    coreItemByKey.set(`core:${id}`, {
      index: nextIndex(),
      key: `core:${id}`,
      kind: kind === "thinking" ? "thinking" : "assistant",
      role,
      text: m.text ?? "",
      timestamp: m.timestamp ?? null,
      seq: m.seq ?? null,
      streamId: m.streamId ?? null,
      source: "core",
    });
  }

  const items = [];
  for (const item of restUserItems) {
    // Core already has this user message (e.g. prompt.queued with text) -> keep the REST one
    // (durable) unless core has a local-only row; dedupe by localId.
    if (item.localId && coreItemByKey.has(`core:${item.localId}`)) {
      coreItemByKey.delete(`core:${item.localId}`);
    }
    items.push(item);
  }
  items.push(...coreItemByKey.values());

  // 3) optimistic local user messages (only until REST or core catches up).
  const seenLocal = new Set([...restUserLocalIds, ...coreUserLocalIds]);
  for (const o of optimistic || []) {
    if (!o || !o.clientMessageId) continue;
    if (seenLocal.has(o.clientMessageId)) continue;
    items.push({
      index: nextIndex(),
      key: `opt:${o.clientMessageId}`,
      kind: "user",
      role: "user",
      text: o.text ?? "",
      timestamp: o.createdAt ?? null,
      seq: null,
      localId: o.clientMessageId,
      source: "optimistic",
    });
  }

  items.sort(compareTimelineItems);

  // In-flight streams (mapped text / reasoning buffers).
  const streams = (Array.isArray(core.streams) ? core.streams : []).map((s) => ({
    key: `stream:${s.streamId}`,
    streamId: s.streamId,
    kind: s.kind === "reasoning" ? "thinking" : "stream",
    text: s.text ?? "",
    offset: s.offset ?? 0,
    revision: s.revision ?? 0,
    needsResync: Boolean(s.needsResync),
  }));

  return { items, streams };
}

// ---------------------------------------------------------------------------
// connection status
// ---------------------------------------------------------------------------

export function renderConnStatus(badgeEl, detailEl, connection) {
  const status = connection?.status ?? "idle";
  badgeEl.className = `badge badge-${CONN_TONE[status] ?? "muted"}`;
  badgeEl.textContent = CONN_LABEL[status] ?? status;
  badgeEl.title = connection?.detail || "";
  if (!detailEl) return;
  clear(detailEl);
  const parts = [];
  if (connection?.detail) parts.push(connection.detail);
  if (connection?.resync?.inFlight) parts.push(`resync… (${connection.resync.pendingReason ?? ""})`);
  const cursor = connection?.lastCursor;
  if (cursor) parts.push(`cursor ${cursor.epoch}:${cursor.seq}`);
  const wasm = connection?.wasm;
  if (wasm) parts.push(`core v${wasm.coreVersion} proto ${wasm.protocolVersion}/api ${wasm.apiVersion}`);
  if (parts.length) detailEl.appendChild(document.createTextNode(parts.join(" · ")));
  if (connection?.lastError) {
    if (parts.length) detailEl.appendChild(document.createTextNode(" · "));
    detailEl.appendChild(h("span", { class: "bad-text" }, `最近错误: ${connection.lastError}`));
  }
}

// ---------------------------------------------------------------------------
// sidebar: machines + sessions
// ---------------------------------------------------------------------------

export function renderMachines(el, { machines, selectedMachineId, onPick }) {
  clear(el);
  if (!machines || !machines.length) {
    el.appendChild(h("li", { class: "empty-hint small" }, "暂无机器（runner 未连到 hub？点「刷新」）"));
    return;
  }
  for (const m of machines) {
    const state = m.onlineState ?? "unknown";
    const tone = state === "online" ? "ok" : state === "offline" ? "muted" : "warn";
    el.appendChild(
      h(
        "li",
        { class: "machine-item" },
        h(
          "button",
          {
            type: "button",
            class: `machine-btn${m.id === selectedMachineId ? " active" : ""}`,
            title: `namespace=${m.namespace ?? ""} name=${m.name ?? ""} lastSeen=${m.lastSeenAt ?? ""}`,
            onclick: () => onPick && onPick(m.id),
          },
          h("span", { class: "machine-id mono" }, m.id),
          badge(state, tone),
          m.runnerVersion ? h("span", { class: "muted small" }, `v${m.runnerVersion}`) : null,
          m.lastSeenAt ? h("span", { class: "muted small" }, fmtDateTime(m.lastSeenAt)) : null,
        ),
      ),
    );
  }
}

export function renderSessions(
  el,
  { sessions, selectedSessionId, onSelect, onTogglePin, onToggleArchive, onDeleteSession },
) {
  clear(el);
  if (!sessions || !sessions.length) {
    el.appendChild(h("li", { class: "empty-hint small" }, "暂无会话（点「新建会话」）"));
    return;
  }
  for (const s of sessions) {
    const sid = s.id;
    const active = sid === selectedSessionId;
    const archived = s.status === "archived";
    const unread = typeof s.unreadCount === "number" && s.unreadCount > 0 ? s.unreadCount : 0;
    const badges = [];
    if (s.pinned) badges.push(h("span", { class: "badge badge-info small async-badge" }, "置顶"));
    if (unread > 0) {
      badges.push(
        h(
          "span",
          {
            class: `badge badge-warn small unread-badge`,
            title: `未读 ${unread} 条事件（lastSeq ${s.lastSeq ?? 0} - lastReadSeq ${s.lastReadSeq ?? 0}）`,
          },
          String(unread),
        ),
      );
    }
    if (s.titleLocked) badges.push(h("span", { class: "badge badge-muted small", title: "标题已手动锁定" }, "锁定"));
    if (archived) badges.push(h("span", { class: "badge badge-muted small" }, "已归档"));

    const actions = h("div", { class: "session-item-actions" });
    if (onTogglePin) {
      actions.appendChild(
        h(
          "button",
          {
            type: "button",
            class: "mini session-pin-btn",
            title: s.pinned ? "取消置顶（PATCH pinned=false）" : "置顶（PATCH pinned=true）",
            onclick: (ev) => {
              ev.stopPropagation();
              onTogglePin(sid, !s.pinned);
            },
          },
          s.pinned ? "取消置顶" : "置顶",
        ),
      );
    }
    if (onToggleArchive) {
      actions.appendChild(
        h(
          "button",
          {
            type: "button",
            class: "mini session-archive-btn",
            title: archived ? "恢复会话（PATCH status=active）" : "归档会话（PATCH status=archived）",
            onclick: (ev) => {
              ev.stopPropagation();
              onToggleArchive(sid, !archived);
            },
          },
          archived ? "恢复" : "归档",
        ),
      );
    }
    if (archived && onDeleteSession) {
      actions.appendChild(
        h(
          "button",
          {
            type: "button",
            class: "mini session-delete-btn",
            title: "永久删除归档会话（DELETE /sessions/{id}，需无排队/活跃 turn）",
            onclick: (ev) => {
              ev.stopPropagation();
              onDeleteSession(sid);
            },
          },
          "删除",
        ),
      );
    }

    el.appendChild(
      h(
        "li",
        { class: `session-item${active ? " active" : ""}${archived ? " archived" : ""}`, title: sid },
        h(
          "div",
          { class: "session-row" },
          h(
            "button",
            { type: "button", class: "session-btn", onclick: () => onSelect && onSelect(sid) },
            h(
              "div",
              { class: "session-title-row" },
              h("span", { class: "session-title" }, s.title || "(未命名会话)"),
              ...badges,
            ),
            h("div", { class: "session-sub mono small muted" }, sid),
            h(
              "div",
              { class: "session-sub small muted" },
              [s.machineId, s.agent, s.tag, s.status].filter(Boolean).join(" · ") || "–",
            ),
            h(
              "div",
              { class: "session-sub small muted" },
              `updated ${fmtDateTime(s.updatedAt)} · epoch ${s.epoch ?? 0} · lastSeq ${s.lastSeq ?? 0}`,
            ),
          ),
          actions.childNodes.length ? actions : null,
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// session header
// ---------------------------------------------------------------------------

export function renderSessionHeader(el, { sessionId, view, sessionMeta, connection, snapshot }) {
  clear(el);
  if (!sessionId) {
    el.appendChild(
      h("div", { class: "session-header-line" }, h("span", { class: "muted" }, "未选择会话：在左侧选择或新建一个会话。")),
    );
    return;
  }
  const meta = sessionMeta || {};
  const title = (view && view.title) || meta.title || "(未命名会话)";
  const parts = [];
  if (meta.machineId) parts.push(`machine ${meta.machineId}`);
  if (meta.agent) parts.push(`agent ${meta.agent}`);
  if (meta.model) parts.push(`model ${meta.model}`);
  if (meta.cwd) parts.push(`cwd ${meta.cwd}`);
  if (meta.tag) parts.push(`tag ${meta.tag}`);
  if (meta.status) parts.push(`status ${meta.status}`);
  if (meta.epoch !== undefined && meta.epoch !== null) parts.push(`epoch ${meta.epoch}`);
  if (meta.lastSeq !== undefined && meta.lastSeq !== null) parts.push(`lastSeq ${meta.lastSeq}`);

  const line1 = h(
    "div",
    { class: "session-header-line" },
    h("span", { class: "session-title-main" }, title),
    h("span", { class: "mono small muted" }, sessionId),
    meta.pinned ? badge("置顶", "info") : null,
    meta.titleLocked ? badge("标题已锁", "muted") : null,
    meta.machineId ? badge(`machine: ${meta.machineId}`, "muted") : null,
    view && view.state ? badge(`state: ${view.state}`, "info") : null,
    view && view.activeTurn
      ? badge(
          `turn ${view.activeTurn.turnId ?? ""}${view.activeTurn.status ? ` · ${view.activeTurn.status}` : ""}${view.activeTurn.model ? ` · ${view.activeTurn.model}` : ""}`,
          "info",
        )
      : null,
  );
  el.appendChild(line1);
  if (parts.length) {
    el.appendChild(h("div", { class: "session-sub small muted" }, parts.join(" · ")));
  }
  // Core snapshot sanity line (snapshotJson(): { connection, sessions: [...] }).
  const coreSessions = snapshot && Array.isArray(snapshot.sessions) ? snapshot.sessions.length : 0;
  const coreConn = snapshot && snapshot.connection ? snapshot.connection.status : "?";
  const rightBits = [`core sessions ${coreSessions}`, `core conn ${coreConn}`];
  if (connection?.resync?.lastCompletedAt) {
    rightBits.push(`last resync ${fmtTime(connection.resync.lastCompletedAt)} (${connection.resync.lastReason ?? ""}) ×${connection.resync.count}`);
  }
  el.appendChild(h("div", { class: "session-sub small muted" }, rightBits.join(" · ")));
}

// ---------------------------------------------------------------------------
// status panel (goal / plan / workflow / background / subagents / usage /
// errors / notices / compactions / questions / prompts / waiting)
// ---------------------------------------------------------------------------

// Drafts survive streaming re-renders (status panel DOM is rebuilt on every
// render). Keyed so switching sessions keeps per-session drafts.
const goalDrafts = new Map(); // sessionId -> {objective, budget, historyOpen}
const planFeedbackDrafts = new Map(); // `${sessionId}:${planId}` -> feedback string

function getGoalDraft(sessionId) {
  const key = String(sessionId ?? "");
  let draft = goalDrafts.get(key);
  if (!draft) {
    draft = { objective: "", budget: "", historyOpen: false };
    goalDrafts.set(key, draft);
  }
  return draft;
}

/** Clear the goal objective / budget draft inputs after a successful `set`. */
export function clearGoalDraft(sessionId) {
  const draft = goalDrafts.get(String(sessionId ?? ""));
  if (draft) {
    draft.objective = "";
    draft.budget = "";
  }
}

/** Clear the plan reject-feedback draft after a decision was submitted. */
export function clearPlanFeedbackDraft(sessionId, planId) {
  planFeedbackDrafts.delete(`${sessionId ?? ""}:${planId ?? ""}`);
}

function renderGoalBanner(goal) {
  const meta = [];
  if (goal.tokensUsed !== null && goal.tokensUsed !== undefined) {
    let tok = `tokens ${fmtNum(goal.tokensUsed)}`;
    if (goal.tokenBudget !== null && goal.tokenBudget !== undefined) {
      tok += ` / ${fmtNum(goal.tokenBudget)}`;
      if (goal.tokenBudget > 0) {
        tok += ` (${Math.round((goal.tokensUsed / goal.tokenBudget) * 100)}%)`;
      }
    }
    meta.push(tok);
  } else if (goal.tokenBudget !== null && goal.tokenBudget !== undefined) {
    meta.push(`tokenBudget ${fmtNum(goal.tokenBudget)}`);
  }
  if (goal.timeUsedSeconds !== null && goal.timeUsedSeconds !== undefined) meta.push(`time ${goal.timeUsedSeconds}s`);
  if (goal.iterations !== null && goal.iterations !== undefined) meta.push(`iterations ${goal.iterations}`);
  if (goal.checks !== null && goal.checks !== undefined) meta.push(`checks ${goal.checks}`);
  if (goal.confidence) meta.push(`confidence ${goal.confidence}`);
  if (goal.origin) meta.push(`origin ${goal.origin}`);
  if (goal.lastReason) meta.push(`reason ${goal.lastReason}`);

  return h(
    "div",
    { class: `goal-banner goal-${goal.status ?? "active"}` },
    h(
      "div",
      { class: "goal-head" },
      h("span", { class: "goal-tag" }, "GOAL"),
      badge(goal.status ?? "active", GOAL_TONE[goal.status] ?? "info"),
      meta.length ? h("span", { class: "muted small" }, meta.join(" · ")) : null,
      goal.goalId ? h("span", { class: "muted mono small" }, goal.goalId) : null,
    ),
    h("div", { class: "goal-objective" }, goal.objective || "(no objective)"),
  );
}

function renderPlanCard(plan, opts = {}) {
  const { sessionId, busy, error, onDecision } = opts;
  const entries = Array.isArray(plan.entries) ? plan.entries : [];
  const card = h(
    "div",
    { class: "card card-plan" },
    h(
      "div",
      { class: "card-head" },
      h("h3", {}, "Plan"),
      plan.kind ? badge(plan.kind, "muted") : null,
      plan.status ? badge(plan.status, phaseTone(plan.status)) : null,
      plan.planId ? h("span", { class: "muted mono small" }, plan.planId) : null,
    ),
  );
  if (entries.length) {
    card.appendChild(
      h(
        "ul",
        { class: "plan-entries" },
        entries.map((e, i) => {
          const st = e.status ?? "pending";
          const mark = st === "completed" ? "[x]" : st === "in_progress" ? "[~]" : "[ ]";
          return h(
            "li",
            { class: `plan-entry plan-${st}` },
            h("span", { class: "plan-mark" }, mark),
            h("span", { class: "plan-text" }, `${i + 1}. ${e.content ?? ""}`),
            e.priority ? h("span", { class: "muted small" }, `priority: ${e.priority}`) : null,
            badge(st, phaseTone(st)),
          );
        }),
      ),
    );
  } else if (plan.markdown) {
    card.appendChild(h("pre", { class: "pre-wrap" }, plan.markdown));
  } else {
    card.appendChild(h("div", { class: "muted small" }, "（无条目）"));
  }

  // Proposed-plan approval controls (D-06). Visibility mirrors the hub's
  // respond_plan checks: kind unset or `proposed_plan`; status not yet
  // `approved` / `rejected` (pending / proposed / unset).
  if (typeof onDecision === "function" && isPendingProposedPlan(plan)) {
    const draftKey = `${sessionId ?? ""}:${plan.planId ?? ""}`;
    const feedback = h("input", {
      type: "text",
      id: "plan-feedback-input",
      class: "plan-feedback-input",
      placeholder: "拒绝反馈 feedback（reject 可选，≤4000 字符）",
      disabled: Boolean(busy),
    });
    feedback.value = planFeedbackDrafts.get(draftKey) || "";
    feedback.addEventListener("input", () => {
      planFeedbackDrafts.set(draftKey, feedback.value);
    });
    card.appendChild(
      h(
        "div",
        { class: "plan-actions" },
        h(
          "button",
          {
            type: "button",
            class: "mini primary",
            id: "plan-approve-btn",
            disabled: Boolean(busy),
            title: "POST /api/v1/sessions/{id}/plan/approve {planId, decision:\"approve\"}",
            onclick: () => {
              if (!busy) onDecision(plan.planId, "approve", "");
            },
          },
          busy ? "提交中…" : "批准 (Approve)",
        ),
        feedback,
        h(
          "button",
          {
            type: "button",
            class: "mini",
            id: "plan-reject-btn",
            disabled: Boolean(busy),
            title: "POST /api/v1/sessions/{id}/plan/approve {planId, decision:\"reject\", feedback?}",
            onclick: () => {
              if (!busy) onDecision(plan.planId, "reject", feedback.value.trim());
            },
          },
          "拒绝 (Reject)",
        ),
      ),
    );
    card.appendChild(
      h(
        "div",
        { class: "muted small plan-hint" },
        "提交后由 hub 广播 plan.updated{status:\"approved\"|\"rejected\"} 更新状态",
      ),
    );
  }
  if (typeof onDecision === "function" && error) {
    card.appendChild(h("div", { class: "bad-text small plan-error", id: "plan-error" }, String(error)));
  }
  return card;
}

/** True while the plan is an actionable proposal (mirrors hub acceptance). */
function isPendingProposedPlan(plan) {
  if (!plan) return false;
  if (plan.kind && plan.kind !== "proposed_plan") return false;
  const status = String(plan.status ?? "").toLowerCase();
  if (!status) return true;
  return status === "pending" || status === "proposed";
}

/**
 * Goal section: current goal banner + set/show/pause/resume/clear controls +
 * recent `goal.command` history. `onCommand(command, payload)` is supplied by
 * main.js (`POST /api/v1/sessions/{id}/goal`).
 */
function renderGoalSection({ sessionId, goal, goalCommands, busy, error, onCommand }) {
  const hasControls = typeof onCommand === "function";
  if (!goal && !hasControls) return null;
  const card = h("div", { class: "card card-goal", id: "goal-card" });
  if (goal) {
    card.appendChild(renderGoalBanner(goal));
  } else if (hasControls) {
    card.appendChild(
      h("div", { class: "card-head" }, h("h3", {}, "Goal"), badge("none", "muted")),
    );
  }
  if (hasControls) {
    const draft = getGoalDraft(sessionId);
    const objectiveInput = h("input", {
      type: "text",
      id: "goal-objective-input",
      class: "goal-objective-input",
      placeholder: "objective（设置目标必填，≤4000 字符）",
      disabled: Boolean(busy),
    });
    objectiveInput.value = draft.objective || "";
    objectiveInput.addEventListener("input", () => {
      draft.objective = objectiveInput.value;
    });
    const budgetInput = h("input", {
      type: "number",
      id: "goal-budget-input",
      class: "goal-budget-input",
      min: "0",
      step: "1",
      placeholder: "tokenBudget（可选，≥0）",
      disabled: Boolean(busy),
    });
    budgetInput.value = draft.budget || "";
    budgetInput.addEventListener("input", () => {
      draft.budget = budgetInput.value;
    });
    const run = (command, payload) => {
      if (busy || !onCommand) return;
      onCommand(command, payload || {});
    };
    card.appendChild(
      h(
        "div",
        { class: "goal-form" },
        objectiveInput,
        budgetInput,
        h(
          "button",
          {
            type: "button",
            class: "mini primary",
            id: "goal-set-btn",
            disabled: Boolean(busy),
            title: "POST /goal {command:\"set\", objective, tokenBudget?}（需要在线 runner 且无活跃 turn）",
            onclick: () => run("set", { objective: objectiveInput.value.trim(), budgetRaw: budgetInput.value.trim() }),
          },
          "设置目标",
        ),
      ),
    );
    card.appendChild(
      h(
        "div",
        { class: "goal-actions" },
        h(
          "button",
          {
            type: "button",
            class: "mini",
            id: "goal-show-btn",
            disabled: Boolean(busy),
            title: "POST /goal {command:\"show\"}（本地执行，不需要 runner；随后刷新快照）",
            onclick: () => run("show"),
          },
          "刷新 (show)",
        ),
        h(
          "button",
          {
            type: "button",
            class: "mini",
            id: "goal-pause-btn",
            disabled: Boolean(busy) || !goal,
            title: "POST /goal {command:\"pause\"}",
            onclick: () => run("pause"),
          },
          "暂停",
        ),
        h(
          "button",
          {
            type: "button",
            class: "mini",
            id: "goal-resume-btn",
            disabled: Boolean(busy) || !goal,
            title: "POST /goal {command:\"resume\"}",
            onclick: () => run("resume"),
          },
          "恢复",
        ),
        h(
          "button",
          {
            type: "button",
            class: "mini",
            id: "goal-clear-btn",
            disabled: Boolean(busy) || !goal,
            title: "POST /goal {command:\"clear\"}",
            onclick: () => run("clear"),
          },
          "清除",
        ),
      ),
    );
    if (busy) card.appendChild(h("div", { class: "muted small goal-hint" }, "goal 命令发送中…"));
    if (error) {
      card.appendChild(h("div", { class: "bad-text small goal-error", id: "goal-error" }, String(error)));
    }
    const history = Array.isArray(goalCommands) ? goalCommands : [];
    if (history.length) {
      const recent = history.slice(-5).reverse();
      const details = h(
        "details",
        { class: "goal-history", open: Boolean(draft.historyOpen) },
        h("summary", { class: "small muted" }, `goal.command 历史（最近 ${recent.length}/${history.length} 条）`),
        h(
          "ul",
          { class: "goal-history-list" },
          recent.map((c) =>
            h(
              "li",
              { class: "compaction-item" },
              badge(c.action || "?", c.action === "show" ? "muted" : "info"),
              c.executedLocally ? badge("local", "muted") : null,
              c.objective ? h("span", { class: "muted small" }, truncate(c.objective, 100)) : null,
              c.timestamp ? h("span", { class: "muted small" }, fmtTime(c.timestamp)) : null,
              c.seq !== null && c.seq !== undefined ? h("span", { class: "muted small mono" }, `#${c.seq}`) : null,
            ),
          ),
        ),
      );
      details.addEventListener("toggle", () => {
        draft.historyOpen = details.open;
      });
      card.appendChild(details);
    }
  }
  return card;
}

function renderWorkflowCard(wf) {
  const card = h(
    "div",
    { class: "card card-workflow" },
    h(
      "div",
      { class: "card-head" },
      h("h3", {}, `Workflow: ${wf.name ?? wf.workflowId ?? "?"}`),
      badge(wf.status ?? "unknown", WORKFLOW_TONE[wf.status] ?? "muted"),
      wf.background ? badge("background", "muted") : null,
      wf.jobId ? h("span", { class: "muted mono small" }, `job ${wf.jobId}`) : null,
      wf.workflowId ? h("span", { class: "muted mono small" }, wf.workflowId) : null,
    ),
  );
  if (wf.description) card.appendChild(h("div", { class: "muted small" }, wf.description));

  const phases = Array.isArray(wf.phases) ? wf.phases : [];
  if (phases.length) {
    card.appendChild(
      h(
        "ol",
        { class: "wf-phases" },
        phases.map((p) =>
          h(
            "li",
            {},
            h("span", { class: "wf-phase-title" }, `${p.index}. ${p.title ?? "(untitled)"}`),
            p.status ? badge(p.status, phaseTone(p.status)) : null,
            p.detail ? h("div", { class: "muted small" }, p.detail) : null,
          ),
        ),
      ),
    );
  }

  const agents = Array.isArray(wf.agents) ? wf.agents : [];
  if (agents.length) {
    card.appendChild(
      h(
        "ul",
        { class: "wf-agents" },
        agents.map((a) => {
          const bits = [];
          if (a.model) bits.push(a.model);
          if (a.tokens !== null && a.tokens !== undefined) bits.push(`${fmtNum(a.tokens)} tok`);
          if (a.toolCalls !== null && a.toolCalls !== undefined) bits.push(`${a.toolCalls} tools`);
          if (a.durationMs !== null && a.durationMs !== undefined) bits.push(`${a.durationMs}ms`);
          if (a.agentId) bits.push(a.agentId);
          return h(
            "li",
            {},
            h("span", { class: "wf-agent-label" }, `${a.index}. ${a.label || a.agentId || "(agent)"}`),
            a.state ? badge(a.state, phaseTone(a.state)) : null,
            bits.length ? h("span", { class: "muted small" }, bits.join(" · ")) : null,
            a.error ? h("span", { class: "bad-text small" }, `error: ${a.error}`) : null,
          );
        }),
      ),
    );
  }

  if (wf.error) card.appendChild(h("div", { class: "bad-text small" }, `error: ${wf.error}`));
  if (wf.returnValue) {
    card.appendChild(
      h(
        "div",
        { class: "tool-row" },
        h("span", { class: "k" }, "return"),
        h("pre", { class: "tool-pre" }, shortValue(wf.returnValue, 500)),
      ),
    );
  }
  return card;
}

function renderBackgroundList(list) {
  return h(
    "div",
    { class: "card card-background" },
    h("div", { class: "card-head" }, h("h3", {}, `Background (${list.length})`)),
    h(
      "ul",
      { class: "bg-list" },
      list.map((t) =>
        h(
          "li",
          { class: `bg-item${t.needsUserAction ? " needs-action" : ""}` },
          h("span", { class: "bg-label" }, t.label || t.taskId || "(task)"),
          h("span", { class: "muted small mono" }, t.kind || "unknown"),
          badge(t.status || "unknown", BG_TONE[t.status] ?? "muted"),
          t.awaited ? badge("awaited", "info") : null,
          t.needsUserAction ? badge("needs user action", "bad") : null,
          t.exitCode !== null && t.exitCode !== undefined ? h("span", { class: "muted small" }, `exit ${t.exitCode}`) : null,
          t.command ? h("code", { class: "bg-command" }, t.command) : null,
          t.description ? h("span", { class: "muted small" }, truncate(t.description, 120)) : null,
          t.outputPath ? h("span", { class: "muted small mono" }, t.outputPath) : null,
        ),
      ),
    ),
  );
}

function renderSubagents(list) {
  return h(
    "div",
    { class: "card card-subagents" },
    h("div", { class: "card-head" }, h("h3", {}, `Subagents (${list.length})`)),
    h(
      "ul",
      { class: "bg-list" },
      list.map((a) =>
        h(
          "li",
          { class: "bg-item" },
          h("span", { class: "bg-label" }, a.title || a.agentId || "(agent)"),
          a.agentType ? h("span", { class: "muted small" }, a.agentType) : null,
          a.model ? h("span", { class: "muted small mono" }, a.model) : null,
          badge(a.status || "unknown", BG_TONE[a.status] ?? "muted"),
          a.parentAgentId ? h("span", { class: "muted small mono" }, `parent ${a.parentAgentId}`) : null,
          a.origin ? h("span", { class: "muted small" }, `origin ${a.origin}`) : null,
          a.driver ? h("span", { class: "muted small" }, `driver ${a.driver}`) : null,
          a.tokens !== null && a.tokens !== undefined ? h("span", { class: "muted small" }, `${fmtNum(a.tokens)} tok`) : null,
          a.result ? h("span", { class: "muted small" }, truncate(a.result, 140)) : null,
          a.error ? h("span", { class: "bad-text small" }, `error: ${a.error}`) : null,
        ),
      ),
    ),
  );
}

function renderUsage(usage) {
  const items = [
    ["model", usage.model],
    ["input", usage.inputTokens],
    ["output", usage.outputTokens],
    ["total", usage.totalTokens],
    ["thought", usage.thoughtTokens],
    ["cache read", usage.cacheReadTokens],
    ["cache creation", usage.cacheCreationTokens],
    [
      "context",
      usage.contextTokens !== null && usage.contextTokens !== undefined
        ? `${fmtNum(usage.contextTokens)}${usage.contextWindow !== null && usage.contextWindow !== undefined ? ` / ${fmtNum(usage.contextWindow)}` : ""}`
        : undefined,
    ],
  ].filter(([, v]) => v !== null && v !== undefined && v !== "");
  if (!items.length) return null;
  return h(
    "div",
    { class: "card card-usage" },
    h("div", { class: "card-head" }, h("h3", {}, "Usage")),
    h(
      "div",
      { class: "kv-grid" },
      items.map(([k, v]) =>
        h("div", { class: "kv" }, h("span", { class: "k" }, k), h("span", { class: "v" }, typeof v === "number" ? fmtNum(v) : String(v))),
      ),
    ),
  );
}

function renderErrors(errors) {
  return h(
    "div",
    { class: "card card-errors" },
    h("div", { class: "card-head" }, h("h3", {}, `Errors (${errors.length})`)),
    h(
      "ul",
      { class: "err-list" },
      errors.map((e) => {
        const err = e.error || {};
        const retry = e.retry;
        return h(
          "li",
          { class: `err-item${e.resolved ? " err-resolved" : ""}` },
          badge(e.resolved ? "resolved" : err.retryable ? "retryable" : "error", e.resolved ? "ok" : "bad"),
          h("span", { class: "mono small" }, err.kind || "error"),
          err.code ? h("span", { class: "mono small muted" }, err.code) : null,
          h("span", { class: "err-message" }, err.message || ""),
          retry
            ? h(
                "span",
                { class: "muted small" },
                `retry ${retry.attempt ?? "?"}/${retry.maxAttempts ?? "?"}${retry.retryAfterMs !== null && retry.retryAfterMs !== undefined ? ` · after ${retry.retryAfterMs}ms` : ""}${retry.message ? ` · ${retry.message}` : ""}`,
              )
            : null,
          e.timestamp ? h("span", { class: "muted small" }, fmtTime(e.timestamp)) : null,
        );
      }),
    ),
  );
}

function renderNotices(notices) {
  return h(
    "div",
    { class: "card card-notices" },
    h("div", { class: "card-head" }, h("h3", {}, `Notices (${notices.length})`)),
    h(
      "ul",
      { class: "notice-list" },
      notices.map((n) => {
        const sev = n.severity || "info";
        const tone = sev === "error" ? "bad" : sev === "warning" || sev === "warn" ? "warn" : "info";
        return h(
          "li",
          { class: "notice-item" },
          badge(sev, tone),
          n.title ? h("span", { class: "wf-agent-label" }, n.title) : null,
          n.message || n.description ? h("span", { class: "muted small" }, n.message || n.description) : null,
          n.timestamp ? h("span", { class: "muted small" }, fmtTime(n.timestamp)) : null,
        );
      }),
    ),
  );
}

function renderCompactions(compactions) {
  return h(
    "div",
    { class: "card card-compactions" },
    h("div", { class: "card-head" }, h("h3", {}, `Compactions (${compactions.length})`)),
    h(
      "ul",
      { class: "compaction-list" },
      compactions.map((c) =>
        h(
          "li",
          { class: "compaction-item" },
          badge(c.status || "unknown", phaseTone(c.status)),
          c.trigger ? h("span", { class: "muted small" }, `trigger ${c.trigger}`) : null,
          c.tokensBefore !== null && c.tokensBefore !== undefined
            ? h("span", { class: "muted small" }, `tokens ${fmtNum(c.tokensBefore)} → ${fmtNumOrDash(c.tokensAfter)}`)
            : null,
          c.summary ? h("span", { class: "muted small" }, truncate(c.summary, 160)) : null,
          c.error ? h("span", { class: "bad-text small" }, `error: ${c.error}`) : null,
          c.timestamp ? h("span", { class: "muted small" }, fmtTime(c.timestamp)) : null,
        ),
      ),
    ),
  );
}

function renderPromptDelivery(prompts) {
  return h(
    "div",
    { class: "card card-prompts" },
    h("div", { class: "card-head" }, h("h3", {}, `Prompt 投递状态 (${prompts.length})`)),
    h(
      "ul",
      { class: "prompt-list" },
      prompts.map((p) => {
        const tone =
          p.status === "consumed" || p.status === "steered" || p.status === "delivery_verified"
            ? "ok"
            : p.status === "cancelled" || p.status === "indeterminate"
              ? "bad"
              : p.status === "queued" || p.status === "requeued"
                ? "warn"
                : "muted";
        return h(
          "li",
          { class: "prompt-item" },
          h("span", { class: "mono small" }, truncate(p.key, 40)),
          badge(p.status || "unknown", tone),
          p.reason ? h("span", { class: "muted small" }, `reason: ${p.reason}`) : null,
          p.verdict ? h("span", { class: "muted small" }, `verdict: ${p.verdict}`) : null,
          p.timestamp ? h("span", { class: "muted small" }, fmtTime(p.timestamp)) : null,
        );
      }),
    ),
  );
}

/**
 * M4 usage summary line (`GET /api/v1/usage?sessionId=<sid>`).
 * `usage` is the UsageSummaryResponse JSON (`{inputTokens, outputTokens,
 * cacheReadTokens, cacheCreationTokens, thoughtTokens, totalTokens, events,
 * firstTimestamp?, lastTimestamp?, byModel?}`); returns null when unavailable
 * (404/5xx/network -> main.js clears it silently).
 */
export function renderUsageSummaryEl(usage) {
  if (!usage || typeof usage !== "object") return null;
  if (typeof usage.totalTokens !== "number" && typeof usage.events !== "number") return null;
  const byModel = Array.isArray(usage.byModel) ? usage.byModel : [];
  const title = byModel.length
    ? byModel
        .map(
          (m) =>
            `${m.model ?? "?"}: in ${fmtNum(m.inputTokens ?? 0)} / out ${fmtNum(m.outputTokens ?? 0)} / cache ${fmtNum(m.cacheReadTokens ?? 0)} / total ${fmtNum(m.totalTokens ?? 0)} (${fmtNum(m.events ?? 0)} events)`,
        )
        .join(" | ")
    : "GET /api/v1/usage?sessionId=…";
  const text = `Usage: in ${fmtNum(usage.inputTokens ?? 0)} / out ${fmtNum(usage.outputTokens ?? 0)} / cache ${fmtNum(usage.cacheReadTokens ?? 0)} / total ${fmtNum(usage.totalTokens ?? 0)} · ${fmtNum(usage.events ?? 0)} events`;
  return h("div", { class: "usage-summary small muted", id: "usage-summary", title }, text);
}

export function renderStatusPanel(
  el,
  {
    sessionId,
    view,
    sessionMeta,
    connection,
    usageSummary,
    goalState = null,
    onGoalCommand = null,
    planState = null,
    onPlanDecision = null,
  },
) {
  clear(el);
  if (!sessionId) return;
  // A brand-new session with zero events has no core SessionView yet; still
  // render the meta row (epoch 0 / cursor from the transport) so the pane is not blank.
  const v = view || {};

  // Waiting banner (prompt.wait_changed waiting=true).
  if (v.waiting && v.waiting.waiting) {
    el.appendChild(
      h(
        "div",
        { class: "goal-banner goal-paused" },
        h("div", { class: "goal-head" }, badge("waiting", "warn"), h("span", { class: "muted small" }, v.waiting.reason || "")),
      ),
    );
  }

  // Resync banner (driven by transport state; core view.needsResync is shown in meta).
  const rs = connection?.resync;
  if (rs && (rs.inFlight || rs.pendingReason || rs.lastError)) {
    const bits = [];
    if (rs.inFlight) bits.push(`正在重建快照 resync… (${rs.pendingReason ?? "?"})`);
    else if (rs.pendingReason) bits.push(`等待 resync (${rs.pendingReason})`);
    if (rs.lastError) bits.push(`resync 失败: ${rs.lastError}`);
    el.appendChild(
      h(
        "div",
        { class: "goal-banner goal-blocked" },
        h("div", { class: "goal-head" }, badge("resync", "bad"), h("span", { class: "small" }, bits.join(" · "))),
      ),
    );
  }

  // Goal section: current goal banner + set/show/pause/resume/clear controls
  // + recent goal.command history.
  const goalEl = renderGoalSection({
    sessionId,
    goal: v.goal,
    goalCommands: v.goalCommands,
    busy: Boolean(goalState && goalState.busy),
    error: goalState && goalState.error ? goalState.error : null,
    onCommand: onGoalCommand,
  });
  if (goalEl) el.appendChild(goalEl);

  // Session meta row. Prefer the REST session meta epoch when it is newer
  // than the core view epoch (e.g. after a rewind the new epoch has no events
  // yet, so the core view was reset to epoch 0 / may lag until the next event).
  const cursor = v.cursor ? `${v.cursor.epoch}:${v.cursor.seq}` : connection?.lastCursor ? `${connection.lastCursor.epoch}:${connection.lastCursor.seq}` : "–";
  const metaEpoch =
    sessionMeta && typeof sessionMeta.epoch === "number" ? sessionMeta.epoch : null;
  const viewEpoch = typeof v.epoch === "number" ? v.epoch : null;
  const shownEpoch =
    metaEpoch !== null && (viewEpoch === null || metaEpoch > viewEpoch) ? metaEpoch : (viewEpoch ?? 0);
  const metaLastSeq =
    sessionMeta && typeof sessionMeta.lastSeq === "number" ? sessionMeta.lastSeq : null;
  const shownLastSeq =
    metaLastSeq !== null && metaLastSeq > (v.lastSeq ?? 0) ? metaLastSeq : (v.lastSeq ?? 0);
  const meta = [
    `epoch ${shownEpoch}`,
    `cursor ${cursor}`,
    `lastSeq ${shownLastSeq}`,
    // core 的 needs_resync 标志在 resetSessionForResync 重建后会保留（core 只在
    // epoch 递增或 apply_snapshot 时清它）；传输层已成功 resync 后不再重复显示。
    v.needsResync && !(connection?.resync?.lastCompletedAt && !connection?.resync?.inFlight && !connection?.resync?.pendingReason)
      ? `core.needsResync=true${v.resyncReason ? ` (${v.resyncReason})` : ""}`
      : null,
    v.mode && v.mode.mode ? `mode ${v.mode.mode}` : null,
    v.mode && v.mode.permissionMode ? `perm ${v.mode.permissionMode}` : null,
    v.mode && v.mode.interactionMode ? `interaction ${v.mode.interactionMode}` : null,
    Array.isArray(v.turns) && v.turns.length ? `turns ${v.turns.length}` : null,
    v.activeTurn && v.activeTurn.startedAt ? `turn started ${fmtTime(v.activeTurn.startedAt)}` : null,
  ].filter(Boolean);
  el.appendChild(h("div", { class: "session-meta" }, meta.map((m) => h("span", {}, m))));

  // M4 usage summary line (only when GET /api/v1/usage returned 200; hidden
  // silently on 404/5xx/network errors).
  const usageEl = renderUsageSummaryEl(usageSummary);
  if (usageEl) el.appendChild(usageEl);

  // Plan (+ approve/reject controls for pending proposed plans).
  if (v.plan) {
    const planId = v.plan.planId;
    const planBusy = Boolean(planState && planState.busy && planState.planId === planId);
    const planError = planState && planState.planId === planId ? planState.error : null;
    el.appendChild(
      renderPlanCard(v.plan, {
        sessionId,
        busy: planBusy,
        error: planError,
        onDecision: onPlanDecision,
      }),
    );
  }

  // Workflows.
  const workflows = Array.isArray(v.workflows) ? v.workflows : [];
  for (const wf of workflows) el.appendChild(renderWorkflowCard(wf));

  // Background tasks.
  const background = Array.isArray(v.background) ? v.background : [];
  if (background.length) el.appendChild(renderBackgroundList(background));

  // Subagents.
  const subagents = Array.isArray(v.subagents) ? v.subagents : [];
  if (subagents.length) el.appendChild(renderSubagents(subagents));

  // Usage.
  if (v.usage) {
    const card = renderUsage(v.usage);
    if (card) el.appendChild(card);
  }

  // Questions are rendered as interactive sticky cards above the composer
  // (renderQuestions below); the status panel no longer duplicates them.

  // Errors / notices / compactions.
  const errors = Array.isArray(v.errors) ? v.errors : [];
  if (errors.length) el.appendChild(renderErrors(errors));
  const notices = Array.isArray(v.notices) ? v.notices : [];
  if (notices.length) el.appendChild(renderNotices(notices));
  const compactions = Array.isArray(v.compactions) ? v.compactions : [];
  if (compactions.length) el.appendChild(renderCompactions(compactions));

  // Prompt delivery states.
  const prompts = Array.isArray(v.prompts) ? v.prompts : [];
  if (prompts.length) el.appendChild(renderPromptDelivery(prompts));
}

// ---------------------------------------------------------------------------
// pending permissions (sticky above the composer)
// ---------------------------------------------------------------------------

function optionTone(kind) {
  const k = String(kind ?? "").toLowerCase();
  if (k.includes("reject") || k.includes("deny")) return "reject";
  if (k.includes("allow")) return "allow";
  return "other";
}

export function renderPermissions(el, { sessionId, permissions, busyRequestId, onSubmit }) {
  clear(el);
  const list = Array.isArray(permissions) ? permissions : [];
  if (!sessionId || !list.length) return;
  const wrap = h("div", { class: "permissions-wrap" });
  wrap.appendChild(h("div", { class: "permissions-title" }, `需要审批 · pending permissions (${list.length})`));
  for (const request of list) {
    const card = h("div", { class: "perm-card" });
    const options = Array.isArray(request.options) ? request.options : [];
    const busy = busyRequestId === request.requestId;
    card.appendChild(
      h(
        "div",
        { class: "perm-head" },
        h("span", { class: "perm-title" }, request.title || "(no title)"),
        request.kind ? badge(request.kind, "warn") : null,
        request.toolCallId ? h("span", { class: "mono small muted" }, `toolCallId: ${request.toolCallId}`) : null,
        h("span", { class: "mono small muted" }, `requestId: ${request.requestId}`),
      ),
    );
    if (request.description) card.appendChild(h("div", { class: "perm-desc" }, request.description));
    if (request.input !== null && request.input !== undefined && request.input !== "") {
      card.appendChild(h("pre", { class: "perm-input" }, shortValue(request.input, 600)));
    }
    const optionRow = h("div", { class: "perm-options" });
    if (!options.length) {
      optionRow.appendChild(h("span", { class: "muted small" }, "options 为空（没有可选的 optionId）"));
    }
    for (const opt of options) {
      const tone = optionTone(opt.kind);
      const label = `${opt.name || opt.optionId}${opt.kind ? ` · ${opt.kind}` : ""}`;
      optionRow.appendChild(
        h(
          "button",
          {
            type: "button",
            class: `opt-${tone}`,
            disabled: busy,
            title: `optionId=${opt.optionId}`,
            onclick: () => {
              if (onSubmit && !busy) onSubmit(request.requestId, opt.optionId);
            },
          },
          busy ? "提交中…" : label,
        ),
      );
    }
    card.appendChild(optionRow);
    wrap.appendChild(card);
  }
  el.appendChild(wrap);
}

// ---------------------------------------------------------------------------
// timeline rendering
// ---------------------------------------------------------------------------

function renderLongText(label, text, max = 600) {
  const full = text ?? "";
  if (full.length <= max) {
    return h("div", { class: "tool-row" }, h("span", { class: "k" }, label), h("pre", { class: "tool-pre" }, full));
  }
  return h(
    "div",
    { class: "tool-row" },
    h("span", { class: "k" }, label),
    h(
      "div",
      { style: { flex: "1", minWidth: "0" } },
      h("pre", { class: "tool-pre" }, `${full.slice(0, max)}…`),
      h(
        "details",
        { class: "tool-details" },
        h("summary", {}, `展开全部 (${full.length} 字符)`),
        h("pre", { class: "tool-pre" }, full),
      ),
    ),
  );
}

function renderToolCard(tool) {
  const status = tool.status ?? "pending";
  const tone = TOOL_STATUS_TONE[status] ?? "muted";
  const name = tool.name ?? tool.nativeName ?? tool.callId ?? "tool";
  const inputText = summarizeInput(tool.input);
  const head = h(
    "div",
    { class: "tool-head" },
    h("span", { class: "tool-name" }, name),
    tool.title ? h("span", { class: "tool-title" }, tool.title) : null,
    badge(status, tone),
    tool.kind ? h("span", { class: "muted mono small" }, tool.kind) : null,
    tool.callId ? h("span", { class: "muted mono small" }, tool.callId) : null,
  );
  const body = [];
  if (tool.scope) {
    body.push(h("div", { class: "tool-row" }, h("span", { class: "k" }, "scope"), h("span", { class: "v" }, tool.scope)));
  }
  if (inputText) {
    body.push(h("div", { class: "tool-row" }, h("span", { class: "k" }, "input"), h("pre", { class: "tool-pre" }, inputText)));
  }
  if (tool.error) body.push(h("div", { class: "tool-error" }, `error: ${tool.error}`));
  if (tool.exitCode !== null && tool.exitCode !== undefined) {
    body.push(h("div", { class: "tool-row" }, h("span", { class: "k" }, "exit"), h("span", { class: "v" }, String(tool.exitCode))));
  }
  if (tool.output !== null && tool.output !== undefined && tool.output !== "") {
    body.push(renderLongText("output", valueToText(tool.output), 600));
  }
  if (Array.isArray(tool.changes) && tool.changes.length) {
    body.push(
      h(
        "div",
        { class: "tool-row" },
        h("span", { class: "k" }, "changes"),
        h(
          "ul",
          { class: "tool-changes" },
          tool.changes.map((ch) =>
            h("li", {}, `${ch.operation ? `${ch.operation} ` : ""}${ch.path ?? ""}${ch.diff ? " (+diff)" : ""}`),
          ),
        ),
      ),
    );
  }
  if (tool.progress !== null && tool.progress !== undefined && typeof tool.progress !== "object") {
    body.push(h("div", { class: "tool-row" }, h("span", { class: "k" }, "progress"), h("span", { class: "v" }, String(tool.progress))));
  }
  return h(
    "div",
    { class: `tool-card tool-status-${status}` },
    head,
    body.length ? h("div", { class: "tool-body" }, body) : null,
  );
}

function renderTimelineItem(item) {
  if (item.kind === "user") {
    const metaParts = [fmtTime(item.timestamp)];
    if (item.source === "rest") metaParts.push("REST");
    else if (item.source === "optimistic") metaParts.push("发送中…");
    else if (item.source === "core") metaParts.push("本地");
    if (item.deliveryState && item.deliveryState !== "delivered") metaParts.push(`投递: ${item.deliveryState}`);
    if (item.localId) metaParts.push(`clientMessageId ${item.localId}`);
    return h(
      "div",
      { class: `msg msg-user${item.source === "optimistic" ? " msg-pending" : ""}` },
      h("div", { class: "msg-body" }, item.text),
      h("div", { class: "msg-meta" }, metaParts.filter(Boolean).join(" · ")),
    );
  }
  if (item.kind === "thinking") {
    const text = item.text || "";
    return h(
      "details",
      { class: "msg msg-thinking" },
      h("summary", {}, `thinking${item.timestamp ? ` · ${fmtTime(item.timestamp)}` : ""} · ${text.length} 字符`),
      h("pre", { class: "msg-body thinking-body" }, text),
    );
  }
  // assistant settled text
  return h(
    "div",
    { class: "msg msg-assistant" },
    h(
      "div",
      { class: "msg-label" },
      `assistant${item.timestamp ? ` · ${fmtTime(item.timestamp)}` : ""}${item.seq !== null && item.seq !== undefined ? ` · #${item.seq}` : ""}`,
    ),
    h("div", { class: "msg-body" }, item.text),
  );
}

function renderStreamItem(s) {
  const isThinking = s.kind === "thinking";
  const label = `${isThinking ? "thinking" : "assistant"} · 流式 (${s.streamId ?? ""})${s.needsResync ? " · needsResync" : ""}`;
  return h(
    "div",
    { class: `msg ${isThinking ? "msg-thinking" : "msg-assistant"} msg-streaming` },
    h("div", { class: "msg-label" }, label),
    h("div", { class: "msg-body" }, s.text || "…"),
  );
}

export function renderTimeline(el, { view, restMessages, optimistic }) {
  clear(el);
  const model = buildTimelineModel({ view, restMessages, optimistic });
  if (!model.items.length && !model.streams.length) {
    el.appendChild(h("div", { class: "empty-hint" }, "暂无消息。在下方输入 prompt 发送，或点左侧「新建会话」。"));
  }
  for (const item of model.items) el.appendChild(renderTimelineItem(item));
  for (const stream of model.streams) el.appendChild(renderStreamItem(stream));

  // Tool cards in core `tools` order (first-seen order).
  const tools = Array.isArray(view?.tools) ? view.tools : [];
  if (tools.length) {
    const section = h("section", { class: "tools-section" }, h("h3", { class: "section-title" }, `工具调用 (${tools.length})`));
    for (const tool of tools) section.appendChild(renderToolCard(tool));
    el.appendChild(section);
  }
}

// ---------------------------------------------------------------------------
// questions (M3): interactive sticky cards above the composer
// ---------------------------------------------------------------------------
//
// Data source: `SessionView.questions: QuestionRecord[]` (core serde camelCase):
//   { requestId, sessionId?, turnId?, toolCallId?, prompt?, fields? }
//
// `fields` comes from the runner's ACP adapter (see berry-runner/src/acp.rs):
//   * JSON Schema object (elicitation/create `requestedSchema`):
//       { type:"object", properties:{ choice:{ type:"string", title:"Pick one",
//           oneOf:[{const:"A",title:"A"},{const:"B",title:"B"}] } },
//         required:["choice"] }
//     -> answers = { choice: "A", ... }  (one widget per property; multi-property
//        combined; oneOf/enum -> option buttons; string -> text; boolean ->
//        checkbox; number/integer -> number input; type:"array" -> multi-select)
//   * Cursor `cursor/ask_question` (`fields = { questions: [...] }`):
//       { questions:[{ id, prompt, options:[{id,label}] }] }
//     -> answers = { [questionId]: ["selectedOptionId", ...] } (bare map; acp.rs
//        also accepts an `{answers:{...}}` envelope; text answers are strings)
//   * Plain `fields.options` (elicitation without a schema) or top-level
//     `oneOf`/`enum` -> answers = { answer: <selected value> }
//   * No fields -> single text input -> answers = { answer: text }
//
// Decline / skip submits `{answers: null}`: the hub's RespondQuestionBody has
// `answers: Option<Value>` (null/omitted -> None -> runner replies
// `{"action":"decline"}` and emits `question.cancelled{reason:"declined"}`).
// IMPORTANT: `{}` is a non-null Some object -> would be treated as accept with
// an empty content payload, so never send `{}` to decline.
//
// Draft input values live in `questionDrafts` (keyed by sessionId:requestId)
// so streaming re-renders do not wipe what the user is typing.

const questionDrafts = new Map(); // `${sessionId}:${requestId}` -> {values:{}, validation:""}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function getQuestionDraft(key) {
  let d = questionDrafts.get(key);
  if (!d) {
    d = { values: {}, validation: "" };
    questionDrafts.set(key, d);
  }
  return d;
}

/** Normalize one option across oneOf/enum/options/cursor ask_question shapes. */
function normalizeQuestionOption(opt) {
  if (opt === null || opt === undefined) return { value: opt, label: String(opt), id: String(opt) };
  if (typeof opt === "string" || typeof opt === "number" || typeof opt === "boolean") {
    const s = String(opt);
    return { value: opt, label: s, id: s };
  }
  if (!isPlainObject(opt)) return { value: opt, label: String(opt), id: String(opt) };
  let value;
  if ("const" in opt) value = opt.const;
  else if ("value" in opt) value = opt.value;
  else if ("enum" in opt) value = opt.enum;
  else if ("id" in opt) value = opt.id;
  else if ("optionId" in opt) value = opt.optionId;
  else value = opt.label ?? opt.name ?? opt.title ?? opt.text ?? "";
  const label = opt.title ?? opt.label ?? opt.name ?? opt.text ?? opt.display;
  const idCandidate = opt.id ?? opt.optionId ?? opt.value ?? opt.const ?? value;
  return {
    value,
    label: label !== undefined && label !== null ? String(label) : shortValue(value, 80),
    id: idCandidate === undefined || idCandidate === null ? shortValue(value, 80) : String(idCandidate),
  };
}

/** Extract option descriptors from a JSON schema property (oneOf/enum/anyOf/items). */
function schemaOptions(prop) {
  if (!isPlainObject(prop)) return [];
  const list = [];
  const pushAll = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const o of arr) list.push(normalizeQuestionOption(o));
  };
  if (Array.isArray(prop.oneOf)) pushAll(prop.oneOf);
  else if (Array.isArray(prop.anyOf)) pushAll(prop.anyOf);
  else if (Array.isArray(prop.enum)) pushAll(prop.enum);
  else if (isPlainObject(prop.items) && Array.isArray(prop.items.oneOf)) pushAll(prop.items.oneOf);
  else if (isPlainObject(prop.items) && Array.isArray(prop.items.enum)) pushAll(prop.items.enum);
  return list;
}

/** Classify `question.fields` into a form shape. */
export function classifyQuestionFields(fields) {
  if (!isPlainObject(fields)) return { kind: "text" };
  if (Array.isArray(fields.questions)) {
    const qs = fields.questions
      .map((q, i) => {
        if (typeof q === "string") return { id: `q${i}`, prompt: q, options: [], multi: false, required: true };
        if (!isPlainObject(q)) return null;
        const idRaw = q.id ?? q.questionId ?? q.key;
        const id = idRaw === undefined || idRaw === null || String(idRaw).trim() === "" ? `q${i}` : String(idRaw);
        const prompt = q.prompt ?? q.question ?? q.title ?? q.header ?? q.message ?? q.label ?? id;
        const rawOptions = Array.isArray(q.options) ? q.options : Array.isArray(q.choices) ? q.choices : [];
        const multi =
          q.multiSelect === true || q.multiple === true || q.allowMultiple === true || q.type === "multi_select" || q.multi_select === true;
        const required = q.required === false || q.optional === true ? false : true;
        return { id, prompt: String(prompt), options: rawOptions.map(normalizeQuestionOption), multi, required };
      })
      .filter(Boolean);
    return { kind: "cursor", questions: qs };
  }
  if (isPlainObject(fields.properties)) {
    const required = Array.isArray(fields.required) ? fields.required.map((r) => String(r)) : [];
    return { kind: "schema", properties: fields.properties, required };
  }
  if (Array.isArray(fields.options)) {
    return { kind: "options", options: fields.options.map(normalizeQuestionOption), required: fields.required !== false };
  }
  if (Array.isArray(fields.oneOf) || Array.isArray(fields.enum)) {
    const opts = schemaOptions(fields);
    if (opts.length) return { kind: "options", options: opts, required: fields.required !== false };
  }
  return { kind: "text" };
}

function buildQuestionCard({ sid, question, busyRequestId, awaiting, errors, onSubmit, onDecline }) {
  const key = `${sid}:${question.requestId}`;
  const draft = getQuestionDraft(key);
  const values = draft.values;
  const busy = busyRequestId === question.requestId;
  const isAwaiting = Boolean(awaiting && awaiting[key]);
  const locked = busy || isAwaiting;
  const serverError = errors && errors[key] ? String(errors[key]) : "";
  draft.validation = "";

  const shape = classifyQuestionFields(question.fields);
  const card = h("div", { class: "question-card", dataset: { requestId: question.requestId, shape: shape.kind } });

  const headBits = [h("span", { class: "question-title" }, "需要回答")];
  if (question.toolCallId) headBits.push(h("span", { class: "mono small muted" }, `toolCallId: ${question.toolCallId}`));
  headBits.push(h("span", { class: "mono small muted" }, `requestId: ${question.requestId}`));
  card.appendChild(h("div", { class: "question-head" }, headBits));
  if (question.prompt) card.appendChild(h("div", { class: "question-prompt" }, question.prompt));

  const validationEl = h("span", { class: "question-validation bad-text small", hidden: true });
  const noteEl = h("span", { class: "question-note muted small" });
  function clearValidation() {
    draft.validation = "";
    validationEl.hidden = true;
    validationEl.textContent = "";
  }
  function setValidation(msg) {
    draft.validation = msg || "";
    if (msg) {
      validationEl.hidden = false;
      validationEl.textContent = msg;
    } else {
      clearValidation();
    }
  }

  let shapeCollect = () => ({ answers: {}, missing: [] });

  if (shape.kind === "schema") {
    const entries = Object.entries(shape.properties);
    const requiredSet = new Set(shape.required);
    for (const [propKey, propRaw] of entries) {
      const prop = isPlainObject(propRaw) ? propRaw : {};
      const required = requiredSet.has(propKey);
      const title = prop.title ? String(prop.title) : propKey;
      const opts = schemaOptions(prop);
      const multi = prop.type === "array" || prop.multiSelect === true || prop.multiple === true;
      const fieldWrap = h("div", { class: "question-field", dataset: { field: propKey } });
      const labelBits = [h("span", { class: "question-field-label" }, title), required ? h("span", { class: "req", title: "必填" }, " *") : null];
      if (prop.description) labelBits.push(h("span", { class: "muted small" }, ` — ${prop.description}`));
      fieldWrap.appendChild(h("div", { class: "question-field-label-row" }, labelBits));

      // Seed defaults from the schema when there is no draft value yet.
      if (prop.default !== undefined && values[propKey] === undefined) {
        if (opts.length) {
          if (multi && Array.isArray(prop.default)) {
            values[propKey] = prop.default
              .map((d) => opts.findIndex((o) => JSON.stringify(o.value) === JSON.stringify(d)))
              .filter((i) => i >= 0);
          } else {
            const idx = opts.findIndex((o) => JSON.stringify(o.value) === JSON.stringify(prop.default));
            if (idx >= 0) values[propKey] = idx;
          }
        } else if (prop.type === "boolean") {
          values[propKey] = prop.default === true;
        } else {
          values[propKey] = String(prop.default);
        }
      }

      if (opts.length) {
        if (multi && !Array.isArray(values[propKey])) values[propKey] = [];
        const row = h("div", { class: "question-options" });
        const btns = [];
        for (let i = 0; i < opts.length; i += 1) {
          const opt = opts[i];
          const isSel = () =>
            multi ? (Array.isArray(values[propKey]) ? values[propKey] : []).includes(i) : values[propKey] === i;
          const btn = h(
            "button",
            {
              type: "button",
              class: `question-option${isSel() ? " selected" : ""}`,
              "aria-pressed": isSel() ? "true" : "false",
              dataset: { value: opt.id, field: propKey },
              title: `value=${shortValue(opt.value, 80)}`,
              disabled: locked,
            },
            opt.label,
          );
          btn.addEventListener("click", () => {
            if (locked) return;
            if (multi) {
              const cur = Array.isArray(values[propKey]) ? values[propKey].slice() : [];
              const at = cur.indexOf(i);
              if (at >= 0) cur.splice(at, 1);
              else cur.push(i);
              values[propKey] = cur;
            } else {
              values[propKey] = i;
            }
            clearValidation();
            for (let j = 0; j < btns.length; j += 1) {
              const sel = multi
                ? (Array.isArray(values[propKey]) ? values[propKey] : []).includes(j)
                : values[propKey] === j;
              btns[j].classList.toggle("selected", sel);
              btns[j].setAttribute("aria-pressed", sel ? "true" : "false");
            }
          });
          btns.push(btn);
          row.appendChild(btn);
        }
        fieldWrap.appendChild(row);
      } else if (prop.type === "boolean") {
        if (values[propKey] === undefined) values[propKey] = false;
        const cb = h("input", { type: "checkbox", checked: values[propKey] === true, disabled: locked });
        cb.addEventListener("change", () => {
          values[propKey] = Boolean(cb.checked);
          clearValidation();
        });
        fieldWrap.appendChild(
          h("label", { class: "question-checkbox" }, cb, h("span", { class: "small" }, required ? `${title}（必选）` : title)),
        );
      } else if (prop.type === "number" || prop.type === "integer") {
        const inp = h("input", {
          type: "number",
          class: "question-text-input",
          dataset: { field: propKey },
          placeholder: prop.description || `输入 ${title}`,
          disabled: locked,
        });
        inp.value = values[propKey] === undefined ? "" : String(values[propKey]);
        inp.addEventListener("input", () => {
          values[propKey] = inp.value;
          clearValidation();
        });
        fieldWrap.appendChild(inp);
      } else {
        const inp = h("input", {
          type: "text",
          class: "question-text-input",
          dataset: { field: propKey },
          placeholder: prop.description || `输入 ${title}`,
          disabled: locked,
        });
        inp.value = values[propKey] === undefined ? "" : String(values[propKey]);
        inp.addEventListener("input", () => {
          values[propKey] = inp.value;
          clearValidation();
        });
        fieldWrap.appendChild(inp);
      }
      card.appendChild(fieldWrap);
    }

    shapeCollect = () => {
      const answers = {};
      const missing = [];
      for (const [propKey, propRaw] of entries) {
        const prop = isPlainObject(propRaw) ? propRaw : {};
        const required = requiredSet.has(propKey);
        const title = prop.title ? String(prop.title) : propKey;
        const opts = schemaOptions(prop);
        const multi = prop.type === "array" || prop.multiSelect === true || prop.multiple === true;
        const v = values[propKey];
        if (opts.length) {
          if (multi) {
            const arr = Array.isArray(v) ? v.filter((i) => typeof i === "number" && i >= 0 && i < opts.length) : [];
            if (!arr.length) {
              if (required) missing.push(title);
              continue;
            }
            answers[propKey] = arr.map((i) => opts[i].value);
          } else {
            if (typeof v !== "number" || v < 0 || v >= opts.length) {
              if (required) missing.push(title);
              continue;
            }
            answers[propKey] = opts[v].value;
          }
        } else if (prop.type === "boolean") {
          const b = v === true;
          if (required && !b) {
            missing.push(`${title}（需勾选）`);
            continue;
          }
          answers[propKey] = b;
        } else if (prop.type === "number" || prop.type === "integer") {
          const raw = v === undefined || v === null ? "" : String(v).trim();
          if (!raw) {
            if (required) missing.push(title);
            continue;
          }
          const n = Number(raw);
          if (!Number.isFinite(n)) {
            missing.push(`${title}（需数字）`);
            continue;
          }
          answers[propKey] = n;
        } else {
          const s = v === undefined || v === null ? "" : String(v);
          if (!s.trim()) {
            if (required) missing.push(title);
            continue;
          }
          answers[propKey] = s;
        }
      }
      return { answers, missing };
    };
  } else if (shape.kind === "cursor") {
    const qs = shape.questions;
    qs.forEach((q, qi) => {
      const fieldKey = `q${qi}`;
      const qWrap = h("div", { class: "question-field", dataset: { field: q.id, question: String(qi) } });
      const labelBits = [
        h("span", { class: "question-field-label" }, q.prompt),
        q.required ? h("span", { class: "req", title: "必填" }, " *") : null,
      ];
      if (q.multi) labelBits.push(h("span", { class: "muted small" }, "（可多选）"));
      qWrap.appendChild(h("div", { class: "question-field-label-row" }, labelBits));
      if (q.options.length) {
        if (q.multi && !Array.isArray(values[fieldKey])) values[fieldKey] = [];
        const row = h("div", { class: "question-options" });
        const btns = [];
        for (let i = 0; i < q.options.length; i += 1) {
          const opt = q.options[i];
          const isSel = () =>
            q.multi
              ? (Array.isArray(values[fieldKey]) ? values[fieldKey] : []).includes(i)
              : values[fieldKey] === i;
          const btn = h(
            "button",
            {
              type: "button",
              class: `question-option${isSel() ? " selected" : ""}`,
              "aria-pressed": isSel() ? "true" : "false",
              dataset: { value: opt.id, field: q.id, question: String(qi) },
              title: `optionId=${opt.id}`,
              disabled: locked,
            },
            opt.label,
          );
          btn.addEventListener("click", () => {
            if (locked) return;
            if (q.multi) {
              const cur = Array.isArray(values[fieldKey]) ? values[fieldKey].slice() : [];
              const at = cur.indexOf(i);
              if (at >= 0) cur.splice(at, 1);
              else cur.push(i);
              values[fieldKey] = cur;
            } else {
              values[fieldKey] = i;
            }
            clearValidation();
            for (let j = 0; j < btns.length; j += 1) {
              const sel = q.multi
                ? (Array.isArray(values[fieldKey]) ? values[fieldKey] : []).includes(j)
                : values[fieldKey] === j;
              btns[j].classList.toggle("selected", sel);
              btns[j].setAttribute("aria-pressed", sel ? "true" : "false");
            }
          });
          btns.push(btn);
          row.appendChild(btn);
        }
        qWrap.appendChild(row);
      } else {
        const inp = h("input", {
          type: "text",
          class: "question-text-input",
          dataset: { field: q.id, question: String(qi) },
          placeholder: `回答 ${q.prompt}`,
          disabled: locked,
        });
        inp.value = values[fieldKey] === undefined ? "" : String(values[fieldKey]);
        inp.addEventListener("input", () => {
          values[fieldKey] = inp.value;
          clearValidation();
        });
        qWrap.appendChild(inp);
      }
      card.appendChild(qWrap);
    });

    shapeCollect = () => {
      const answers = {};
      const missing = [];
      qs.forEach((q, qi) => {
        const fieldKey = `q${qi}`;
        const v = values[fieldKey];
        if (q.options.length) {
          if (q.multi) {
            const arr = Array.isArray(v) ? v.filter((i) => typeof i === "number" && i >= 0 && i < q.options.length) : [];
            if (!arr.length) {
              if (q.required) missing.push(q.prompt);
              return;
            }
            answers[q.id] = arr.map((i) => q.options[i].id);
          } else {
            if (typeof v !== "number" || v < 0 || v >= q.options.length) {
              if (q.required) missing.push(q.prompt);
              return;
            }
            answers[q.id] = [q.options[v].id];
          }
        } else {
          const s = v === undefined || v === null ? "" : String(v);
          if (!s.trim()) {
            if (q.required) missing.push(q.prompt);
            return;
          }
          answers[q.id] = s;
        }
      });
      return { answers, missing };
    };
  } else if (shape.kind === "options") {
    const opts = shape.options;
    const row = h("div", { class: "question-options" });
    const btns = [];
    for (let i = 0; i < opts.length; i += 1) {
      const opt = opts[i];
      const isSel = () => values._option === i;
      const btn = h(
        "button",
        {
          type: "button",
          class: `question-option${isSel() ? " selected" : ""}`,
          "aria-pressed": isSel() ? "true" : "false",
          dataset: { value: opt.id },
          title: `value=${shortValue(opt.value, 80)}`,
          disabled: locked,
        },
        opt.label,
      );
      btn.addEventListener("click", () => {
        if (locked) return;
        values._option = i;
        clearValidation();
        for (let j = 0; j < btns.length; j += 1) {
          const sel = values._option === j;
          btns[j].classList.toggle("selected", sel);
          btns[j].setAttribute("aria-pressed", sel ? "true" : "false");
        }
      });
      btns.push(btn);
      row.appendChild(btn);
    }
    card.appendChild(row);
    shapeCollect = () => {
      const v = values._option;
      if (typeof v !== "number" || v < 0 || v >= opts.length) {
        return shape.required ? { answers: {}, missing: ["选项"] } : { answers: {}, missing: [] };
      }
      return { answers: { answer: opts[v].value }, missing: [] };
    };
  } else {
    // No schema: single free-text input -> { answer: text }.
    const inp = h("input", {
      type: "text",
      class: "question-text-input",
      dataset: { field: "answer" },
      placeholder: question.prompt ? `回答：${question.prompt}` : "输入回答",
      disabled: locked,
    });
    inp.value = values.text === undefined ? "" : String(values.text);
    inp.addEventListener("input", () => {
      values.text = inp.value;
      clearValidation();
    });
    card.appendChild(inp);
    shapeCollect = () => {
      const s = values.text === undefined || values.text === null ? "" : String(values.text);
      if (!s.trim()) return { answers: {}, missing: ["回答"] };
      return { answers: { answer: s }, missing: [] };
    };
  }

  const submitBtn = h(
    "button",
    { type: "button", class: "question-submit primary", disabled: locked },
    busy ? "提交中…" : isAwaiting ? "等待确认…" : "提交回答",
  );
  submitBtn.addEventListener("click", () => {
    if (locked) return;
    const { answers, missing } = shapeCollect();
    if (missing.length) {
      setValidation(`请填写必填项：${missing.join("、")}`);
      return;
    }
    clearValidation();
    if (onSubmit) onSubmit(question.requestId, answers);
  });

  const declineBtn = h(
    "button",
    {
      type: "button",
      class: "question-decline",
      disabled: locked,
      title: '发送 {answers: null}：hub -> runner 回 {"action":"decline"} 并 emit question.cancelled{reason:"declined"}',
    },
    "拒绝 / 跳过",
  );
  declineBtn.addEventListener("click", () => {
    if (locked) return;
    clearValidation();
    if (onDecline) onDecline(question.requestId);
  });

  if (busy) noteEl.textContent = "提交中…（POST /api/v1/sessions/{id}/questions/{requestId}）";
  else if (isAwaiting) noteEl.textContent = "已收到 202，等待 question.resolved / question.cancelled 事件…";
  if (serverError) {
    validationEl.hidden = false;
    validationEl.textContent = serverError;
  }

  card.appendChild(h("div", { class: "question-actions" }, submitBtn, declineBtn, noteEl, validationEl));
  return card;
}

/**
 * Render pending question cards + recent outcome status lines into
 * `#questions-panel` (sticky above the composer, like the permissions panel).
 *
 * `awaiting` / `errors` are maps keyed `${sessionId}:${requestId}`; `outcomes`
 * is the list for the current session. Both `onSubmit(requestId, answers)` and
 * `onDecline(requestId)` delegate the REST POST to main.js.
 */
export function renderQuestions(
  el,
  { sessionId, questions, busyRequestId = null, awaiting = {}, errors = {}, outcomes = [], onSubmit, onDecline },
) {
  clear(el);
  const list = Array.isArray(questions) ? questions : [];
  const sid = sessionId || "";

  // Prune drafts for questions of this session that are no longer pending.
  const activeIds = new Set(list.filter((q) => q && q.requestId).map((q) => q.requestId));
  if (sid) {
    for (const k of [...questionDrafts.keys()]) {
      if (!k.startsWith(`${sid}:`)) continue;
      const rid = k.slice(sid.length + 1);
      if (!activeIds.has(rid)) questionDrafts.delete(k);
    }
  }

  if (sid && list.length) {
    const wrap = h("div", { class: "questions-wrap" });
    wrap.appendChild(h("div", { class: "questions-title" }, `需要回答 · pending questions (${list.length})`));
    for (const q of list) {
      if (!q || !q.requestId) continue;
      wrap.appendChild(buildQuestionCard({ sid, question: q, busyRequestId, awaiting, errors, onSubmit, onDecline }));
    }
    el.appendChild(wrap);
  }

  const outcomeList = Array.isArray(outcomes) ? outcomes : [];
  if (outcomeList.length) {
    const box = h(
      "div",
      { class: "question-outcomes" },
      h("div", { class: "question-outcomes-title small muted" }, `提问结果 (${outcomeList.length})`),
    );
    for (const o of outcomeList.slice(-8)) {
      const res = o.resolution || "closed";
      const tone = res === "resolved" ? "ok" : res === "cancelled" ? "warn" : "muted";
      const bits = [];
      if (o.prompt) bits.push(o.prompt);
      if (o.answers !== null && o.answers !== undefined) bits.push(`answers: ${shortValue(o.answers, 200)}`);
      if (o.reason) bits.push(`reason: ${o.reason}`);
      box.appendChild(
        h(
          "div",
          { class: "question-outcome", dataset: { requestId: o.requestId, resolution: res } },
          badge(res, tone),
          h("span", { class: "mono small muted" }, o.requestId),
          bits.length ? h("span", { class: "small" }, bits.join(" · ")) : null,
        ),
      );
    }
    el.appendChild(box);
  }
}

// ---------------------------------------------------------------------------
// queue panel (M4): queued prompts while a turn is active
// ---------------------------------------------------------------------------
//
// Data source: `GET /api/v1/sessions/{id}/queue` -> `{items: QueuedPromptDto[]}`
// where each item is `{clientMessageId, commandId?, prompt?, enqueuedAt}`
// (FIFO order from the durable MySQL queue). Actions:
//   * 取消排队 -> POST .../queue/{clientMessageId}/cancel
//   * 插队(steer) -> POST .../queue/{clientMessageId}/steer
// 409 not_queued / 404 queued_prompt_not_found / 401 are shown inline and the
// panel refreshes from the server.

/** Plain truncation to `max` chars (appends an ellipsis; unlike `truncate`
 *  it does not append the total length). */
export function truncatePlain(text, max = 80) {
  const s = String(text ?? "");
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function renderQueuePanel(
  el,
  { sessionId, items = [], busyId = null, rowErrors = {}, error = null, actionError = null, loading = false, onRefresh, onCancel, onSteer },
) {
  clear(el);
  if (!sessionId) return;
  const list = Array.isArray(items) ? items : [];
  const wrap = h("div", { class: `queue-wrap${list.length ? "" : " queue-empty"}`, id: "queue-wrap" });
  wrap.appendChild(
    h(
      "div",
      { class: "queue-head" },
      h("span", { class: "queue-title" }, `排队中的 prompt (${list.length})`),
      loading ? h("span", { class: "muted small" }, "刷新中…") : null,
      h("span", { class: "queue-spacer" }),
      h(
        "button",
        {
          type: "button",
          class: "mini",
          id: "queue-refresh-btn",
          title: "GET /api/v1/sessions/{id}/queue",
          onclick: () => onRefresh && onRefresh(),
        },
        "刷新队列",
      ),
    ),
  );
  const topError = actionError || error;
  if (topError) wrap.appendChild(h("div", { class: "queue-error bad-text small", id: "queue-error" }, topError));
  if (!list.length) {
    wrap.appendChild(
      h(
        "div",
        { class: "queue-empty-hint muted small" },
        "当前没有排队中的 prompt（有活跃 turn 时，新 prompt 会排在这里）",
      ),
    );
  } else {
    const ul = h("ul", { class: "queue-list" });
    for (const it of list) {
      if (!it || !it.clientMessageId) continue;
      const cmid = String(it.clientMessageId);
      const busy = busyId === cmid;
      const rowErr = rowErrors && rowErrors[cmid] ? String(rowErrors[cmid]) : "";
      const item = h("li", { class: "queue-item", dataset: { clientMessageId: cmid } });
      item.appendChild(
        h("div", { class: "queue-prompt", title: it.prompt ?? "" }, truncatePlain(it.prompt ?? "", 80)),
      );
      const metaBits = [`clientMessageId ${cmid}`];
      if (it.commandId) metaBits.push(`commandId ${it.commandId}`);
      if (it.enqueuedAt) metaBits.push(fmtTime(it.enqueuedAt));
      item.appendChild(h("div", { class: "queue-meta mono small muted" }, metaBits.join(" · ")));
      item.appendChild(
        h(
          "div",
          { class: "queue-actions" },
          h(
            "button",
            {
              type: "button",
              class: "mini queue-cancel-btn",
              disabled: busy,
              dataset: { clientMessageId: cmid },
              title: `POST /api/v1/sessions/{id}/queue/${cmid}/cancel`,
              onclick: () => onCancel && !busy && onCancel(cmid),
            },
            busy ? "处理中…" : "取消排队",
          ),
          h(
            "button",
            {
              type: "button",
              class: "mini queue-steer-btn",
              disabled: busy,
              dataset: { clientMessageId: cmid },
              title: `POST /api/v1/sessions/{id}/queue/${cmid}/steer（立即派发，必要时取消当前 turn）`,
              onclick: () => onSteer && !busy && onSteer(cmid),
            },
            "插队(steer)",
          ),
        ),
      );
      if (rowErr) item.appendChild(h("div", { class: "queue-row-error bad-text small" }, rowErr));
      ul.appendChild(item);
    }
    wrap.appendChild(ul);
  }
  el.appendChild(wrap);
}

// ---------------------------------------------------------------------------
// composer
// ---------------------------------------------------------------------------

export function renderComposer(el, { sendDisabled, cancelDisabled, sending, error, selected }) {
  const errEl = el.querySelector("#composer-error");
  const sendBtn = el.querySelector("#send-btn");
  const cancelBtn = el.querySelector("#cancel-btn");
  const input = el.querySelector("#prompt-input");
  if (errEl) {
    if (error) {
      errEl.hidden = false;
      errEl.textContent = error;
    } else {
      errEl.hidden = true;
      errEl.textContent = "";
    }
  }
  if (sendBtn) {
    sendBtn.disabled = Boolean(sendDisabled);
    sendBtn.textContent = sending ? "发送中…" : "发送";
  }
  if (cancelBtn) cancelBtn.disabled = Boolean(cancelDisabled);
  if (input) {
    input.disabled = !selected;
    input.placeholder = selected ? "输入 prompt，Enter 发送，Shift+Enter 换行" : "先在左侧选择或新建会话";
  }
}
// ---------------------------------------------------------------------------
// search (M3): results panel + <mark> highlighting
// ---------------------------------------------------------------------------

/**
 * Split `text` into text nodes and `<mark>` elements for every case-insensitive
 * occurrence of any whitespace-separated term in `query`.
 *
 * XSS-safe by construction: only `document.createTextNode` and `h("mark", {},
 * text)` are used — never innerHTML — so markup inside a snippet from the
 * server (e.g. `<img onerror=...>`) is rendered as literal text.
 */
export function renderHighlightedText(text, query) {
  const frag = document.createDocumentFragment();
  const source = String(text ?? "");
  const terms = String(query ?? "")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (!source || !terms.length) {
    frag.appendChild(document.createTextNode(source));
    return frag;
  }
  const escaped = terms
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .sort((a, b) => b.length - a.length);
  let re;
  try {
    re = new RegExp(escaped.join("|"), "gi");
  } catch {
    frag.appendChild(document.createTextNode(source));
    return frag;
  }
  let last = 0;
  let m;
  while ((m = re.exec(source)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    if (m.index > last) frag.appendChild(document.createTextNode(source.slice(last, m.index)));
    frag.appendChild(h("mark", {}, m[0]));
    last = m.index + m[0].length;
  }
  if (last < source.length) frag.appendChild(document.createTextNode(source.slice(last)));
  return frag;
}

/**
 * Render the search panel body.
 *
 * `search` shape (owned by main.js):
 *   { query, loading, error, results: {sessions, messages, scoped} | null }
 *
 * `resultsEl`/`statusEl` are cleared and rebuilt with DOM nodes only
 * (snippets come from the hub and are untrusted text).
 */
export function renderSearchResults(statusEl, resultsEl, { search, selectedSessionId, onOpenSession }) {
  if (statusEl) clear(statusEl);
  if (resultsEl) clear(resultsEl);
  if (!statusEl || !resultsEl) return;
  const s = search || {};
  const q = s.query || "";

  if (s.loading) {
    statusEl.className = "small muted";
    statusEl.appendChild(document.createTextNode(`搜索「${q}」中…`));
    return;
  }
  if (s.error) {
    statusEl.className = "small bad-text";
    statusEl.appendChild(document.createTextNode(s.error));
    return;
  }
  const res = s.results;
  if (!res) {
    statusEl.className = "small muted";
    return;
  }
  const sessions = Array.isArray(res.sessions) ? res.sessions : [];
  const messages = Array.isArray(res.messages) ? res.messages : [];
  statusEl.className = "small muted";
  statusEl.appendChild(
    document.createTextNode(
      `搜索「${q}」· 会话 ${sessions.length} · 消息 ${messages.length}${res.scoped ? " · 仅当前会话" : ""}`,
    ),
  );
  if (!sessions.length && !messages.length) {
    resultsEl.appendChild(
      h("div", { class: "empty-hint small search-empty" }, `没有找到匹配「${q}」的会话或消息`),
    );
    return;
  }

  if (sessions.length) {
    const sec = h(
      "div",
      { class: "search-section search-sessions-section" },
      h("div", { class: "search-section-title small muted" }, `命中会话 (${sessions.length})`),
    );
    for (const s2 of sessions) {
      const active = s2.id === selectedSessionId;
      const metaBits = [s2.tag, s2.machineId, s2.agent, s2.status].filter(Boolean);
      sec.appendChild(
        h(
          "button",
          {
            type: "button",
            class: `search-session-btn${active ? " active" : ""}`,
            title: s2.id,
            dataset: { sessionId: s2.id },
            onclick: () => onOpenSession && onOpenSession(s2.id),
          },
          h("div", { class: "search-hit-title" }, renderHighlightedText(s2.title || "(未命名会话)", q)),
          h("div", { class: "search-hit-meta small muted" }, metaBits.join(" · ") || "–"),
          h("div", { class: "mono small muted search-hit-id" }, s2.id),
        ),
      );
    }
    resultsEl.appendChild(sec);
  }

  if (messages.length) {
    const sec = h(
      "div",
      { class: "search-section search-messages-section" },
      h("div", { class: "search-section-title small muted" }, `命中消息 (${messages.length})`),
    );
    for (const m of messages) {
      const role = m.role || "?";
      const tone = role === "user" ? "info" : role === "assistant" ? "ok" : "muted";
      const active = m.sessionId === selectedSessionId;
      sec.appendChild(
        h(
          "button",
          {
            type: "button",
            class: `search-msg-btn${active ? " active" : ""}`,
            title: `${m.sessionId} #${m.seq ?? "?"}`,
            dataset: { sessionId: m.sessionId, messageId: m.messageId ?? "" },
            onclick: () => onOpenSession && onOpenSession(m.sessionId),
          },
          h(
            "div",
            { class: "search-hit-head" },
            badge(role, tone),
            m.sessionTitle ? h("span", { class: "search-hit-title" }, renderHighlightedText(m.sessionTitle, q)) : null,
            m.sessionTag ? h("span", { class: "small muted" }, `tag: ${m.sessionTag}`) : null,
            h("span", { class: "small muted" }, `#${m.seq ?? "?"}`),
            h("span", { class: "small muted" }, fmtDateTime(m.createdAt)),
          ),
          h("div", { class: "search-snippet" }, renderHighlightedText(m.snippet ?? "", q)),
          h("div", { class: "mono small muted search-hit-id" }, `${m.sessionId}${m.messageId ? ` · ${m.messageId}` : ""}`),
        ),
      );
    }
    resultsEl.appendChild(sec);
  }
}
