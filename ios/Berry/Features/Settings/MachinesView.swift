import BerryClient
import BerryProtocol
import SwiftUI

/// Settings → Devices: `2.2-W0-11` machine health cards. Each card consumes
/// the shared `MachineCardViewModel` (host health + build + A/B slot + drain
/// lease), refreshes every 20 seconds and supports pull-to-refresh.
@MainActor @Observable
final class MachinesModel {
    private let store: MachineStore
    private(set) var isRefreshing = false
    private(set) var errorMessage: String?
    private(set) var nowMs = Int(Date().timeIntervalSince1970 * 1000)

    init(store: MachineStore) {
        self.store = store
    }

    var cards: [MachineCardViewModel] {
        store.machines.map { MachineCardViewModel(machine: $0) }
    }

    func refresh() async {
        guard !isRefreshing else { return }
        isRefreshing = true
        defer {
            isRefreshing = false
            nowMs = Int(Date().timeIntervalSince1970 * 1000)
        }
        do {
            try await store.refresh()
            errorMessage = nil
        } catch is CancellationError {
            // View went away mid-flight.
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// Initial refresh then the same 20-second cadence as Web `useMachines`.
    func run() async {
        await refresh()
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(20))
            guard !Task.isCancelled else { return }
            await refresh()
        }
    }
}

struct MachinesView: View {
    @State private var model: MachinesModel

    init(session: HubSession) {
        _model = State(initialValue: MachinesModel(store: session.machineStore))
    }

    var body: some View {
        List {
            if let error = model.errorMessage {
                Section {
                    Text(error)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                    Button("Retry") { Task { await model.refresh() } }
                }
            }
            if model.cards.isEmpty {
                Section {
                    Text("No machines online")
                        .foregroundStyle(.secondary)
                }
            } else {
                ForEach(model.cards, id: \.id) { card in
                    Section {
                        MachineHealthCardView(card: card, nowMs: model.nowMs)
                    }
                }
            }
        }
        .navigationTitle("Devices")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await model.refresh() }
        .task { await model.run() }
    }
}

struct MachineHealthCardView: View {
    let card: MachineCardViewModel
    let nowMs: Int

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            header
            if let health = card.health, hasMetrics(health) {
                metrics(health)
            } else {
                Text("No health data reported yet.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            details
        }
        .padding(.vertical, 4)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(card.title)
                    .font(.headline)
                    .lineLimit(1)
                Spacer(minLength: 8)
                Text(statusLabel)
                    .font(.caption.weight(.medium))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(toneColor(card.health?.overallTone ?? .unknown).opacity(0.15), in: Capsule())
                    .foregroundStyle(toneColor(card.health?.overallTone ?? .unknown))
            }
            HStack(spacing: 8) {
                Circle()
                    .fill(card.online ? Color.green : Color.secondary.opacity(0.5))
                    .frame(width: 6, height: 6)
                Text(card.online ? "Online" : "Offline")
                if let platform = card.platform, !platform.isEmpty {
                    Text(platform)
                }
                if let collectedAt = card.healthRaw?.collectedAt, collectedAt > 0 {
                    Text("Updated \(formatTime(collectedAt))")
                }
                if isStale {
                    Text("Stale")
                        .foregroundStyle(.orange)
                }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
        }
    }

    private func metrics(_ health: MachineHealthPresentation) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(health.metrics) { metric in
                metricRow(
                    label: metric.id == .cpu ? "CPU" : "RAM",
                    value: formatMachineHealthPercent(metric.percent),
                    percent: metric.percent,
                    tone: metric.tone,
                    detail: metric.id == .cpu ? health.loadDetail.map { "Load \($0)" } : nil
                )
            }
            if let disk = health.disk {
                metricRow(
                    label: "Disk",
                    value: "\(disk.percent)%",
                    percent: Double(disk.percent),
                    tone: disk.tone,
                    detail: "\(formatStorageBytes(disk.usedBytes)) / \(formatStorageBytes(disk.totalBytes)) · \(formatStorageBytes(disk.availableBytes)) free"
                )
            }
            if let uptime = health.uptimeDetail {
                Text("Uptime \(uptime)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func metricRow(
        label: String,
        value: String,
        percent: Double,
        tone: MachineHealthTone,
        detail: String?
    ) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack {
                Text(label)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                Spacer()
                Text(value)
                    .font(.caption.weight(.semibold))
                    .monospacedDigit()
            }
            ProgressView(value: min(max(percent, 0), 100), total: 100)
                .tint(toneColor(tone))
            if let detail, !detail.isEmpty {
                Text(detail)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
    }

    @ViewBuilder private var details: some View {
        if buildDescription != nil || slotDescription != nil || card.lease.draining {
            VStack(alignment: .leading, spacing: 3) {
                if let buildLabel = buildDescription {
                    Label(buildLabel, systemImage: "shippingbox")
                }
                if let slotLabel = slotDescription {
                    Label(slotLabel, systemImage: "square.stack.3d.up")
                }
                if card.lease.draining {
                    Label(leaseDescription, systemImage: "pause.circle")
                }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
        }
    }

    private var buildDescription: String? {
        if let build = card.build {
            let sha = build.sha256.map { " · \(String($0.prefix(12)))" } ?? ""
            let version = build.version.map { " \($0)" } ?? ""
            return "Build \(build.id)\(version)\(sha)"
        }
        if let runnerBuild = card.runnerBuild, !runnerBuild.isEmpty {
            return "Build \(runnerBuild)"
        }
        if let cliVersion = card.cliVersion, !cliVersion.isEmpty {
            return "CLI \(cliVersion)"
        }
        return nil
    }

    private var slotDescription: String? {
        guard !card.slot.isEmpty else { return nil }
        var parts: [String] = []
        if let slot = card.slot.slot { parts.append("slot \(slot)") }
        if let generation = card.slot.generation { parts.append("gen \(generation)") }
        if let role = card.slot.role { parts.append(role) }
        return parts.isEmpty ? nil : "Slot \(parts.joined(separator: " · "))"
    }

    private var leaseDescription: String {
        if let until = card.lease.until, until > 0 {
            return "Draining until \(formatTime(until))"
        }
        return "Draining"
    }

    private var statusLabel: String {
        switch card.health?.status ?? .unknown {
        case .healthy: "Healthy"
        case .elevated: "Elevated"
        case .high: "High"
        case .unknown: "Unknown"
        }
    }

    private var isStale: Bool {
        guard let health = card.healthRaw else { return false }
        return isMachineHealthStale(collectedAt: health.collectedAt, nowMs: nowMs, online: card.online)
    }

    private func hasMetrics(_ health: MachineHealthPresentation) -> Bool {
        !health.metrics.isEmpty || health.disk != nil || health.loadDetail != nil || health.uptimeDetail != nil
    }

    private func toneColor(_ tone: MachineHealthTone) -> Color {
        switch tone {
        case .ok: .green
        case .warn: .orange
        case .critical: .red
        case .unknown: .secondary
        }
    }

    private func formatTime(_ ms: Int) -> String {
        Date(timeIntervalSince1970: TimeInterval(ms) / 1000)
            .formatted(date: .abbreviated, time: .standard)
    }
}
