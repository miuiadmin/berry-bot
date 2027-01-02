import Foundation

/// Shared `2.2-W0-11` machine-card view model: build + host health + A/B slot +
/// drain lease, defined once for Web/Android/iOS so the P12 slot work does not
/// need a second card rewrite.

public enum MachineHealthTone: String, Equatable, Sendable {
    case ok
    case warn
    case critical
    case unknown
}

public struct MachineHealthMetricPresentation: Equatable, Sendable, Identifiable {
    public enum ID: String, Equatable, Sendable {
        case cpu
        case ram
    }

    public let id: ID
    public let shortLabel: String
    public let percent: Double
    public let tone: MachineHealthTone

    public init(id: ID, shortLabel: String, percent: Double, tone: MachineHealthTone) {
        self.id = id
        self.shortLabel = shortLabel
        self.percent = percent
        self.tone = tone
    }
}

public struct MachineDiskPresentation: Equatable, Sendable {
    public let usedBytes: Int
    public let totalBytes: Int
    public let availableBytes: Int
    /// `df` Use%: used / (used + available).
    public let percent: Int
    public let tone: MachineHealthTone

    public init(usedBytes: Int, totalBytes: Int, availableBytes: Int, percent: Int, tone: MachineHealthTone) {
        self.usedBytes = usedBytes
        self.totalBytes = totalBytes
        self.availableBytes = availableBytes
        self.percent = percent
        self.tone = tone
    }
}

public enum MachineHealthStatus: String, Equatable, Sendable {
    case healthy
    case elevated
    case high
    case unknown
}

public struct MachineHealthPresentation: Equatable, Sendable {
    public let metrics: [MachineHealthMetricPresentation]
    public let disk: MachineDiskPresentation?
    public let overallTone: MachineHealthTone
    public let loadDetail: String?
    public let uptimeDetail: String?
    public let cpuCount: Int?
    public let status: MachineHealthStatus

    public init(
        metrics: [MachineHealthMetricPresentation],
        disk: MachineDiskPresentation? = nil,
        overallTone: MachineHealthTone,
        loadDetail: String? = nil,
        uptimeDetail: String? = nil,
        cpuCount: Int? = nil,
        status: MachineHealthStatus
    ) {
        self.metrics = metrics
        self.disk = disk
        self.overallTone = overallTone
        self.loadDetail = loadDetail
        self.uptimeDetail = uptimeDetail
        self.cpuCount = cpuCount
        self.status = status
    }

    public func metric(_ id: MachineHealthMetricPresentation.ID) -> MachineHealthMetricPresentation? {
        metrics.first { $0.id == id }
    }
}

/// A/B runtime slot state (`P12`): absent fields for hubs/runners without it.
public struct MachineSlotStatus: Equatable, Sendable {
    public let slot: String?
    public let generation: Int?
    public let role: String?

    public init(slot: String? = nil, generation: Int? = nil, role: String? = nil) {
        self.slot = slot
        self.generation = generation
        self.role = role
    }

    public var isEmpty: Bool { slot == nil && generation == nil && role == nil }
}

/// Drain lease state: a `drain` upgrade holds the machine's new prompts until
/// `until` (hub-clock ms).
public struct MachineLeaseStatus: Equatable, Sendable {
    public let draining: Bool
    public let until: Int?

    public init(draining: Bool = false, until: Int? = nil) {
        self.draining = draining
        self.until = until
    }
}

/// The connected runner's resolved build (`MachineDto.runnerBuild`).
public struct MachineBuildInfo: Equatable, Sendable {
    public let id: String
    public let platform: String?
    public let version: String?
    public let sha256: String?

    public init(id: String, platform: String? = nil, version: String? = nil, sha256: String? = nil) {
        self.id = id
        self.platform = platform
        self.version = version
        self.sha256 = sha256
    }
}

public struct MachineCardViewModel: Equatable, Sendable {
    public let id: String
    public let title: String
    public let platform: String?
    public let online: Bool
    public let cliVersion: String?
    /// Short build label from machine metadata.
    public let runnerBuild: String?
    /// Resolved runner build record when the hub supplies one.
    public let build: MachineBuildInfo?
    public let health: MachineHealthPresentation?
    public let healthRaw: MachineHealth?
    public let slot: MachineSlotStatus
    public let lease: MachineLeaseStatus

    public init(
        id: String,
        title: String,
        platform: String? = nil,
        online: Bool,
        cliVersion: String? = nil,
        runnerBuild: String? = nil,
        build: MachineBuildInfo? = nil,
        health: MachineHealthPresentation? = nil,
        healthRaw: MachineHealth? = nil,
        slot: MachineSlotStatus = .init(),
        lease: MachineLeaseStatus = .init()
    ) {
        self.id = id
        self.title = title
        self.platform = platform
        self.online = online
        self.cliVersion = cliVersion
        self.runnerBuild = runnerBuild
        self.build = build
        self.health = health
        self.healthRaw = healthRaw
        self.slot = slot
        self.lease = lease
    }
}

public extension MachineCardViewModel {
    /// Build the shared card view model from the legacy `Machine` row.
    init(machine: Machine) {
        let metadata = machine.metadata
        let title = metadata?.displayName.flatMap { $0.isEmpty ? nil : $0 }
            ?? metadata?.host
            ?? String(machine.id.prefix(8))
        let platform = metadata?.platform
        let slot = MachineSlotStatus(
            slot: metadata?.slot,
            generation: metadata?.generation,
            role: metadata?.role
        )
        self.init(
            id: machine.id,
            title: title,
            platform: platform,
            online: machine.active,
            cliVersion: metadata?.happyCliVersion,
            runnerBuild: metadata?.runnerBuild,
            build: nil,
            health: presentMachineHealth(machine.health, platform: platform),
            healthRaw: machine.health,
            slot: slot,
            lease: MachineLeaseStatus(
                draining: machine.draining ?? false,
                until: machine.drainingUntil
            )
        )
    }
}

// MARK: - Pure presentation rules (web `machineHealth.ts` parity)

public let machineHealthStaleAfterMs: Int = 120_000

public func presentMachineHealth(
    _ health: MachineHealth?,
    platform: String?
) -> MachineHealthPresentation? {
    guard let health else { return nil }
    var metrics: [MachineHealthMetricPresentation] = []
    var tones: [MachineHealthTone] = []

    if let cpu = health.cpuPercent {
        let tone = machinePercentTone(cpu)
        metrics.append(.init(id: .cpu, shortLabel: "CPU", percent: cpu, tone: tone))
        tones.append(tone)
    }
    if let memory = health.memoryPercent {
        let tone = machinePercentTone(memory)
        metrics.append(.init(id: .ram, shortLabel: "RAM", percent: memory, tone: tone))
        tones.append(tone)
    }

    let loadDetail: String? = if let load1m = health.load1m, platform != "win32" {
        formatMachineLoad(load1m, cpuCount: health.cpuCount)
    } else {
        nil
    }
    let uptimeDetail = health.uptimeSeconds.flatMap(formatMachineUptimeSeconds)
    if let load1m = health.load1m, loadDetail != nil {
        tones.append(machineLoadTone(load1m, cpuCount: health.cpuCount))
    }
    let disk = presentMachineDisk(health)

    if metrics.isEmpty && loadDetail == nil && uptimeDetail == nil {
        return MachineHealthPresentation(
            metrics: [],
            disk: disk,
            overallTone: .unknown,
            status: .unknown
        )
    }
    let overallTone: MachineHealthTone
    if !metrics.isEmpty {
        overallTone = worstTone(tones)
    } else if let load1m = health.load1m {
        overallTone = machineLoadTone(load1m, cpuCount: health.cpuCount)
    } else {
        overallTone = .unknown
    }
    return MachineHealthPresentation(
        metrics: metrics,
        disk: disk,
        overallTone: overallTone,
        loadDetail: loadDetail,
        uptimeDetail: uptimeDetail,
        cpuCount: health.cpuCount,
        status: machineStatus(from: overallTone)
    )
}

public func machinePercentTone(_ value: Double) -> MachineHealthTone {
    if value >= 90 { return .critical }
    if value >= 75 { return .warn }
    return .ok
}

public func machineLoadTone(_ load1m: Double, cpuCount: Int?) -> MachineHealthTone {
    let cores = (cpuCount ?? 0) > 0 ? Double(cpuCount ?? 1) : 1
    let ratio = load1m / cores
    if ratio >= 1.5 { return .critical }
    if ratio >= 1 { return .warn }
    return .ok
}

public func worstMachineHealthTone(_ tones: [MachineHealthTone]) -> MachineHealthTone {
    if tones.contains(.critical) { return .critical }
    if tones.contains(.warn) { return .warn }
    if tones.contains(.unknown) { return .unknown }
    return .ok
}

private func worstTone(_ tones: [MachineHealthTone]) -> MachineHealthTone {
    worstMachineHealthTone(tones)
}

private func machineStatus(from tone: MachineHealthTone) -> MachineHealthStatus {
    switch tone {
    case .critical: .high
    case .warn: .elevated
    case .ok: .healthy
    case .unknown: .unknown
    }
}

private func presentMachineDisk(_ health: MachineHealth) -> MachineDiskPresentation? {
    guard let total = health.diskTotalBytes,
          let used = health.diskUsedBytes,
          total > 0 else { return nil }
    let available = health.diskAvailableBytes ?? max(0, total - used)
    let denominator = used + available
    let percent = denominator > 0 ? min(100, Int((Double(used) / Double(denominator) * 100).rounded(.up))) : 0
    let tone: MachineHealthTone = percent >= 95 ? .critical : percent >= 85 ? .warn : .ok
    return MachineDiskPresentation(
        usedBytes: used,
        totalBytes: total,
        availableBytes: available,
        percent: percent,
        tone: tone
    )
}

/// Human size with binary units like `df -h` (162 GB, 9.5 GB, 512 MB).
public func formatStorageBytes(_ bytes: Int) -> String {
    guard bytes >= 0 else { return "—" }
    let units = ["B", "KB", "MB", "GB", "TB", "PB"]
    var value = Double(bytes)
    var unit = 0
    while value >= 1024 && unit < units.count - 1 {
        value /= 1024
        unit += 1
    }
    let digits = (unit == 0 || value >= 10) ? 0 : 1
    return String(format: "%.\(digits)f %@", locale: Locale(identifier: "en_US_POSIX"), value, units[unit])
}

/// Compact uptime for machine cards, e.g. `1h 54m`, `2d 4h`, `5m`.
public func formatMachineUptimeSeconds(_ totalSeconds: Double) -> String? {
    guard totalSeconds.isFinite, totalSeconds >= 0 else { return nil }
    let seconds = Int(totalSeconds)
    let days = seconds / 86_400
    let hours = (seconds % 86_400) / 3_600
    let minutes = (seconds % 3_600) / 60
    if days > 0 { return "\(days)d \(hours)h" }
    if hours > 0 { return "\(hours)h \(minutes)m" }
    if minutes > 0 { return "\(minutes)m" }
    return "\(seconds)s"
}

/// `load1m/cpuCount` (or bare load with one decimal when core count is unknown).
public func formatMachineLoad(_ load1m: Double, cpuCount: Int?) -> String {
    let load = String(format: "%.1f", locale: Locale(identifier: "en_US_POSIX"), load1m)
    if let cpuCount, cpuCount > 0 {
        return "\(load)/\(cpuCount)"
    }
    return load
}

public func formatMachineHealthPercent(_ value: Double) -> String {
    if value == value.rounded() {
        return "\(Int(value))%"
    }
    return String(format: "%.1f%%", locale: Locale(identifier: "en_US_POSIX"), value)
}

/// One-line summary for a machine row, e.g.
/// `CPU 7% · RAM 37% · Disk 162 GB / 197 GB`.
public func formatMachineHealthInline(
    _ presentation: MachineHealthPresentation,
    diskLabel: String
) -> String {
    var parts = presentation.metrics.map {
        "\($0.shortLabel) \(formatMachineHealthPercent($0.percent))"
    }
    if let disk = presentation.disk {
        parts.append("\(diskLabel) \(formatStorageBytes(disk.usedBytes)) / \(formatStorageBytes(disk.totalBytes))")
    }
    return parts.joined(separator: " · ")
}

/// Staleness threshold: a health snapshot older than two minutes on an online
/// machine is shown as stale (never silently treated as current).
public func isMachineHealthStale(
    collectedAt: Int,
    nowMs: Int,
    online: Bool
) -> Bool {
    guard online, collectedAt > 0 else { return false }
    return nowMs - collectedAt > machineHealthStaleAfterMs
}
