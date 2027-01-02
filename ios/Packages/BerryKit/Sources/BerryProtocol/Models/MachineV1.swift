import Foundation

/// Kernel `berry-client-kernel::MachineDto` JSON shape returned by
/// `GET /api/v1/machines` / `BerryClientFfi.listMachinesJson()` (`2.2-W0-11`).
/// Mirrors `rust/crates/berry-client-kernel/src/machine.rs` field-for-field so
/// the shell does not re-derive machine health, slot/lease or build state.
public struct MachineV1Build: Codable, Equatable, Sendable {
    public var id: String
    public var platform: String?
    public var version: String?
    public var sha256: String?

    public init(id: String, platform: String? = nil, version: String? = nil, sha256: String? = nil) {
        self.id = id
        self.platform = platform
        self.version = version
        self.sha256 = sha256
    }
}

public struct MachineV1Metadata: Codable, Equatable, Sendable {
    public var host: String?
    public var platform: String?
    public var happyCliVersion: String?
    public var displayName: String?
    public var runnerBuild: String?
    public var slot: String?
    public var generation: Int?
    public var role: String?

    public init(
        host: String? = nil,
        platform: String? = nil,
        happyCliVersion: String? = nil,
        displayName: String? = nil,
        runnerBuild: String? = nil,
        slot: String? = nil,
        generation: Int? = nil,
        role: String? = nil
    ) {
        self.host = host
        self.platform = platform
        self.happyCliVersion = happyCliVersion
        self.displayName = displayName
        self.runnerBuild = runnerBuild
        self.slot = slot
        self.generation = generation
        self.role = role
    }
}

public struct MachineV1Dto: Codable, Equatable, Sendable {
    public var id: String
    public var namespace: String?
    public var name: String?
    public var runnerVersion: String?
    public var capabilities: JSONValue?
    public var onlineState: String?
    public var lastSeenAt: Int?
    public var createdAt: Int?
    public var updatedAt: Int?
    /// Absent/null means the runner never reported host health (never zeroes).
    public var health: MachineHealth?
    public var runnerBuild: MachineV1Build?
    public var metadata: MachineV1Metadata?
    public var draining: Bool?
    public var drainingUntil: Int?
    public var slot: String?
    public var generation: Int?
    public var role: String?

    public var isOnline: Bool { onlineState == "online" }

    public init(
        id: String,
        namespace: String? = nil,
        name: String? = nil,
        runnerVersion: String? = nil,
        capabilities: JSONValue? = nil,
        onlineState: String? = nil,
        lastSeenAt: Int? = nil,
        createdAt: Int? = nil,
        updatedAt: Int? = nil,
        health: MachineHealth? = nil,
        runnerBuild: MachineV1Build? = nil,
        metadata: MachineV1Metadata? = nil,
        draining: Bool? = nil,
        drainingUntil: Int? = nil,
        slot: String? = nil,
        generation: Int? = nil,
        role: String? = nil
    ) {
        self.id = id
        self.namespace = namespace
        self.name = name
        self.runnerVersion = runnerVersion
        self.capabilities = capabilities
        self.onlineState = onlineState
        self.lastSeenAt = lastSeenAt
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.health = health
        self.runnerBuild = runnerBuild
        self.metadata = metadata
        self.draining = draining
        self.drainingUntil = drainingUntil
        self.slot = slot
        self.generation = generation
        self.role = role
    }

    /// Project the kernel DTO into the shared card view model (same shape as
    /// Web `buildMachineCardViewModel` and legacy `Machine` rows).
    public func cardViewModel() -> MachineCardViewModel {
        let displayName: String? = metadata?.displayName
        let hostName: String? = metadata?.host
        let machineName: String? = name
        let nonEmptyDisplayName: String? = (displayName?.isEmpty == false) ? displayName : nil
        let nonEmptyMachineName: String? = (machineName?.isEmpty == false) ? machineName : nil
        var title: String = String(id.prefix(8))
        if let nonEmptyDisplayName { title = nonEmptyDisplayName }
        else if let hostName, !hostName.isEmpty { title = hostName }
        else if let nonEmptyMachineName { title = nonEmptyMachineName }
        let platform = runnerBuild?.platform ?? metadata?.platform
        let slotStatus = MachineSlotStatus(
            slot: slot ?? metadata?.slot,
            generation: generation ?? metadata?.generation,
            role: role ?? metadata?.role
        )
        let build = runnerBuild.map {
            MachineBuildInfo(id: $0.id, platform: $0.platform, version: $0.version, sha256: $0.sha256)
        }
        return MachineCardViewModel(
            id: id,
            title: title,
            platform: platform,
            online: isOnline,
            cliVersion: metadata?.happyCliVersion ?? runnerVersion,
            runnerBuild: metadata?.runnerBuild ?? runnerBuild?.version,
            build: build,
            health: presentMachineHealth(health, platform: platform),
            healthRaw: health,
            slot: slotStatus,
            lease: MachineLeaseStatus(draining: draining ?? false, until: drainingUntil)
        )
    }
}

public struct MachineV1ListResponse: Codable, Equatable, Sendable {
    public var machines: [MachineV1Dto]

    public init(machines: [MachineV1Dto]) {
        self.machines = machines
    }
}
