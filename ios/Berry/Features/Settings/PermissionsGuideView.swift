import BerryProtocol
import SwiftUI
import UIKit
import UserNotifications

/// iOS permission guidance (`W0-11` OS-authorization path): notifications,
/// Local Network (LAN hubs) and Files handoff, each with a concrete next
/// action instead of a silent failure.
struct PermissionsGuideView: View {
    let hubUrl: String
    @Environment(\.openURL) private var openURL

    var body: some View {
        List {
            notificationsSection
            localNetworkSection
            filesSection
        }
        .navigationTitle("Permissions")
        .navigationBarTitleDisplayMode(.inline)
        .task { PushCoordinator.shared.refreshStatus() }
    }

    private var notificationsSection: some View {
        Section {
            LabeledContent("Push notifications", value: permissionLabel(PushCoordinator.shared.authorizationStatus))
            switch PushCoordinator.shared.authorizationStatus {
            case .denied:
                Button("Open system settings") { openSystemSettings() }
            case .notDetermined:
                Button("Allow notifications") {
                    PushCoordinator.shared.reregisterAll()
                    Task {
                        try? await Task.sleep(for: .milliseconds(400))
                        PushCoordinator.shared.refreshStatus()
                    }
                }
            default:
                LabeledContent(
                    "Registered hubs",
                    value: "\(PushCoordinator.shared.registeredHubs.count) / \(PushCoordinator.shared.pairedHubs.count)"
                )
            }
        } header: {
            Text("Notifications")
        } footer: {
            Text("Allow notifications to receive permission requests, questions and finished turns.")
        }
    }

    private var localNetworkSection: some View {
        Section("Local Network") {
            if LocalNetworkAddress.needsLocalNetworkPermission(forHubUrl: hubUrl) {
                Text("This hub is on your local network. iOS asks for Local Network access the first time you connect — allow it so pairing and live updates keep working.")
                if LocalNetworkAddress.requiresPlainHTTP(forHubUrl: hubUrl) {
                    Text("This hub uses plain HTTP. Prefer HTTPS; unencrypted connections may be restricted by iOS.")
                        .foregroundStyle(.orange)
                }
            } else {
                Text("This hub uses a public address, so Local Network access is not needed.")
                    .foregroundStyle(.secondary)
            }
            Button("Open system settings") { openSystemSettings() }
        }
    }

    private var filesSection: some View {
        Section("Files") {
            Text("Exports and delivered files use the system share sheet and Files picker, and dictation/camera prompts appear only when you use them. If saving fails, check Files access in system settings.")
                .font(.footnote)
                .foregroundStyle(.secondary)
            Button("Open system settings") { openSystemSettings() }
        }
    }

    private func openSystemSettings() {
        if let url = URL(string: UIApplication.openSettingsURLString) {
            openURL(url)
        }
    }

    private func permissionLabel(_ status: UNAuthorizationStatus) -> String {
        switch status {
        case .authorized, .provisional, .ephemeral:
            String(localized: "Enabled")
        case .denied:
            String(localized: "Denied")
        default:
            String(localized: "Not requested")
        }
    }
}
