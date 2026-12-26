#!/usr/bin/env bash
# 生成一个最小但贴近真实的旧 Berry/Hapi SQLite 样例库（供迁移演练 / 导入器测试）。
#
# 用本机 `sqlite3`（macOS 自带）建库：最新旧 schema（sessions/messages/message_epochs
# + user_version=42）、3 个会话（default / team-b 两个 namespace）、32 条消息，覆盖：
#   - output 家族：user 文本、assistant 文本/thinking/tool_use、tool_result（成功/失败）、
#     system api_error、result is_error、agy_message、agy_tool_action
#   - codex 家族：message、reasoning、tool-call（in_progress/completed）、tool-call-result、
#     plan、compact-summary、error、thread-goal-updated/cleared、token_count、agent-run-start、modelError
#   - event 家族：message（data/event/AgentEvent 三种包装）、compact-summary
#   - 边界：未知 shape 原始兜底、非 JSON 纯文本、zstd 压缩 BLOB 内容（>256 字符）
# 不写仓库（默认落在 $TMPDIR 下临时目录）。
#
# 用法：
#   bash rust/deploy/scripts/make-legacy-fixture.sh [选项] [输出路径]
# 选项：
#   -o, --output <path>   输出 SQLite 路径（缺省 $TMPDIR/berry-legacy-fixture-<pid>/berry.db）
#   --force               覆盖已存在的输出文件
#   -h, --help
set -euo pipefail

OUT=""
FORCE=0
while [ $# -gt 0 ]; do
  case "$1" in
    -o|--output) OUT="${2:?--output 需要参数}"; shift 2 ;;
    --output=*) OUT="${1#*=}"; shift ;;
    --force) FORCE=1; shift ;;
    -h|--help) sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "未知参数：$1（--help 查看用法）" >&2; exit 2 ;;
    *) OUT="$1"; shift ;;
  esac
done

command -v sqlite3 >/dev/null 2>&1 || { echo "✗ 需要 sqlite3（macOS 自带 / apt install sqlite3）" >&2; exit 2; }

if [ -z "$OUT" ]; then
  OUT="${TMPDIR:-/tmp}/berry-legacy-fixture-$$/berry.db"
fi
if [ -e "$OUT" ]; then
  if [ "$FORCE" = "1" ]; then rm -f "$OUT"; else
    echo "✗ 输出文件已存在：$OUT（加 --force 覆盖）" >&2; exit 2
  fi
fi
mkdir -p "$(dirname "$OUT")"

# zstd 压缩的 codex 消息 BLOB（352 字节，解压为 896 字节 JSON，>256 字符故旧库会压缩）。
# 文本含 "zephyr-99" 与中文，用于验证 decode_zstd_blob 与搜索索引。
ZSTD_BLOB_HEX="28b52ffd0458ad0a00e4137b22726f6c65223a226167656e74222c22636f6e74656e74223a7b2274797065223a22636f646578222c22646174616d657373616765222c226964223a227a2d31222c3a227a65706879722d393920636f6d70726573736564206c6f6e67207265706c793a20e8bf99e698afe4b880e6aeb5e794a8e4ba8ee9aa8ce8af81e697a7e5ba93207a73746420e58e8be7bca920424c4f4220e8a7a3e58e8be8b7afe5be84e79a84e995bfe69687e69cacefbc8ce58685e5aeb9e698afe697a7e79a842042657272792f486170692054532068756220e59ca8e6b688e681afe8b685e8bf872032353620e5ad97e7aca6e697b6e4bc9ae794a8e5908ee890bde79b98e79a842020e5aeb6e6978fe3808254686520717569636b2062726f776e20666f78206a756d7073206f76657220746865206c617a7920646f672e20227d7d7d060040e1612b44628c81bdfeac0e5cc259d8d598653b5788dd"

sqlite3 "$OUT" <<SQL
PRAGMA encoding = 'UTF-8';
PRAGMA user_version = 42;

CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    tag TEXT,
    namespace TEXT NOT NULL DEFAULT 'default',
    machine_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_user_message_at INTEGER,
    content_revision INTEGER NOT NULL DEFAULT 0,
    read_revision INTEGER NOT NULL DEFAULT 0,
    read_state_version INTEGER NOT NULL DEFAULT 0,
    manual_unread INTEGER NOT NULL DEFAULT 0,
    metadata TEXT,
    metadata_version INTEGER DEFAULT 1,
    agent_state TEXT,
    agent_state_version INTEGER DEFAULT 1,
    model TEXT,
    model_reasoning_effort TEXT,
    effort TEXT,
    service_tier TEXT,
    todos TEXT,
    todos_updated_at INTEGER,
    team_state TEXT,
    team_state_updated_at INTEGER,
    pinned INTEGER NOT NULL DEFAULT 0,
    global_pinned INTEGER NOT NULL DEFAULT 0,
    active INTEGER DEFAULT 0,
    active_at INTEGER,
    seq INTEGER DEFAULT 0,
    pruned_before_seq INTEGER
);

CREATE TABLE messages (
    content_revision INTEGER NOT NULL DEFAULT 0,
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    local_id TEXT,
    invoked_at INTEGER,
    scheduled_at INTEGER,
    delivery_state TEXT NOT NULL DEFAULT 'queued',
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
CREATE INDEX idx_messages_session ON messages(session_id, seq);
CREATE UNIQUE INDEX idx_messages_local_id ON messages(session_id, local_id) WHERE local_id IS NOT NULL;

CREATE TABLE message_epochs (
    session_id TEXT PRIMARY KEY,
    epoch INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE machines (
    id TEXT PRIMARY KEY,
    namespace TEXT NOT NULL DEFAULT 'default',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    metadata TEXT
);

-- ===== sessions =====
INSERT INTO sessions (id, tag, namespace, machine_id, created_at, updated_at, last_user_message_at, metadata, model, seq, pruned_before_seq)
VALUES
 ('11111111-1111-4111-8111-111111111111', 'alpha', 'default', '22222222-2222-4222-8222-222222222222',
  1797724800000, 1797724810000, 1797724800100,
  '{"name":"Alpha 迁移演练","path":"/work/alpha","flavor":"claude","machineId":"22222222-2222-4222-8222-222222222222","claudeSessionId":"claude-native-1"}',
  'claude-sonnet-5', 14, NULL),
 ('33333333-3333-4333-8333-333333333333', 'beta', 'team-b', NULL,
  1797725800000, 1797725800500, 1797725800100,
  '{"name":"Beta 会话","path":"/work/beta","flavor":"codex"}',
  NULL, 13, NULL),
 ('55555555-5555-4555-8555-555555555555', 'gamma', 'default', NULL,
  1797726800000, 1797726800300, 1797726800100,
  '{"name":"Gamma 长内容","path":"/work/gamma","flavor":"claude"}',
  'glm-5.4', 5, NULL);

INSERT INTO message_epochs (session_id, epoch) VALUES
 ('11111111-1111-4111-8111-111111111111', 0),
 ('33333333-3333-4333-8333-333333333333', 3),
 ('55555555-5555-4555-8555-555555555555', 0);

INSERT INTO machines (id, namespace, created_at, updated_at, metadata)
VALUES ('22222222-2222-4222-8222-222222222222', 'default', 1797000000000, 1797000000000, '{"name":"legacy-host"}');

-- ===== session A (alpha / default / 14 messages：output + codex + event + unknown) =====
INSERT INTO messages (id, session_id, content, created_at, seq, local_id, invoked_at, scheduled_at, delivery_state) VALUES
('msg-a1', '11111111-1111-4111-8111-111111111111',
 '{"role":"user","content":{"type":"text","text":"hello alpha 迁移演练 quasar-77"},"meta":{"sentFrom":"web"}}',
 1797724800100, 1, 'local-a1', 1797724800200, NULL, 'invoked'),
('msg-a2', '11111111-1111-4111-8111-111111111111',
 '{"role":"agent","content":{"type":"output","data":{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"I will read the file kestrel-42"},{"type":"thinking","thinking":"let me inspect a.txt first"},{"type":"tool_use","id":"tu-read-1","name":"Read","input":{"file_path":"/work/alpha/a.txt"}}]}}},"meta":{"sentFrom":"cli"}}',
 1797724801000, 2, NULL, 1797724801000, NULL, 'invoked'),
('msg-a3', '11111111-1111-4111-8111-111111111111',
 '{"role":"agent","content":{"type":"output","data":{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu-read-1","content":[{"type":"text","text":"contents of a.txt 迁移成功"}],"is_error":false}]}}}}',
 1797724802000, 3, NULL, NULL, NULL, 'queued'),
('msg-a4', '11111111-1111-4111-8111-111111111111',
 '{"role":"agent","content":{"type":"output","data":{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu-write-1","content":"permission denied","is_error":true}]}}}}',
 1797724803000, 4, NULL, NULL, NULL, 'queued'),
('msg-a5', '11111111-1111-4111-8111-111111111111',
 '{"role":"agent","content":{"type":"output","data":{"type":"assistant","message":{"content":"I have read the file. Final answer: kiwi-88 中文回复"}}}}',
 1797724804000, 5, NULL, NULL, NULL, 'queued'),
('msg-a6', '11111111-1111-4111-8111-111111111111',
 '{"role":"agent","content":{"type":"output","data":{"type":"system","subtype":"api_error","error":"rate limited by provider"}}}',
 1797724805000, 6, NULL, NULL, NULL, 'queued'),
('msg-a7', '11111111-1111-4111-8111-111111111111',
 '{"role":"agent","content":{"type":"output","data":{"type":"result","result":"turn failed: upstream timeout","is_error":true}}}',
 1797724806000, 7, NULL, NULL, NULL, 'queued'),
('msg-a8', '11111111-1111-4111-8111-111111111111',
 '{"role":"agent","content":{"type":"codex","data":{"type":"message","message":"Codex fallback reply: nebula-55","id":"stream-x"}}}',
 1797724807000, 8, NULL, NULL, NULL, 'queued'),
('msg-a9', '11111111-1111-4111-8111-111111111111',
 '{"role":"agent","content":{"type":"codex","data":{"type":"reasoning","message":"quiet thinking about nebula","id":"r-1"}}}',
 1797724808000, 9, NULL, NULL, NULL, 'queued'),
('msg-a10', '11111111-1111-4111-8111-111111111111',
 '{"role":"agent","content":{"type":"codex","data":{"type":"tool-call","name":"Bash","callId":"cx-1","input":{"cmd":"ls"},"status":"in_progress"}}}',
 1797724809000, 10, NULL, NULL, NULL, 'queued'),
('msg-a11', '11111111-1111-4111-8111-111111111111',
 '{"role":"agent","content":{"type":"codex","data":{"type":"tool-call-result","callId":"cx-1","output":"file1\\nfile2"}}}',
 1797724810000, 11, NULL, NULL, NULL, 'queued'),
('msg-a12', '11111111-1111-4111-8111-111111111111',
 '{"role":"agent","content":{"type":"codex","data":{"type":"plan","entries":[{"content":"Step 1 读取文件","status":"pending","priority":"high"},{"content":"Step 2 写回结果","status":"completed","priority":"low"}]}}}',
 1797724811000, 12, NULL, NULL, NULL, 'queued'),
('msg-a13', '11111111-1111-4111-8111-111111111111',
 '{"role":"agent","content":{"id":"ev-1","type":"event","data":{"type":"message","message":"System notice from event"}}}',
 1797724812000, 13, NULL, NULL, NULL, 'queued'),
('msg-a14', '11111111-1111-4111-8111-111111111111',
 '{"unexpected":"shape","value":1}',
 1797724813000, 14, NULL, NULL, NULL, 'queued');

-- ===== session B (beta / team-b / 13 messages：codex 全家族 + event 包装变体) =====
INSERT INTO messages (id, session_id, content, created_at, seq, local_id, invoked_at, scheduled_at, delivery_state) VALUES
('msg-b1', '33333333-3333-4333-8333-333333333333',
 '{"role":"user","content":{"type":"text","text":"hello beta 你好"}}',
 1797725800100, 1, 'local-b1', 1797725800200, NULL, 'invoked'),
('msg-b2', '33333333-3333-4333-8333-333333333333',
 '{"role":"agent","content":{"type":"output","data":{"type":"assistant","message":{"content":"Beta answer 迁移完成"}}}}',
 1797725801000, 2, NULL, NULL, NULL, 'queued'),
('msg-b3', '33333333-3333-4333-8333-333333333333',
 '{"role":"agent","content":{"id":"evb-1","type":"event","data":{"type":"compact-summary","summary":"Beta summary 整理"}}}',
 1797725802000, 3, NULL, NULL, NULL, 'queued'),
('msg-b4', '33333333-3333-4333-8333-333333333333',
 '{"role":"agent","content":{"type":"codex","data":{"type":"compact-summary","summary":"Codex compact summary 上下文压缩"}}}',
 1797725803000, 4, NULL, NULL, NULL, 'queued'),
('msg-b5', '33333333-3333-4333-8333-333333333333',
 '{"role":"agent","content":{"type":"codex","data":{"type":"tool-call","name":"Write","callId":"w1","input":{"path":"/work/beta/out.txt"},"status":"completed"}}}',
 1797725804000, 5, NULL, NULL, NULL, 'queued'),
('msg-b6', '33333333-3333-4333-8333-333333333333',
 '{"role":"agent","content":{"type":"codex","data":{"type":"error","message":"codex provider exploded"}}}',
 1797725805000, 6, NULL, NULL, NULL, 'queued'),
('msg-b7', '33333333-3333-4333-8333-333333333333',
 '{"role":"agent","content":{"type":"codex","data":{"type":"thread-goal-updated","thread_id":"thread-b","goal":{"goalId":"goal-1","objective":"ship migration","status":"active","createdAt":1797725800000,"updatedAt":1797725806000}}}}',
 1797725806000, 7, NULL, NULL, NULL, 'queued'),
('msg-b8', '33333333-3333-4333-8333-333333333333',
 '{"role":"agent","content":{"type":"codex","data":{"type":"thread-goal-cleared","goalId":"goal-1"}}}',
 1797725807000, 8, NULL, NULL, NULL, 'queued'),
('msg-b9', '33333333-3333-4333-8333-333333333333',
 '{"role":"agent","content":{"id":"evb-2","type":"event","event":{"type":"message","message":"Alt event text 备用包装"}}}',
 1797725808000, 9, NULL, NULL, NULL, 'queued'),
('msg-b10', '33333333-3333-4333-8333-333333333333',
 '{"role":"agent","content":{"id":"evb-3","type":"message","event":{"type":"message","message":"Wrapped event text AgentEvent 包装"}}}',
 1797725809000, 10, NULL, NULL, NULL, 'queued'),
('msg-b11', '33333333-3333-4333-8333-333333333333',
 '{"role":"agent","content":{"type":"codex","data":{"type":"token_count","inputTokens":1200,"outputTokens":340}}}',
 1797725810000, 11, NULL, NULL, NULL, 'queued'),
('msg-b12', '33333333-3333-4333-8333-333333333333',
 '{"role":"agent","content":{"type":"codex","data":{"type":"agent-run-start","summary":"agent run started"}}}',
 1797725811000, 12, NULL, NULL, NULL, 'queued'),
('msg-b13', '33333333-3333-4333-8333-333333333333',
 '{"role":"agent","content":{"type":"codex","data":{"type":"modelError","rawSnippet":"model overloaded 503"}}}',
 1797725812000, 13, NULL, NULL, NULL, 'queued');

-- ===== session C (gamma / default / 5 messages：zstd BLOB、agy、纯文本) =====
INSERT INTO messages (id, session_id, content, created_at, seq, local_id, invoked_at, scheduled_at, delivery_state) VALUES
('msg-c1', '55555555-5555-4555-8555-555555555555',
 '{"role":"user","content":{"type":"text","text":"hello gamma 长内容测试"}}',
 1797726800100, 1, 'local-c1', 1797726800200, NULL, 'invoked'),
('msg-c2', '55555555-5555-4555-8555-555555555555', X'${ZSTD_BLOB_HEX}', 1797726801000, 2, NULL, NULL, NULL, 'queued'),
('msg-c3', '55555555-5555-4555-8555-555555555555',
 '{"role":"agent","content":{"type":"output","data":{"type":"agy_message","content":"agy reply 来自 agy"}}}',
 1797726802000, 3, NULL, NULL, NULL, 'queued'),
('msg-c4', '55555555-5555-4555-8555-555555555555',
 '{"role":"agent","content":{"type":"output","data":{"type":"agy_tool_action","tool":"web_search"}}}',
 1797726803000, 4, NULL, NULL, NULL, 'queued'),
('msg-c5', '55555555-5555-4555-8555-555555555555',
 'legacy plain text row not json',
 1797726804000, 5, NULL, NULL, NULL, 'queued');
SQL

read_one() { sqlite3 "$OUT" "$1"; }
SESSIONS="$(read_one 'SELECT COUNT(*) FROM sessions')"
MESSAGES="$(read_one 'SELECT COUNT(*) FROM messages')"
EPOCHS="$(read_one 'SELECT COUNT(*) FROM message_epochs')"
BLOBS="$(read_one "SELECT COUNT(*) FROM messages WHERE typeof(content)='blob'")"

# 自检：数量与最小覆盖（避免生成器静默漂移）
[ "$SESSIONS" = "3" ] && [ "$MESSAGES" = "32" ] && [ "$EPOCHS" = "3" ] && [ "$BLOBS" = "1" ] || {
  echo "✗ fixture 自检失败：sessions=$SESSIONS messages=$MESSAGES epochs=$EPOCHS blobs=$BLOBS" >&2; exit 1;
}

echo "✔ legacy fixture 已生成：$OUT"
echo "  sessions=$SESSIONS messages=$MESSAGES message_epochs=$EPOCHS blob_messages=$BLOBS"
echo "  A=11111111-1111-4111-8111-111111111111 alpha/default 14msgs · B=33333333-3333-4333-8333-333333333333 beta/team-b 13msgs · C=55555555-5555-4555-8555-555555555555 gamma/default 5msgs"
