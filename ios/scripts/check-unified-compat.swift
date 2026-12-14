// Standalone BerryProtocol smoke check for machines with Swift CLI but no Swift Testing.
import Foundation
import BerryProtocol

let decoder = JSONDecoder()
for additions in [#""scopedCapabilities":1"#, #""timelineRead":1,"sessionCommands":1,"agentDirectory":1"#] {
    let payload = "{\"status\":\"ok\",\"protocolVersion\":1,\"capabilities\":{\"workGraph\":true,\(additions)}}"
    let health = try decoder.decode(HubHealthResponse.self, from: Data(payload.utf8))
    precondition(health.protocolVersion == 1 && health.capabilities?.workGraph == true)
}
let beat = #"{"type":"heartbeat","namespace":"default","data":{"timestamp":1700000000000,"timeline":{"contract":1,"sessionId":"s","stamp":"abcdef0123456789abcdef0123456789"}}}"#
let event = try decoder.decode(SyncEvent.self, from: Data(beat.utf8))
precondition(event == .heartbeat(namespace: "default", timestamp: 1700000000000))
print("BerryProtocol: partial/full discovery and enriched heartbeat OK")
