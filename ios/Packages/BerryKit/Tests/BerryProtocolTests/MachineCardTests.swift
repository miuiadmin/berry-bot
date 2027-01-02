import Foundation
import BerryProtocol
import Testing

@Suite("Machine health card (W0-11)")
struct MachineCardTests {
    private func health(
        cpu: Double? = 18,
        memory: Double? = 64,
        load: Double? = 2.4,
        cores: Int? = 8,
        diskTotal: Int? = 200 * 1_024 * 1_024 * 1_024,
        diskUsed: Int? = 150 * 1_024 * 1_024 * 1_024,
        diskAvailable: Int? = 50 * 1_024 * 1_024 * 1_024,
        uptime: Double? = 6_540
    ) -> MachineHealth {
        MachineHealth(
            collectedAt: 1_700_000_000_000,
            cpuCount: cores,
            load1m: load,
            cpuPercent: cpu,
            memoryPercent: memory,
            uptimeSeconds: uptime,
            diskTotalBytes: diskTotal,
            diskUsedBytes: diskUsed,
            diskAvailableBytes: diskAvailable
        )
    }

    @Test func presentsCpuMemoryDiskLoadAndUptime() throws {
        let presentation = try #require(presentMachineHealth(health(), platform: "linux"))
        #expect(presentation.metrics.first { $0.id == .cpu }?.percent == 18)
        #expect(presentation.metrics.first { $0.id == .ram }?.percent == 64)
        #expect(presentation.loadDetail == "2.4/8")
        #expect(presentation.disk?.percent == 75)
        #expect(presentation.disk?.tone == .ok)
        #expect(presentation.overallTone == .ok)
        #expect(presentation.status == .healthy)
        #expect(presentation.uptimeDetail == "1h 49m")
        #expect(formatStorageBytes(150 * 1_024 * 1_024 * 1_024) == "150 GB")
        #expect(formatMachineHealthInline(presentation, diskLabel: "Disk")
            == "CPU 18% · RAM 64% · Disk 150 GB / 200 GB")
    }

    @Test func missingHealthStaysNilAndNeverFabricatesZeroes() {
        #expect(presentMachineHealth(nil, platform: "linux") == nil)
        let empty = presentMachineHealth(MachineHealth(collectedAt: 0), platform: "linux")
        #expect(empty?.status == .unknown)
        #expect(empty?.metrics.isEmpty == true)
        #expect(empty?.disk == nil)
    }

    @Test func highAndCriticalTonesFollowWebThresholds() throws {
        let elevated = try #require(presentMachineHealth(health(cpu: 80, memory: 40, load: 1), platform: "linux"))
        #expect(elevated.overallTone == .warn)
        #expect(elevated.status == .elevated)

        let high = try #require(presentMachineHealth(health(cpu: 95, memory: 40, load: 1), platform: "linux"))
        #expect(high.overallTone == .critical)
        #expect(high.status == .high)

        let diskWarn = try #require(presentMachineHealth(
            health(diskTotal: 100, diskUsed: 88, diskAvailable: 12), platform: "linux"
        ))
        #expect(diskWarn.disk?.percent == 88)
        #expect(diskWarn.disk?.tone == .warn)
    }

    @Test func diskFallsBackToTotalMinusUsedWhenAvailableAbsent() throws {
        let presentation = try #require(presentMachineHealth(
            health(diskTotal: 1000, diskUsed: 750, diskAvailable: nil), platform: "linux"
        ))
        #expect(presentation.disk?.availableBytes == 250)
        #expect(presentation.disk?.percent == 75)
    }

    @Test func stalenessIsOnlyForOnlineMachinesWithKnownCollectionTime() {
        #expect(isMachineHealthStale(collectedAt: 1_000, nowMs: 121_000, online: true) == false)
        #expect(isMachineHealthStale(collectedAt: 1_000, nowMs: 121_001, online: true))
        #expect(isMachineHealthStale(collectedAt: 1_000, nowMs: 999_999, online: false) == false)
        #expect(isMachineHealthStale(collectedAt: 0, nowMs: 999_999, online: true) == false)
    }

    @Test func decodesKernelMachineDtoWithHealthSlotLeaseAndBuild() throws {
        let json = #"""
        {
          "machines": [{
            "id": "m_online",
            "namespace": "default",
            "name": "mac-mini",
            "runnerVersion": "29.282-stack",
            "onlineState": "online",
            "health": {
              "collectedAt": 1710000000000,
              "cpuCount": 8,
              "load1m": 2.4,
              "cpuPercent": 18,
              "memoryPercent": 64,
              "uptimeSeconds": 6540,
              "diskTotalBytes": 200000000000,
              "diskUsedBytes": 150000000000,
              "diskAvailableBytes": 50000000000
            },
            "runnerBuild": {"id": "b1", "platform": "darwin", "version": "0.2.87", "sha256": "abc123"},
            "metadata": {"host": "workstation.local", "platform": "darwin", "happyCliVersion": "1.0.0"},
            "draining": true,
            "drainingUntil": 1710000030000,
            "slot": "b",
            "generation": 2,
            "role": "active"
          }, {
            "id": "m_offline",
            "namespace": "default",
            "onlineState": "offline",
            "health": null,
            "draining": false
          }]
        }
        """#
        let response = try JSONDecoder().decode(MachineV1ListResponse.self, from: Data(json.utf8))
        #expect(response.machines.count == 2)
        let vm = response.machines[0].cardViewModel()
        #expect(vm.title == "workstation.local")
        #expect(vm.platform == "darwin")
        #expect(vm.online)
        #expect(vm.health?.status == .healthy)
        #expect(vm.healthRaw?.diskUsedBytes == 150_000_000_000)
        #expect(vm.build?.sha256 == "abc123")
        #expect(vm.slot.slot == "b")
        #expect(vm.slot.generation == 2)
        #expect(vm.slot.role == "active")
        #expect(vm.lease.draining)
        #expect(vm.lease.until == 1_710_000_030_000)

        let offline = response.machines[1].cardViewModel()
        #expect(offline.online == false)
        #expect(offline.health == nil)
        #expect(offline.slot.isEmpty)
        #expect(offline.lease.draining == false)
    }

    @Test func legacyMachineRowFeedsTheSameCard() throws {
        let machine = Machine(
            id: "machine-1",
            namespace: "default",
            seq: 1,
            createdAt: 1,
            updatedAt: 1,
            active: true,
            activeAt: 1,
            metadata: MachineMetadata(
                host: "workstation.local",
                platform: "linux",
                happyCliVersion: "1.0.0",
                runnerBuild: "abc123",
                slot: "a",
                generation: 3,
                role: "active"
            ),
            metadataVersion: 1,
            runnerState: nil,
            runnerStateVersion: 1,
            health: health(),
            draining: true,
            drainingUntil: 42
        )
        let vm = MachineCardViewModel(machine: machine)
        #expect(vm.title == "workstation.local")
        #expect(vm.runnerBuild == "abc123")
        #expect(vm.health?.metrics.count == 2)
        #expect(vm.slot == MachineSlotStatus(slot: "a", generation: 3, role: "active"))
        #expect(vm.lease == MachineLeaseStatus(draining: true, until: 42))
    }

    @Test func healthDecodesLegacyRunnerFieldNames() throws {
        let json = #"{"capturedAt": 42, "cpuCores": 4, "load1": 1.25, "cpuPercent": 12.5}"#
        let decoded = try JSONDecoder().decode(MachineHealth.self, from: Data(json.utf8))
        #expect(decoded.collectedAt == 42)
        #expect(decoded.cpuCount == 4)
        #expect(decoded.load1m == 1.25)
        #expect(decoded.cpuPercent == 12.5)
    }
}
