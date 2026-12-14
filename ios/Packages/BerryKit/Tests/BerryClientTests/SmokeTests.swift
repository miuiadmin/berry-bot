import BerryClient
import Testing

@Suite("BerryClient scaffold")
struct SmokeTests {
    @Test func exposesVersionMetadata() {
        #expect(!BerryClientVersion.current.isEmpty)
        #expect(BerryClientVersion.protocolVersion == 1)
    }
}
