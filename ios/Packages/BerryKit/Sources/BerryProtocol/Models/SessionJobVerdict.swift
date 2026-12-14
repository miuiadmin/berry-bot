import Foundation

extension AttachedJob {
    /// What this projection means for its session — `attachedJobPrimaryState`
    /// (`shared/src/sessionJobs.ts`), the word `GET /api/sessions/:id/jobs`
    /// sends as `primaryState` and the hub also sends beside each list row as
    /// `attachedJobState` when the request asks (`?jobStates=true`).
    ///
    /// Only a `running` row can be `live` or `stale`; everything else is
    /// `none`. `live` is the *session* reading (`isLiveForSection`: the newest
    /// running heartbeat the projection names), because a session keeps being
    /// busy while any of its jobs reports.
    public func primaryState(nowMs: Int) -> AttachedJobPrimaryState {
        guard isRunning else { return .none }
        return isLiveForSection(nowMs: nowMs) ? .live : .stale
    }
}

/// The row's job verdict, in one place.
///
/// There is exactly one rule for "is this session busy?" and "is this meter a
/// record that can be cleared?": `AttachedJob.primaryState(nowMs:)`, which is
/// what the hub itself computes. A list row may additionally carry the hub's
/// answer (`attachedJobState` / `attachedJobLiveUntil`, `?jobStates=true`) —
/// and then the client's only job is to *age* that answer on the hub's clock
/// (`attachedJobStateHolds`): `live` holds until the deadline the hub sent, and
/// past it the row is a record. No window, no heartbeat arithmetic, no device
/// clock.
///
/// A row without a verdict — patched by SSE after the read, restored from the
/// cache of an older hub, or served by a hub that predates the switch — falls
/// back to the shared predicate. That fallback is a second *caller*, never a
/// second opinion: both paths run the same function the hub ran.
public enum SessionJobVerdict {
    /// The row's verdict as it still stands at `nowMs` (hub clock).
    ///
    /// - `reported` is the hub's answer for this row, `nil` when it sent none.
    /// - `liveUntil` is the hub-clock instant that answer stops being true;
    ///   `nil` for `stale`/`none`, and for a `live` with no deadline (which
    ///   then simply holds — a hub that sends `live` without `until` is
    ///   making an unconditional statement).
    public static func state(
        job: AttachedJob?,
        reported: AttachedJobPrimaryState?,
        liveUntil: Int?,
        nowMs: Int
    ) -> AttachedJobPrimaryState {
        guard let reported else {
            return job?.primaryState(nowMs: nowMs) ?? .none
        }
        guard reported == .live, let liveUntil else { return reported }
        // `attachedJobStateHolds`: the deadline is exclusive (`now > until`), so
        // a row read exactly at its own deadline is still work in progress.
        return nowMs > liveUntil ? .stale : .live
    }
}

extension SessionSummary {
    /// The row's verdict as a **claim** about the hub's work, or `nil` when this
    /// device has no hub clock to make it on (`HubClock.hubNowMs()`).
    ///
    /// The one entry point every claiming surface reads — the presence badge, the
    /// stale-record menu item, the job line's "· stale" / "no heartbeat …", both
    /// delete confirmations. A surface that *renders an age* keeps `HubClock.now()`
    /// (a duration off by the skew is a lesser evil than a blank), but a surface
    /// that *claims* something happened must not: `nil` is neither `live`, nor
    /// `stale`, nor `none`.
    public func jobClaim(now: Int?) -> AttachedJobPrimaryState? {
        guard let now else { return nil }
        return jobState(nowMs: now)
    }

    /// The row without the hub's verdict on it — the form the cold-start snapshot
    /// keeps (``SessionListStore`` writes it, both ends), and the form a test reads
    /// back to prove the snapshot carries no claim.
    ///
    /// The verdict is only ever an answer about the clock sample that came beside
    /// it: `attachedJobLiveUntil` is an instant on the hub's timeline, and the
    /// sample never reaches the disk. A snapshot that kept the two keys would offer
    /// a restored row's verdict to whoever asks next — and the restore path has no
    /// sample at all, so the only clock there is the device's. The projection
    /// (`attachedJob`) stays: it is a fact from the moment it was written, and the
    /// meter chip draws it without claiming anything about now.
    public func withoutAttachedJobVerdict() -> SessionSummary {
        var row = self
        row.attachedJobState = nil
        row.attachedJobLiveUntil = nil
        return row
    }

    /// What this row's job is, as of `now` on the **hub's** clock
    /// (`HubClock.now()`): `live` work, a `stale` record that can be cleared,
    /// or `none`.
    ///
    /// The single consumption point: the row's presence badge, the
    /// stale-record menu gate and the delete confirmations all ask this, so no
    /// surface re-derives liveness with its own window and its own clock
    /// (web `sessionJobState`, 2026-12-11 audit, A).
    ///
    /// The hub clock it is handed is not optional here — this is the pure function.
    /// A surface reaches it through ``jobClaim(now:)``, which takes the clock from
    /// `HubClock.hubNowMs()` and answers `nil` (unknown) when there is no sample.
    public func jobState(nowMs: Int) -> AttachedJobPrimaryState {
        SessionJobVerdict.state(
            job: attachedJob,
            reported: attachedJobState,
            liveUntil: attachedJobLiveUntil,
            nowMs: nowMs
        )
    }

    /// Work in progress (web `hasInProgressJobSession`): the verdict says
    /// `live`. This — not "a `running` row is on the row" — is the "busy?"
    /// answer every surface reads, so a laptop a few minutes off can no longer
    /// age a live meter into a zombie (or the reverse).
    public func hasLiveAttachedJob(nowMs: Int) -> Bool {
        jobState(nowMs: nowMs) == .live
    }

    /// A meter whose supervisor stopped reporting (web `hasStaleAttachedJob`):
    /// a record, not work — the thing `clear-stale` exists for.
    public func hasStaleAttachedJob(nowMs: Int) -> Bool {
        jobState(nowMs: nowMs) == .stale
    }
}
