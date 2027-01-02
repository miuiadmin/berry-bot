//! One description per tool, shared by every runtime (ToolTransport, Hub MCP
//! gateway and `berry` CLI). No runtime keeps its own copy.

pub const CHANGE_TITLE: &str = "Change the title of the current Berry Bot chat session. \
     Call once when the user's primary objective is clear; use a concise task title. \
     Do not rename for routine progress, substeps, implementation details, or slightly better wording. \
     Rename only when the objective changes substantially and the existing title would be misleading.";

pub const CHANGE_TITLE_PER_TURN: &str = "Change the title of the current Berry Bot chat session. \
     Per-turn mode is enabled: call this at the end of every user turn with a concise task title \
     (eight words or fewer, in the conversation's language) reflecting the current focus, \
     rewriting the title even when the focus has shifted only slightly.";

pub const LIST_PEERS: &str = "Find a specific peer Berry Bot session on the same hub/namespace: id, active, \
     busy/idle, flavor, machine, cwd, name. Active sessions only unless includeInactive. Uses this session's \
     hub credentials - works from runner-spawned agents without being on the hub host. This is a directory, \
     not a recipient list: message only peers tied to your current task: a session the user cited, your \
     Parent, or peers you spawned or were handed off to. Never broadcast to a list of peers - not for \
     status updates, and not to announce exclusive work (simulator, device, port, branch, release). For \
     any other peer, call inspect_peer first to see its machine, cwd, and recent work, and message it \
     only when that work actually conflicts with or depends on yours. Do not wake inactive peers for \
     FYI, status, or done notes.";

pub const INSPECT_PEER: &str = "Read another Berry Bot session (metadata + recent message text) on the \
     same hub/namespace. Fires when the user cites a peer via markdown [title](/sessions/<id>), Copy-reference \
     prose See session \"…\" (/sessions/<id>) for context, or a bare /sessions/<id>. Extract <id> and pass it \
     as sessionIdPrefix. /sessions/<id> is a hub path - do NOT Grep, Glob, or Read it as a local filesystem \
     path. Read-only: does not resume. Shows machine, cwd, and recent work - call it before messaging a peer \
     you are not already working with. Never invent peer titles; always use the /sessions/<uuid> from the \
     citation.";

pub const PING_PEER: &str = "Send a message to another Berry Bot session (peer handoff / nudge). Resolves by \
     session id prefix, then posts on the same hub/namespace. A session whose machine is offline is refused \
     unless wake=true (the message then waits for it). When the user cites a peer via \
     [title](/sessions/<id>), Copy-reference prose See session \"…\" (/sessions/<id>) for context, or a bare \
     /sessions/<id>, extract <id> and pass it as sessionIdPrefix. /sessions/<id> is a hub path - do NOT \
     search the local filesystem for it. Targets another session - not the current chat. Never invent peer \
     titles. Copy [title](/sessions/<uuid>) from the handoff or inspect_peer - UUID is identity; rename is a \
     non-event. Message only peers tied to your current task: a session the user cited, your Parent, or \
     peers you spawned or were handed off to. Never broadcast to a list of peers - not for status updates, \
     and not to announce exclusive work (simulator, device, port, branch, release). For any other peer, call \
     inspect_peer first to see its machine, cwd, and recent work, and message it only when that work \
     actually conflicts with or depends on yours. Do not wake inactive peers for FYI, status, or done notes.";

pub const SPAWN_PEER: &str = "Spawn a new Berry Bot session and deliver a required first user message (the \
     remit). Optional machine selects the target runner (id or hostname from its list); omit to use this \
     host. directory must exist on the target machine (local existence is not required for cross-host \
     spawns). Creates the session, optionally names it, then delivers the remit the way ping_peer does. \
     Returns the new sessionId + name. Same hub/namespace as this session. When agent/model are omitted the \
     worker runs Claude Code on the machine's default model, in the first mode of its agent in which nothing \
     is held for approval (a worker runs unattended); pass permissionMode only to tighten. The remit carries \
     a Parent chip for this session. Never invent peer titles. Copy [title](/sessions/<uuid>) from the \
     handoff or inspect_peer - UUID is identity; rename is a non-event.";

pub const ANSWER_PEER: &str = "Answer a request one of your workers is waiting on: approve or deny a \
     permission prompt, or answer (or cancel) its question. The request is told to you as a message and \
     listed under \"Needs you\". Decide only what is yours: never approve deleting, overwriting, \
     force-pushing, merging or spending on your owner's behalf — put that to them (bot_item ask) instead.";

pub const SESSION_JOB: &str = "List this Berry Bot session's own background jobs / scheduled tasks \
     (kind, text, status, schedule, runs). Use it to check what recurring or background work this session has.";

pub const SESSION_TASK: &str = "Manage scheduled tasks for this session. list / create / pause / resume / delete \
     / run_now. A repeating task takes text (a prompt) or prompts (a queue) with every (90m, 2h, 1d, max 30d); \
     a one-shot takes text with at (ISO 8601 or \"in 30m\", up to a year ahead). Use this instead of sleeping or \
     polling.";

pub const BOT_ITEM: &str = "Your ledger: one item per deliverable and per decision you are responsible for. \
     Bot home chat only. add: when you take work on (title = the deliverable; detail = context and what counts \
     as done); attach the worker session once opened (set workerSessionId). done / set: write the result back \
     into the item (detail) and mark it done when it lands; status working or waiting as work moves. ask: put \
     a decision to your owner — preferences, spending, irreversible actions, what you cannot settle — with the \
     background in detail, the options and your recommendation (at most five open at a time). The owner is \
     notified; their comment comes back as a new message. End your turn after asking. list (open items by \
     default; all=true adds finished), show (detail + event log), comment (a note on the record). Not for \
     todos you finish within this turn.";

pub const BOT_TASK: &str = "Schedules for this session, run by the hub (it prompts this session when a prompt \
     is due). Bot home chat only. add with every: a repeating prompt (text) or a queue of prompts, each sent \
     intervalMs after the previous one was taken; add with at: a one-shot that runs once at that time (ISO \
     8601 or \"in 30m\", up to a year ahead) — a normal task with an id, so list / pause / delete work on it. \
     The result names the next run — read it to confirm the schedule. Use this instead of sleeping or polling. \
     On a scheduled run that found nothing new, reply with nothing new; never present a plan as finished work. \
     list / pause / resume / delete by task id.";

pub const NOTIFY: &str = "Send your owner a notification through the hub's configured channels (webhook / \
     Telegram / ServerChan). Use it sparingly for something they should know now — a finished long task, a \
     blocker needing their decision — not for routine progress. Pass a short title and the message.";

pub const LIST_MACHINES: &str = "List owner machines available for peer spawning.";

pub const SESSION_SEARCH: &str =
    "Full-text search across owner sessions (privacy-gated for ordinary sessions).";

pub const GOAL: &str =
    "Inspect or control this session's long-running goal (show / set / pause / resume / clear).";

pub const MACHINE_LOCAL_READ: &str =
    "Read-only inspection of a session's directory listing, files, or git diff.";

pub const SKILL_LOOKUP: &str = "Load a Berry Bot skill by exact name. When a user message starts with $name, \
     call this tool with that name before acting.";

pub const SKILL_LIST: &str =
    "List available Berry Bot skills for the active agent flavor and working directory.";

pub const DISPLAY_IMAGE: &str = "Display a local image file to the human user in Berry Bot. The file is shown \
     to the user, not returned to the model for inspection. Use an absolute path (or a path relative to the \
     session working directory).";

pub const SEND_FILE: &str = "Upload any local file or media (MP4/WebM/MOV video, PNG/JPG/GIF/WebP image, \
     MP3/WAV audio, PDF, Excel, CSV, ZIP, APK/IPA, logs, etc.) and deliver it directly to this Berry Bot chat \
     (Web / Android / iOS). Images, videos, and audio render inline with native playback; other files render \
     as downloadable cards. Also available in shell via `berry-bot send <path...>` (alias `berry send`).";

pub const FILE_PUT: &str = "Upload a local file to Berry Hub as a cross-runtime / cross-machine relay blob \
     (no chat card) and return its fileId + sha256 so another agent runtime or machine can fetch it with \
     file_get or attach it via ping_peer.";

pub const FILE_GET: &str = "Download a relayed or shared file from Berry Hub by fileId to local disk with \
     SHA-256 verification. Useful for receiving files from another agent runtime or machine.";

pub const FILE_LS: &str =
    "List available relayed and delivered files in this owner's namespace on Berry Hub.";

pub const ASK_USER_QUESTION: &str = "Ask the human user a structured question via the Runner QuestionBroker \
     (`berry ask`).";

pub const SEARCH_FILES: &str =
    "Search workspace file paths locally on the Runner with zero Hub round-trip (`berry find`).";

pub const SEARCH_CONTENT: &str = "Bounded local workspace content search on the Runner (`berry grep`, \
     <=200 files, <=1 MiB/file, <=50 hits).";

pub const LOCAL_PING: &str = "Health-check the local Unix ToolTransport socket.";
