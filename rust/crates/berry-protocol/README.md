# berry-protocol

> 术语：Berry Core = hub，Berry Agent = runner；协议前缀 `hub.*` / `runner.*` 与 crate 名保持代码名。术语与总览见 [`../../docs/architecture.md`](../../docs/architecture.md)。

Berry 协议 v1 的唯一真相源：统一事件 `BerryEvent` + 判别 payload taxonomy、共享 record
类型（`records.rs`）、WS RPC 帧与 REST DTO。规范见 `../../docs/protocol-v1.md`。

本 crate 同时负责**导出契约的机器可读 JSON Schema**（M2 parity A-17）。

## JSON Schema 导出

公开类型派生自 `schemars::JsonSchema`（schemars 1.x），`serde` 属性（camelCase、
`tag = "type"`、`rename_all_fields = "camelCase"`、snake_case 单位枚举）直接驱动
schema，因此 schema 与真实线格式同源、不会手工漂移。

生成物：**`rust/schema/berry-protocol.schema.json`**（已提交，改类型后必须重生成）。

### 重新生成

```bash
cd rust
cargo run -p berry-protocol --bin berry-schema > schema/berry-protocol.schema.json
```

`cargo test -p berry-protocol` 里的 `tests/schema.rs::committed_schema_artifact_matches_generator`
会断言提交的产物与当前生成器逐字段一致（过期即红），并校验：

- 顶层信封：`protocolVersion`、`apiVersion`、`generatedBy`、`schemas`；
- `BerryEvent` 的 properties 为 camelCase（`schemaVersion` / `eventId` / `sessionId` /
  `payload` 等），必填字段 = 无 `#[serde(default)]` 的字段；
- `BerryEventPayload` 的 `oneOf` 覆盖全部真实事件类型常量（`message.delta`、
  `turn.ended` …），每个变体带 `type` 常量判别器；
- 每个 schema 条目**自含** `$defs`（所有 `$ref` 都解析到本条目内），可单独喂给下游代码生成器。

### 文档形状

```jsonc
{
  "protocolVersion": 1,
  "apiVersion": 1,
  "generatedBy": "berry-protocol",
  "schemas": {
    "BerryEvent": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "title": "BerryEvent",
      "type": "object",
      "properties": { "schemaVersion": { ... }, "eventId": { ... }, "payload": { "$ref": "#/$defs/BerryEventPayload" }, ... },
      "required": ["eventId", "sessionId", "payload"],
      "$defs": { "BerryEventPayload": { "oneOf": [ ... ] }, "EventSource": { ... }, ... }
    },
    "EventBatchResponse": { ... },
    "HealthResponse": { ... },
    "HubHello": { ... },
    "HubWelcome": { ... },
    "RpcRequest": { ... },
    "RpcResponse": { ... },
    "RpcNotification": { ... },
    ...
  }
}
```

- 每个 `schemas.<TypeName>` 是一份完整、独立的 JSON Schema（draft 2020-12），带自己的
  `$defs`；`$ref` 形如 `#/$defs/BerryEventPayload`，相对于本条目根。**跨语言生成时直接取
  `schemas.<TypeName>` 这一份即可，不需要顶层 `$defs`。**
- `#[serde(other)]` 的兜底变体（`SourceKind::Unknown`、`BerryEventPayload::Unknown`）
  只用于反序列化兼容，**不会**被序列化落地；它们标了 `#[schemars(skip)]`，所以 schema
  的枚举 / `oneOf` 只列真实线值，不会出现虚假的 `"Unknown"`。运行时对未知事件类型的容忍
  不变（`docs/protocol-v1.md` §1）。

### 供 TS / Kotlin / Swift 使用

产物是标准 JSON Schema（draft 2020-12），且每个条目自包含，可直接交给现成代码生成器
（工具不随仓库打包，按需安装/选用）：

```bash
# TypeScript: json-schema-to-typescript（一次取一个入口 schema）
jq '.schemas.BerryEvent' schema/berry-protocol.schema.json > /tmp/BerryEvent.schema.json
npx json-schema-to-typescript /tmp/BerryEvent.schema.json -o BerryEvent.d.ts
# 或一次导出全部入口：
for name in $(jq -r '.schemas | keys[]' schema/berry-protocol.schema.json); do
  jq --arg n "$name" '.schemas[$n]' schema/berry-protocol.schema.json > "/tmp/Berry-$name.json"
done

# Kotlin / Swift: quicktype 等接受 JSON Schema 输入的生成器
#（输入同样取 .schemas.<TypeName> 单条；具体 flag 以所用工具版本为准）
```

注意：Swift / Kotlin 的生成器对 JSON Schema draft 2020-12 的支持程度因工具而异；若工具只
认 draft-07，可在 `schema.rs` 里把 `SchemaGenerator::default()` 换成
`SchemaSettings::draft07().into_generator()`（当前提交的是 draft 2020-12）。

## 日常开发

```bash
cargo test -p berry-protocol
cargo fmt -p berry-protocol
cargo clippy -p berry-protocol --all-targets
```