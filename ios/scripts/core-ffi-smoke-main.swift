import Foundation
import BerryProtocol

func require(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() {
        fputs("FAIL: \(message)\n", stderr)
        exit(1)
    }
}

// Config derivation matches the app's hub URL shape.
let config = BerryCoreConfig(hubUrl: "https://berry.ucyy.cn/", token: "test-token")
require(config.httpUrl == "https://berry.ucyy.cn", "httpUrl normalization")
require(config.wsUrl == "wss://berry.ucyy.cn/ws/v1/client", "wsUrl derivation")
require(config.terminalConfig(sessionId: "s1").wsUrl == "wss://berry.ucyy.cn/ws/v1/terminal", "terminal wsUrl")

// Versions + presenter contract version come from Rust.
require(BerryPresenters.protocolVersion > 0, "protocolVersion")
require(BerryPresenters.apiVersion > 0, "apiVersion")
require(!BerryPresenters.coreVersion.isEmpty, "coreVersion")
require(BerryPresenters.contractVersion == 1, "presenter contract version")

// In-memory client applies an event and renders the timeline presenter.
let client = try BerryCoreClient.open(config: BerryCoreConfig(
    httpUrl: "https://example.invalid",
    wsUrl: "wss://example.invalid/ws/v1/client",
    clientToken: "test-token"
))
let event = #"""
{"schemaVersion":1,"eventId":"evt_1","sessionId":"s1","epoch":1,"seq":1,"timestamp":100,
 "source":{"kind":"agent","agent":"claude"},"channel":"transcript",
 "payload":{"type":"message.delta","stream":{"streamId":"st1","kind":"text"},"offset":0,"delta":"hi"}}
"""#
let changes = try await client.applyEventJson(event)
require(!changes.isEmpty, "applyEventJson returns state changes")
let viewJson = await client.sessionViewJson(sessionId: "s1")
require(viewJson != nil, "sessionViewJson after event")
let modelJson = try BerryPresenters.timelineModelJson(sessionViewJson: viewJson!)
require(modelJson.contains("\"rows\""), "timeline presenter returns rows")
let presenter = try BerryTimelinePresenter(sessionViewJson: viewJson!)
let presenterSnapshot = try await presenter.snapshotJson()
require(!presenterSnapshot.isEmpty, "timeline presenter snapshot")

// SQLite-backed handle opens, persists and reloads without a hub.
let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("berry-ffi-smoke-\(UUID().uuidString)")
try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: tmp) }
let dbPath = tmp.appendingPathComponent("state.sqlite3").path
let persisted = try BerryCoreClient.open(config: config, dbPath: dbPath)
_ = try await persisted.applyEventJson(event)
try await persisted.savePersistedState()
await persisted.shutdown()
let reopened = try BerryCoreClient.open(config: config, dbPath: dbPath)
_ = try await reopened.loadPersistedState()
let restored = await reopened.sessionViewJson(sessionId: "s1")
require(restored != nil, "sqlite persistence restores state across client reopen")
await reopened.shutdown()

// Kernel MachineDto decode (W0-11): health, build, slot and drain lease.
let machineJson = #"""
{"machines":[{
  "id":"m_online","namespace":"default","name":"mac-mini","runnerVersion":"29.282-stack",
  "onlineState":"online",
  "health":{"collectedAt":1710000000000,"cpuCount":8,"load1m":2.4,"cpuPercent":18,
            "memoryPercent":64,"uptimeSeconds":6540,"diskTotalBytes":200000000000,
            "diskUsedBytes":150000000000,"diskAvailableBytes":50000000000},
  "runnerBuild":{"id":"b1","platform":"darwin","version":"0.2.87","sha256":"abc123"},
  "metadata":{"host":"workstation.local","platform":"darwin","happyCliVersion":"1.0.0"},
  "draining":true,"drainingUntil":1710000030000,"slot":"b","generation":2,"role":"active"
},{"id":"m_offline","namespace":"default","onlineState":"offline","health":null,"draining":false}]}
"""#
let machines = try JSONDecoder().decode(MachineV1ListResponse.self, from: Data(machineJson.utf8)).machines
require(machines.count == 2, "machine list decode")
let card = machines[0].cardViewModel()
require(card.health?.status == .healthy, "machine card health status")
require(card.health?.disk?.percent == 75, "machine card disk percent")
require(card.build?.sha256 == "abc123", "machine card build")
require(card.slot == MachineSlotStatus(slot: "b", generation: 2, role: "active"), "machine card slot")
require(card.lease == MachineLeaseStatus(draining: true, until: 1_710_000_030_000), "machine card lease")
require(machines[1].cardViewModel().health == nil, "missing health stays null")

// Push route presenter is exported through UniFFI.
let route = try BerryPresenters.pushRouteJson(url: "berrybot://session/s1")
require(!route.isEmpty, "presenter push route")

// BerryCoreHub: SQLite-backed lifecycle, typed notification decode, timeline
// presenter patches and core REST projection (2.2-W3-04).
let hubDir = tmp.appendingPathComponent("hub.sqlite3").path
let hub = try BerryCoreHub.open(config: config, dbPath: hubDir)
_ = try await hub.loadPersistedState()
let hubChanges = try await hub.applyEventJson(event)
require(!hubChanges.isEmpty, "BerryCoreHub.applyEventJson")
let secondEvent = #"""
{"schemaVersion":1,"eventId":"evt_2","sessionId":"s1","epoch":1,"seq":2,"timestamp":101,
 "source":{"kind":"agent","agent":"claude"},"channel":"transcript",
 "payload":{"type":"message.delta","stream":{"streamId":"st1","kind":"text"},"offset":2,"delta":"!"}}
"""#
let secondChanges = try await hub.applyEventJson(secondEvent)
let hubView = await hub.sessionViewJson(sessionId: "s1")
require(hubView != nil, "BerryCoreHub.sessionViewJson")
let timeline = try await hub.makeTimeline(sessionId: "s1")
require(timeline != nil, "BerryCoreHub.makeTimeline")
let patch = try await timeline!.apply(sessionViewJson: hubView!, changesJson: secondChanges)
require(patch.sessionId == "s1", "timeline patch sessionId")
require(!patch.ops.isEmpty, "timeline patch ops")
let rowsAfter = await timeline!.rowsJson()
require(rowsAfter.contains("\"rowKey\"") && rowsAfter.contains("st1"), "timeline rows after apply")
try await hub.savePersistedState()
await hub.shutdown()

// Typed notification payloads (the pairs emitted by notification_parts).
let connected = BerryCoreDecodedNotification.decode(
    kind: "connected",
    payloadJson: #"{"hubVersion":"29.282","protocolVersion":1,"apiVersion":1}"#
)
guard case .connected(let version, _, _) = connected.payload else {
    fputs("FAIL: connected notification decode\n", stderr); exit(1)
}
require(version == "29.282", "connected hubVersion")
let changesNote = BerryCoreDecodedNotification.decode(kind: "state_changes", payloadJson: secondChanges)
guard case .stateChanges = changesNote.payload else {
    fputs("FAIL: state_changes notification decode\n", stderr); exit(1)
}
let eventNotePayload = #"{"type":"event","sessionId":"s1","event":\#(event),"changes":\#(secondChanges)}"#
let eventNote = BerryCoreDecodedNotification.decode(kind: "event", payloadJson: eventNotePayload)
require(eventNote.sessionId == "s1", "event notification sessionId")

// Core SessionDto list projection -> legacy SessionSummary rows.
let sessionListJson = #"""
{"notModified":false,"etag":"v1","data":{"sessions":[{
  "id":"s1","namespace":"default","machineId":"m1","agent":"claude","model":"claude-sonnet",
  "title":"Smoke session","status":"active","pinned":true,"thinking":true,
  "epoch":1,"lastSeq":2,"transcriptSeq":2,"updatedAt":2000,"createdAt":1000,
  "lastUserMessageAt":1500,"unreadCount":1,"lastReadSeq":1,
  "metadata":{"path":"/repo","host":"mini","summary":{"text":"hello","updatedAt":1}},
  "statusSummary":{"permissionsPending":1,"questionsPending":0,"backgroundRunning":2,
                   "tasksCompleted":1,"tasksTotal":3}
}]}}
"""#
let projected = try BerryCoreProjection.sessionSummaries(fromListJSON: sessionListJson)
require(projected.count == 1, "projected session count")
require(projected[0].id == "s1", "projected session id")
require(projected[0].thinking, "projected thinking")
require(projected[0].active, "projected active")
require(projected[0].pendingRequestsCount == 1, "projected pending count")
require(projected[0].pendingRequestKinds == [.permission], "projected pending kinds")
require(projected[0].metadata?.path == "/repo", "projected metadata path")
require(projected[0].backgroundTaskCount == 2, "projected background count")
require(projected[0].todoProgress == TodoProgress(completed: 1, total: 3), "projected todo progress")

let projectedMachines = try BerryCoreProjection.machines(fromListJSON: machineJson)
require(projectedMachines.count == 2, "projected machine count")
require(projectedMachines[0].active && projectedMachines[0].metadata?.slot == "b", "projected machine slot")
require(projectedMachines[0].metadata?.role == "active", "projected machine role")
require(projectedMachines[0].draining == true, "projected machine draining")
require(projectedMachines[0].health?.cpuCount == 8, "projected machine health")
require(!projectedMachines[1].active && projectedMachines[1].health == nil, "projected offline machine")

print("ok: BerryCore UniFFI smoke passed (state, presenter, sqlite, machine card, hub, timeline, projection)")
