import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

/// The hub's clock, sampled from a response that carried it — the
/// `X-Berry-Server-Time` header (``headerName``, on a `200` and a `304` alike) or,
/// from a hub that predates the header, the envelope's `serverTime`
/// (`GET /api/sessions?jobStates=true`, `GET /api/sessions/:id/jobs`).
///
/// Heartbeat instants belong to the hub, not to the device: a phone whose wall
/// clock is twenty minutes fast would age a live meter into a record (and offer
/// to erase work the hub still refuses to touch), and one twenty minutes slow
/// would keep a dead meter pulsing. So every `nowMs` a job predicate is handed
/// comes from here — the hub's own instant, advanced by *measured* elapsed time
/// rather than compared against the device's wall clock.
///
/// Mirrors web `HubClock` (`web/src/lib/hubClock.ts`): a sample pairs the hub's
/// instant with the device's monotonic uptime at the moment the response was
/// read, and samples are ordered by request start so a response to an older
/// in-flight request cannot overwrite a newer observation.
///
/// Without a sample the device's wall clock is the only answer available, and
/// every *age* falls back to it (documented at each call site) — that is the
/// pre-v29.256 behaviour, kept only for hubs that never send `serverTime`. A
/// *claim* about the hub's work does not: it asks ``hubNowMs(deviceUptimeMs:)``,
/// which answers `nil` rather than a number measured on a clock nobody shares.
/// (A cold start is exactly this state — the snapshot keeps the rows, the sample
/// stays in memory — so the list comes back with no verdict to render.)
///
/// **The measured time counts sleep.** ``uptimeMs`` is `mach_continuous_time`
/// (`CLOCK_BOOTTIME` off Darwin), not `ProcessInfo.processInfo.systemUptime`:
/// continuous time keeps running while the device is suspended, where awake time
/// stops. That is the whole point of the sample — a phone locked overnight wakes
/// with the hub eight hours ahead; aged on awake time the clock would come out
/// eight hours in the past, so a meter the hub stopped touching before the user
/// fell asleep would read `live` all morning and `· stale` would never appear.
/// Sleep is *not* a restart: the sample survives it and ages by the whole night.
///
/// **A sample only ages on the boot it was taken on.** ``uptimeMs`` counts from
/// the boot and is back at zero on the next one, so a sample taken before a
/// restart has an uptime the device can never reach again, and the subtraction
/// that ages it turns negative — a `now()` *before* the heartbeats already read,
/// which keeps a dead meter pulsing and can never let a `live` verdict expire.
/// Such a sample is therefore dropped rather than aged (see
/// `Sample.isOnCurrentBoot`), and the wall clock answers until the next clock
/// sample arrives.
public struct HubClock: Equatable, Sendable {
    /// The response header that carries the hub's clock on the session-list
    /// answers — on the `200` **and** on the `304` (hub `HUB_CLOCK_HEADER`,
    /// `hub/src/web/listJobState.ts`, exposed to browser origins by the hub's
    /// CORS `exposeHeaders`).
    ///
    /// It exists because a `304` has no body: the envelope's `serverTime` — the
    /// field that says which instant the rows' deadlines are measured on — is
    /// missing from exactly the answers a polling client gets most often. A
    /// client that sampled bodies alone would keep ageing the verdicts from the
    /// last full body it saw, so a `live` meter whose deadline has passed would
    /// keep reading `live` for as long as the hub kept answering `304`.
    public static let headerName = "X-Berry-Server-Time"

    /// The hub epoch milliseconds in a ``headerName`` value, or `nil` when there
    /// is nothing to sample: absent, empty, not a whole number, or not a
    /// millisecond count (`0` included).
    ///
    /// `nil` is not a sample. A caller that read an unreadable header as `0`
    /// would move the hub's clock into the past and freeze every verdict
    /// measured on it — worse than the sample it already holds, which keeps
    /// ageing on measured time.
    public static func clockMs(headerValue: String?) -> Int? {
        guard let trimmed = headerValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        // Digits only: `Int(_:)` would also take `+12` and a leading-minus value.
        guard trimmed.allSatisfy({ $0.isASCII && $0.isNumber }) else { return nil }
        guard let ms = Int(trimmed), ms > 0 else { return nil }
        return ms
    }

    public struct Sample: Equatable, Sendable {
        /// The hub's `serverTime` (epoch ms) at the moment the response was read.
        public var hubMs: Int
        /// The device's monotonic uptime (ms) at that same moment: time since the
        /// boot, **sleep included**, back at zero on the next boot (``HubClock/uptimeMs``).
        public var deviceUptimeMs: Int
        /// Request-start ordering (`beginSample`); a response to an older
        /// in-flight request carries a smaller order and is ignored.
        public var order: Int

        public init(hubMs: Int, deviceUptimeMs: Int, order: Int) {
            self.hubMs = hubMs
            self.deviceUptimeMs = deviceUptimeMs
            self.order = order
        }

        /// Whether this sample can still be placed on the device's *current*
        /// monotonic timeline.
        ///
        /// `deviceUptimeMs` counts from the last boot **through sleep** and is
        /// back at zero after a restart, so it only ever moves forward within one
        /// boot. An uptime below the sample's means the device restarted and this
        /// sample belongs to a boot that is gone: ageing it would subtract a
        /// larger uptime from a smaller one and hand every caller a `now()` in
        /// the past (a live meter that never expires, a heartbeat that reads as
        /// younger than it is). Sleep cannot produce that reading — it moves the
        /// uptime *forward* by the whole night — so only a boot change can. The
        /// sample is not "the newest instant wins" data — it is only meaningful
        /// on the timeline it was measured on.
        public func isOnCurrentBoot(atUptimeMs uptime: Int) -> Bool {
            uptime >= deviceUptimeMs
        }
    }

    public private(set) var sample: Sample?
    /// The number of samples taken, i.e. the order of the next request.
    public private(set) var samplesTaken = 0

    public init() {}

    /// The device's monotonic clock — the timeline samples are taken on, so
    /// elapsed time survives a wall-clock change (NTP step, timezone, manual edit).
    ///
    /// A **boot uptime in milliseconds that includes sleep**:
    /// `mach_continuous_time` on Darwin, `CLOCK_BOOTTIME` elsewhere (both count
    /// suspended time, and both are back at zero after a reboot, which is what
    /// ``Sample/isOnCurrentBoot(atUptimeMs:)`` reads a restart from).
    ///
    /// `ProcessInfo.processInfo.systemUptime` is *awake* time, and was the wrong
    /// source: a phone locked overnight wakes with an uptime seconds newer than
    /// the one it fell asleep with while the hub advanced eight hours, so every
    /// epoch aged on it lands eight hours in the past — a dead meter still
    /// `live`, an age too small, `· stale` never shown.
    public static var uptimeMs: Int {
        #if canImport(Darwin)
        // `mach_continuous_time` ticks are not milliseconds: `mach_timebase_info`
        // says how many ticks make a nanosecond. Ticks → nanoseconds →
        // milliseconds, with `denom` divided out first so a long uptime cannot
        // overflow the intermediate product.
        let ticks = mach_continuous_time()
        var timebase = mach_timebase_info_data_t()
        _ = mach_timebase_info(&timebase)
        guard timebase.denom != 0 else { return Int(ticks / 1_000_000) }
        let nanoseconds = ticks / UInt64(timebase.denom) * UInt64(timebase.numer)
        return Int(nanoseconds / 1_000_000)
        #else
        var now = timespec()
        clock_gettime(CLOCK_BOOTTIME, &now)
        return Int(now.tv_sec) * 1_000 + Int(now.tv_nsec) / 1_000_000
        #endif
    }

    /// The device's wall clock, used only when no sample exists at all.
    public static var wallClockMs: Int {
        Int(Date().timeIntervalSince1970 * 1000)
    }

    /// Reserve the order of a request that is about to be sent. Take it *before*
    /// the request starts, so two overlapping reads are ordered by start, not by
    /// arrival.
    ///
    /// Also the point where a sample from a previous boot is thrown away: the
    /// clock is asked to answer again, and a sample the device's uptime can no
    /// longer reach must not be the thing it answers from.
    public mutating func beginSample(deviceUptimeMs: Int = HubClock.uptimeMs) -> Int {
        dropSampleIfTheDeviceRestarted(deviceUptimeMs: deviceUptimeMs)
        samplesTaken += 1
        return samplesTaken
    }

    /// Record a `serverTime` observation. A response to an older in-flight
    /// request (`order <` the standing sample's) is dropped: it describes a
    /// clock the hub has since moved past — including backwards, which is why
    /// the sample is not simply "the newest instant wins".
    public mutating func observe(hubMs: Int, order: Int, deviceUptimeMs: Int = HubClock.uptimeMs) {
        // An order number from before a restart says nothing about this boot's
        // observations: the standing sample it would be compared against is
        // about to be discarded anyway.
        dropSampleIfTheDeviceRestarted(deviceUptimeMs: deviceUptimeMs)
        if let sample, order < sample.order { return }
        sample = Sample(hubMs: hubMs, deviceUptimeMs: deviceUptimeMs, order: order)
    }

    /// The hub's clock now: the sample advanced by the elapsed monotonic time.
    /// The device's wall clock until a sample exists, and again once the sample
    /// belongs to a boot the device has left behind (`Sample.isOnCurrentBoot`).
    ///
    /// For **ages** ("5 minutes ago", a meter's elapsed time). A question about
    /// the hub's work — is this session busy, is this meter a record that may be
    /// erased — asks ``hubNowMs(deviceUptimeMs:)`` instead, which refuses to
    /// answer without a sample.
    public func now(deviceUptimeMs: Int = HubClock.uptimeMs) -> Int {
        hubNowMs(deviceUptimeMs: deviceUptimeMs) ?? Self.wallClockMs
    }

    /// The hub's instant, or `nil` when this device has no sample on the boot it is running.
    ///
    /// `now()` answers with the device's wall clock when there is no sample, which is
    /// right for an age ("5 minutes ago", measured for a human) and wrong for a
    /// verdict. A verdict is a claim about the hub's work — "this session is busy",
    /// "this meter is a record that may be erased" — and a device twenty minutes fast
    /// turns a live meter into a zombie while one twenty minutes slow keeps a dead
    /// meter pulsing. With no sample there is no claim to make: not `live`, not
    /// `stale`, and not `none` either (which would quietly say "Stopped").
    ///
    /// So callers that claim read this and `SessionSummary.jobClaim(now:)`, which
    /// answers `nil` — unknown — and the row falls back to what the session itself
    /// says (`active` / `thinking`) plus the meter chip it already has. The `nil` is
    /// not a hedge: it is the honest answer, and it ends with the first answer that
    /// carries a clock (`X-Berry-Server-Time`, or `serverTime` from a hub older than
    /// the header).
    ///
    /// Ages keep the wall-clock fallback (`now()`): a relative time that is off by the
    /// skew is a lesser evil than a blank one, and nothing acts on it.
    public func hubNowMs(deviceUptimeMs: Int = HubClock.uptimeMs) -> Int? {
        guard let sample, sample.isOnCurrentBoot(atUptimeMs: deviceUptimeMs) else {
            return nil
        }
        return sample.hubMs + (deviceUptimeMs - sample.deviceUptimeMs)
    }

    /// Forget a sample whose uptime the device can no longer produce — the
    /// device restarted and the timeline it was measured on ended.
    private mutating func dropSampleIfTheDeviceRestarted(deviceUptimeMs: Int) {
        guard let sample, !sample.isOnCurrentBoot(atUptimeMs: deviceUptimeMs) else { return }
        self.sample = nil
    }
}
