import Foundation
import BerryProtocol
import Testing

@Suite("iOS permission guidance")
struct PermissionGuidanceTests {
    @Test func classifiesLocalNetworkHosts() {
        #expect(LocalNetworkAddress.isLocalNetworkHost("localhost"))
        #expect(LocalNetworkAddress.isLocalNetworkHost("127.0.0.1"))
        #expect(LocalNetworkAddress.isLocalNetworkHost("10.0.0.5"))
        #expect(LocalNetworkAddress.isLocalNetworkHost("192.168.1.20"))
        #expect(LocalNetworkAddress.isLocalNetworkHost("172.16.0.1"))
        #expect(LocalNetworkAddress.isLocalNetworkHost("172.31.255.254"))
        #expect(LocalNetworkAddress.isLocalNetworkHost("169.254.1.2"))
        #expect(LocalNetworkAddress.isLocalNetworkHost("macbook.local"))
        #expect(LocalNetworkAddress.isLocalNetworkHost("192.168.1.20:8443"))
        #expect(LocalNetworkAddress.needsLocalNetworkPermission(forHubUrl: "https://192.168.1.20:8443"))
        #expect(LocalNetworkAddress.needsLocalNetworkPermission(forHubUrl: "berry.local:3006"))
        #expect(LocalNetworkAddress.needsLocalNetworkPermission(forHubUrl: "https://berry.ucyy.cn") == false)
        #expect(LocalNetworkAddress.isLocalNetworkHost("172.15.0.1") == false)
        #expect(LocalNetworkAddress.isLocalNetworkHost("172.32.0.1") == false)
        #expect(LocalNetworkAddress.isLocalNetworkHost("8.8.8.8") == false)
        #expect(LocalNetworkAddress.isLocalNetworkHost("berry.ucyy.cn") == false)
    }

    @Test func extractsHostsFromHubUrls() {
        #expect(LocalNetworkAddress.host(of: "https://berry.ucyy.cn/path") == "berry.ucyy.cn")
        #expect(LocalNetworkAddress.host(of: "https://192.168.1.20:8443") == "192.168.1.20")
        #expect(LocalNetworkAddress.host(of: "http://localhost:3006") == "localhost")
        #expect(LocalNetworkAddress.host(of: "berry.local:3006") == "berry.local")
        #expect(LocalNetworkAddress.requiresPlainHTTP(forHubUrl: "http://192.168.1.20:3006"))
        #expect(LocalNetworkAddress.requiresPlainHTTP(forHubUrl: "https://192.168.1.20:8443") == false)
    }

    @Test func catalogCoversFilesNotificationsAndLocalNetwork() {
        let items = PermissionGuidanceCatalog.items(notificationsAuthorized: false)
        #expect(items.map(\.kind) == [.notifications, .localNetwork, .files])
        #expect(items.first?.action == .requestNotifications)
        let allowed = PermissionGuidanceCatalog.items(notificationsAuthorized: true)
        #expect(allowed.first?.action == .noAction)
    }
}
