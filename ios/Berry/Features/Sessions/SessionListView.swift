import BerryClient
import BerryProtocol
import BerryUI
import SwiftUI

/// The session list (A-M2a) — standalone screen: navigation and hub chrome
/// stay outside; taps surface through `onOpenSession`.
///
/// Inventory (mirrors the web sidebar semantics via the Android port):
/// - an active-filter summary, pull-to-refresh, empty/loading states;
///   home owns the filter menu and connection notice;
/// - pinned section first (the sort already puts globalPinned/pinned rows on
///   top; a header makes the boundary visible);
/// - rows follow the persisted order (Active first and the sort key, within
///   the pin tiers), except while searching;
/// - per row: a two-line-tall flavor icon whose presence badge gives every
///   state its own mark (working / background / waiting / stopped, plus a still
///   amber mark for a job nobody has heard from in 15 minutes); title with trailing
///   relative `updatedAt` (unread: semibold title + accent time, no dot so
///   the badge stays the only dot); a quiet second line has project left and an attention symbol right
///   (a running attached job takes the project's place). No preview, todo progress,
///   machine/path details or spinners. Disconnected rows are not dimmed;
/// - swipe actions: leading pin/mark-read, trailing archive or delete/reopen;
/// - long-press context menu → rename, pin (none/project/global), then
///   archive for active sessions or reopen/delete for inactive ones (web
///   `SessionActionMenu`), with optimistic store updates; failures land in
///   an alert.
struct SessionListView: View {
    @Environment(\.berryTheme) private var theme
    let model: SessionListModel
    var selection: Binding<String?>? = nil
    let onOpenSession: (String) -> Void

    @State private var renameTarget: SessionRowUI?
    @State private var renameText = ""
    @State private var deleteTarget: SessionRowUI?
    /// Rows kept while a pushed chat covers the list (see `sessionList`).
    @State private var frozenRows: [SessionRowUI]?

    var body: some View {
        // Rows own their minute-tick age labels; the list itself only
        // changes with the data.
        Group {
            sessionList
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            if let summary = model.filterSummary {
                SessionFilterSummary(summary: summary, onClear: model.clearFilters)
            }
        }
        .onChange(of: model.machineFilterIds, initial: true) { _, _ in
            model.reconcileFilters()
        }
        .task {
            // Explicit fetch on entry: the snapshot may be stale and a
            // `resume: ok` handshake deliberately skips the REST resync.
            if selection != nil {
                await model.refreshOnFirstAppearance()
            } else {
                await model.refresh()
            }
        }
        .refreshable {
            await model.refresh()
        }
        .alert(
            "Action failed",
            isPresented: Binding(
                get: { model.actionError != nil },
                set: { presented in
                    if !presented {
                        model.actionError = nil
                    }
                }
            )
        ) {
            Button("OK") {
                model.actionError = nil
            }
        } message: {
            Text(model.actionError ?? "")
        }
        .alert(
            "Rename Session",
            isPresented: Binding(
                get: { renameTarget != nil },
                set: { if !$0 { renameTarget = nil } }
            ),
            presenting: renameTarget
        ) { row in
            TextField("Session name", text: $renameText)
            Button("Cancel", role: .cancel) {}
            Button("Save") {
                let name = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
                // An untouched title must not freeze an agent-generated one.
                if name != row.title {
                    model.renameSession(sessionId: row.id, name: name)
                }
            }
            .disabled(!SessionNameRules.isValid(renameText))
        }
        .alert(
            "Delete Session",
            isPresented: Binding(
                get: { deleteTarget != nil },
                set: { if !$0 { deleteTarget = nil } }
            ),
            presenting: deleteTarget
        ) { row in
            Button("Delete", role: .destructive) {
                model.deleteSession(sessionId: row.id)
            }
            Button("Cancel", role: .cancel) {}
        } message: { row in
            Text(SessionNameRules.deleteMessage(
                title: row.title,
                attachedJobIsLive: row.summary.jobClaim(now: model.hubClaimMs) == .live
            ))
        }
        // The one place a leftover meter can be removed: the row that says it
        // stopped reporting. Offered only when the hub's own read (or the row
        // itself) says the record is stale — a job that reports again is work,
        // and `clear-stale` is refused for it.
        .alert(
            "Remove stale job record",
            isPresented: Binding(
                get: { model.staleJobClearTarget != nil },
                set: { if !$0 { model.staleJobClearTarget = nil } }
            ),
            presenting: model.staleJobClearTarget
        ) { target in
            Button("Remove stale job record", role: .destructive) {
                model.confirmStaleJobClear(target)
            }
            Button("Cancel", role: .cancel) {
                model.staleJobClearTarget = nil
            }
        } message: { target in
            Text(String(
                format: String(localized: "“%@” has not reported for over 15 minutes. Confirm the process has ended first. Removing its meter does not stop the process or delete the session."),
                target.job.label
            ))
        }
    }

    // MARK: - List

    /// Covered by a pushed chat, the list keeps its last rows: on a large
    /// hub every streaming session would otherwise rebuild and diff
    /// thousands of rows nobody sees (~80 ms main-thread stalls while
    /// scrolling the chat). A side-by-side split never disappears and
    /// stays live; returning refreshes once.
    private var sessionList: some View {
        let rows = frozenRows ?? model.rows
        return KeyedContent(key: ListRenderKey(rows: rows, selectable: selection != nil,
                                               theme: theme, filters: model.filters, order: model.order)) {
            list(rows)
        }
        .equatable()
        .onAppear { frozenRows = nil }
        .onDisappear { frozenRows = model.rows }
    }

    private func list(_ rows: [SessionRowUI]) -> some View {
        let pinnedCount = SessionListModel.pinnedCount(of: rows)
        return List(selection: selection) {
            if pinnedCount > 0 {
                Section {
                    ForEach(rows.prefix(pinnedCount)) { row in
                        equatableRow(row)
                    }
                } header: {
                    sectionHeader("Pinned")
                }
                .listSectionSeparator(.hidden, edges: .top)
            }
            if rows.count > pinnedCount {
                // Headerless when nothing is pinned: an empty-string Section
                // header still reserves a blank sticky band above the list
                // (device feedback: "一片空白").
                if pinnedCount > 0 {
                    Section {
                        ForEach(rows.dropFirst(pinnedCount)) { row in
                            equatableRow(row)
                        }
                    } header: {
                        // Not "Sessions": the navigation title already says so.
                        sectionHeader("Recent")
                    }
                    .listSectionSeparator(.hidden, edges: .top)
                } else {
                    // Top edge hidden: a plain list otherwise draws a stray
                    // separator above the very first row (device feedback).
                    Section {
                        ForEach(rows) { row in
                            equatableRow(row)
                        }
                    }
                    .listSectionSeparator(.hidden, edges: .top)
                }
            }
        }
        .modifier(PlatformSessionListStyle())
        // The default plain header height leaves a blank band between
        // Pinned and Recent; headers size to their compact text instead.
        .environment(\.defaultMinListHeaderHeight, 0)
        // An explicit filter or order change starts at the top. SSE/count/name
        // changes keep this identity (and the reading position), as does chat
        // return.
        .id(ListIdentity(filters: model.filters, order: model.order))
        .accessibilityIdentifier("home.sessions")
        .overlay {
            if rows.isEmpty {
                emptyState
                    .allowsHitTesting(false) // keep the pull-to-refresh gesture
            }
        }
    }

    /// The List evaluates every row's content (offscreen ones included) on
    /// each list change, so one streaming session cost O(all rows) per
    /// update. Rows compare only what they draw and skip unchanged content.
    private func equatableRow(_ row: SessionRowUI) -> some View {
        KeyedContent(key: RowRenderKey(row: row, selectable: selection != nil, theme: theme,
                                       hubClock: model.hubClock)) {
            rowCell(row)
        }
        .equatable()
    }

    private func rowCell(_ row: SessionRowUI) -> some View {
        Group {
            if selection != nil {
                NavigationLink(value: row.id) {
                    rowLabel(row)
                }
                .tag(row.id)
            } else {
                Button {
                    onOpenSession(row.id)
                } label: {
                    rowLabel(row)
                }
                .buttonStyle(.plain)
            }
        }
        .listRowInsets(EdgeInsets(top: Self.rowVerticalInset, leading: 16, bottom: Self.rowVerticalInset, trailing: 16))
        // Default separator color reads heavy against these rows; the theme
        // divider is the WeChat-style faint hairline.
        .listRowSeparatorTint(theme.divider)
        .swipeActions(edge: .leading) {
            leadingSwipeActions(row)
        }
        .swipeActions(edge: .trailing) {
            trailingSwipeActions(row)
        }
        .contextMenu {
            contextMenuActions(row)
        }
    }

    /// Pointer rows on a Mac sidebar are denser than touch rows.
    private static var rowVerticalInset: CGFloat {
        #if targetEnvironment(macCatalyst)
        6
        #else
        12
        #endif
    }

    /// Compact header (Mail-style) instead of the large plain-list default.
    private func sectionHeader(_ title: LocalizedStringKey) -> some View {
        Text(title)
            .font(.footnote.weight(.semibold))
            .foregroundStyle(theme.textSecondary)
            .textCase(nil)
            .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
    }

    /// Leading swipe: the quick toggles (pin, read), as in Mail.
    @ViewBuilder
    private func leadingSwipeActions(_ row: SessionRowUI) -> some View {
        let isPinned = row.summary.pinned == true || row.summary.globalPinned == true
        Button {
            model.setPinMode(sessionId: row.id, mode: isPinned ? .none : .project)
        } label: {
            Label(isPinned ? "Unpin" : "Pin to Project",
                  systemImage: isPinned ? "pin.slash.fill" : "pin.fill")
        }
        .tint(.orange)
        if row.unread {
            Button {
                model.markRead(sessionId: row.id)
            } label: {
                Label("Mark as Read", systemImage: "envelope.open.fill")
            }
            .tint(theme.accent)
        }
    }

    /// Trailing swipe mirrors the context menu's lifecycle actions: the hub
    /// archives live sessions only; inactive ones are deleted or reopened.
    @ViewBuilder
    private func trailingSwipeActions(_ row: SessionRowUI) -> some View {
        if row.summary.active {
            Button {
                model.archiveSession(sessionId: row.id)
            } label: {
                Label("Archive", systemImage: "archivebox.fill")
            }
            .tint(.indigo)
        } else {
            // Not role: .destructive — that removes the row before the
            // confirmation alert has a chance to cancel.
            Button {
                deleteTarget = row
            } label: {
                Label("Delete…", systemImage: "trash.fill")
            }
            .tint(.red)
            Button {
                model.reopenSession(sessionId: row.id) { sessionId in
                    onOpenSession(sessionId)
                }
            } label: {
                Label("Reopen", systemImage: "arrow.clockwise")
            }
            .tint(.gray)
        }
    }

    private func rowLabel(_ row: SessionRowUI) -> some View {
        SessionRowView(row: row, hubClock: model.hubClock)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
    }

    @ViewBuilder
    private func contextMenuActions(_ row: SessionRowUI) -> some View {
        let summary = row.summary
        Button {
            renameText = row.title
            renameTarget = row
        } label: {
            Label("Rename…", systemImage: "pencil")
        }
        if summary.pinned == true || summary.globalPinned == true {
            Button {
                model.setPinMode(sessionId: row.id, mode: .none)
            } label: {
                Label("Unpin", systemImage: "pin.slash")
            }
        }
        if summary.pinned != true {
            Button {
                model.setPinMode(sessionId: row.id, mode: .project)
            } label: {
                Label("Pin to Project", systemImage: "pin")
            }
        }
        if summary.globalPinned != true {
            Button {
                model.setPinMode(sessionId: row.id, mode: .global)
            } label: {
                Label("Pin Globally", systemImage: "pin.circle")
            }
        }
        // A meter whose supervisor went quiet is a record this row shows as
        // "no heartbeat …" and the hub will not let anything else erase: it can
        // only be cleared here, and only when it really is stale (the hub
        // re-checks generation, start and heartbeat before it removes it).
        //
        // The gate is the hub's own verdict, aged on the hub's clock — not this
        // device's arithmetic about someone else's heartbeat, and not at all when
        // this device holds no hub sample (`model.hubClaimMs` is nil: no clock, no
        // offer). `live` rows are never offered (the hub answers `409 job_changed`),
        // and a row that reports again between the read and the clear is refused
        // the same way.
        if let job = row.runningJob, row.summary.jobClaim(now: model.hubClaimMs) == .stale {
            Button {
                model.requestStaleJobClear(sessionId: row.id, jobKey: job.key)
            } label: {
                Label("Remove stale job record", systemImage: "clock.badge.xmark")
            }
        }
        // The hub archives live sessions only (409 for an inactive one);
        // inactive history is reopened or deleted instead.
        if summary.active {
            Button(role: .destructive) {
                model.archiveSession(sessionId: row.id)
            } label: {
                Label("Archive", systemImage: "archivebox")
            }
        } else {
            Button {
                model.reopenSession(sessionId: row.id) { sessionId in
                    onOpenSession(sessionId)
                }
            } label: {
                Label("Reopen", systemImage: "arrow.clockwise")
            }
            Button(role: .destructive) {
                deleteTarget = row
            } label: {
                Label("Delete…", systemImage: "trash")
            }
        }
    }

    // MARK: - Chrome

    @ViewBuilder
    private var emptyState: some View {
        if !model.hasLoaded && !model.isOffline {
            ContentUnavailableView {
                Label("Loading sessions…", systemImage: "arrow.triangle.2.circlepath")
            } description: {
                Text("Fetching the session list from the hub.")
            }
        } else if model.isOffline {
            ContentUnavailableView {
                Label("Hub unreachable", systemImage: "wifi.slash")
            } description: {
                Text("Pull to retry once you are back online.")
            }
        } else if model.isSearching {
            ContentUnavailableView.search(text: model.searchQuery)
        } else if model.hasActiveFilters {
            ContentUnavailableView {
                Label("No matching sessions", systemImage: "line.3.horizontal.decrease.circle")
            } description: {
                Text("Clear the filters to see every session.")
            }
        } else {
            ContentUnavailableView {
                Label("No sessions yet", systemImage: "tray")
            } description: {
                Text("Start an agent with the berry-bot CLI and it will appear here.")
            }
        }
    }
}

// MARK: - Row

/// Re-renders `content` only when `key` changes. List and row content
/// capture only stable references (the model, state setters, the open
/// callback), so an equal key can keep the previous content.
private struct KeyedContent<Key: Equatable, Content: View>: View, Equatable {
    let key: Key
    @ViewBuilder let content: () -> Content

    var body: some View { content() }

    static func == (lhs: Self, rhs: Self) -> Bool { lhs.key == rhs.key }
}

private struct RowRenderKey: Equatable {
    let row: SessionRowUI
    let selectable: Bool
    let theme: BerryTheme
    /// The hub's clock: a new sample changes what every row's badge and job
    /// line say, so it is part of the render key.
    let hubClock: HubClock
}

private struct ListRenderKey: Equatable {
    let rows: [SessionRowUI]
    let selectable: Bool
    let theme: BerryTheme
    let filters: SessionListFilters
    let order: SessionListOrder
}

private struct ListIdentity: Hashable {
    let filters: SessionListFilters
    let order: SessionListOrder
}

// MARK: - Palette

/// Amber for attention marks and for a meter that stopped reporting. Darker in
/// light mode: thin strokes stay visible on white without a filled symbol,
/// background badge or animation competing with the session title.
private func warningAmber(_ theme: BerryTheme) -> Color {
    theme.isDark ? theme.warning : Color(hex: 0x9A6700)
}

struct SessionRowView: View {
    @Environment(\.berryTheme) private var theme
    @ScaledMetric(relativeTo: .body) private var iconSize: CGFloat = 30
    @ScaledMetric(relativeTo: .footnote) private var statusSlotSize: CGFloat = 16

    let row: SessionRowUI
    /// The hub's clock: every job predicate on this row (presence badge, job
    /// line) is aged on it, never on `Date()`. Already an unconditional
    /// statement about the row when no sample exists (device wall clock).
    let hubClock: HubClock

    private let iconSpacing: CGFloat = 12

    var body: some View {
        HStack(alignment: .center, spacing: iconSpacing) {
            agentIcon
            VStack(alignment: .leading, spacing: 3) {
                titleLine
                detailLine
            }
        }
        // Separators start under the text column, as in Mail and Messages.
        .alignmentGuide(.listRowSeparatorLeading) { _ in iconSize + iconSpacing }
        .accessibilityElement(children: .combine)
        .accessibilityValue(row.unread ? Text("Unread") : Text(verbatim: ""))
        .accessibilityIdentifier("home.session.\(row.id)")
    }

    /// The agent owns the leading column; its presence badge carries the
    /// session state instead of dimming disconnected rows. Presence includes
    /// liveness (a job's mark turns amber and still once its heartbeat stops),
    /// so it re-reads the clock per minute like the row's age label — a row
    /// left on screen must not keep pulsing after the meter went quiet.
    private var agentIcon: some View {
        AgentFlavorIconView(flavor: row.flavor, size: iconSize * 0.8)
            .frame(width: iconSize, height: iconSize)
            .overlay(alignment: .bottomTrailing) {
                TimelineView(.periodic(from: .now, by: 60)) { _ in
                    SessionPresenceBadge(presence: row.presence(nowMs: hubClock.hubNowMs()),
                                         size: iconSize * 0.3)
                }
                .offset(x: 2, y: 2)
            }
    }

    private var titleLine: some View {
        HStack(spacing: 8) {
            Text(verbatim: row.title)
                .font(.body)
                .fontWeight(row.unread ? .semibold : .regular)
                .foregroundStyle(theme.textPrimary)
                .lineLimit(1)
            Spacer(minLength: 4)
            // Unread is a semibold title plus an accent timestamp, not a
            // dot: the presence badge is the row's only dot.
            // Minute ticks redraw only this label, not the list.
            TimelineView(.periodic(from: .now, by: 60)) { context in
                Text(verbatim: formatRelativeAge(now: context.date, thenEpochMs: row.summary.updatedAt))
            }
            .font(.footnote)
            .fontWeight(row.unread ? .semibold : .regular)
            .foregroundStyle(row.unread ? theme.accent : theme.textSecondary)
            .monospacedDigit()
            .fixedSize()
        }
    }

    /// Project left; only states that need the user (reply/approval) get a
    /// trailing symbol. Routine activity lives on the icon badge.
    private var detailLine: some View {
        HStack(alignment: .center, spacing: 0) {
            if let job = row.runningJob {
                AttachedJobLine(job: job, hubClock: hubClock)
            } else {
                // Keep the same text line height when metadata is missing,
                // so the row height does not jump.
                Text(verbatim: row.project ?? " ")
                    .lineLimit(1)
                    .accessibilityHidden(row.project == nil)
            }
            Spacer(minLength: 12)
            if let status = row.status {
                Image(systemName: status.symbolName)
                    .symbolVariant(.none)
                    .symbolRenderingMode(.monochrome)
                    .foregroundStyle(attentionColor)
                    // One slot keeps every attention symbol aligned.
                    .frame(width: statusSlotSize, height: statusSlotSize)
                    .fixedSize()
                    .layoutPriority(1)
                    .accessibilityLabel(statusAccessibilityText(status))
            }
        }
        .font(.footnote)
        .foregroundStyle(theme.textSecondary)
    }

    // Darker amber keeps thin strokes visible on white without a filled
    // symbol, background badge or animation competing with the session title.
    private var attentionColor: Color {
        warningAmber(theme)
    }

    /// Keep the exact request count available to VoiceOver without adding
    /// another visible number or badge to every waiting conversation.
    private func statusAccessibilityText(_ status: SessionRowStatus) -> Text {
        let title = Text(LocalizedStringKey(status.titleKey))
        if status.count > 1 {
            return Text("\(title) · \(status.count) requests")
        }
        return title
    }
}

/// A running attached job on the row's second line (web `SessionRowSummary`
/// job line, without the bar): label, then remaining or percent, then
/// elapsed wall time — never an ETA. After 15 minutes without a heartbeat it
/// turns amber and says so instead of passing frozen progress off as live.
///
/// The amber is this row's *own* silence (`isStale`, web
/// `isAttachedJobStale`), not the session's: the row that stopped reporting
/// says so even when a sibling job in the same projection still beats — the
/// session's liveness question is answered by the hub's verdict on the presence
/// badge instead.
///
/// Both ages ("elapsed", "no heartbeat …") are measured on the hub's clock: a
/// device that is minutes off would otherwise print a duration nobody — the
/// hub, the supervisor, or the operator's other client — agrees with.
///
/// The amber suffix is the one thing here that is a verdict rather than an age,
/// so it is also the one thing that can be *withheld*: with no hub sample this
/// device makes no claim about the meter's heartbeat (`HubClock.hubNowMs()`),
/// and the line keeps the elapsed time it can measure.
struct AttachedJobLine: View {
    @Environment(\.berryTheme) private var theme
    let job: AttachedJob
    let hubClock: HubClock

    var body: some View {
        // Minute ticks: elapsed and stale age are minute-granular.
        TimelineView(.periodic(from: .now, by: 60)) { _ in
            // Two clocks, on purpose: the ages below are measured on the hub's
            // (`now()`, which falls back to the device's wall clock), but the amber
            // "· stale" / "no heartbeat …" is a *claim* — and a claim is made on the
            // hub's clock or not at all (`HubClock.hubNowMs()`). Without a sample the
            // line keeps the projection's elapsed time and says nothing about
            // liveness.
            let claimNowMs = hubClock.hubNowMs()
            let nowMs = hubClock.now()
            let stale = claimNowMs.map { job.isStale(nowMs: $0) } ?? false
            Text(verbatim: Self.text(job, nowMs: nowMs, claimNowMs: claimNowMs))
                .lineLimit(1)
                .foregroundStyle(stale ? staleColor : theme.success)
        }
    }

    private var staleColor: Color {
        warningAmber(theme)
    }

    static func text(_ job: AttachedJob, nowMs: Int, claimNowMs: Int?) -> String {
        var parts = [job.label]
        let unit = job.unit.map { " \($0)" } ?? ""
        if let remaining = job.remaining {
            parts.append(String(format: String(localized: "%@ left"), formatJobQuantity(remaining) + unit))
        } else if let percent = job.percent, let done = job.done, let total = job.total {
            parts.append("\(percent)%")
            parts.append("\(formatJobQuantity(done))/\(formatJobQuantity(total))\(unit)")
        }
        // The stale question needs a hub clock; without one the line falls back to
        // the elapsed age it can measure, never to "no heartbeat …" (which would be
        // a claim about someone else's heartbeat on this device's arithmetic).
        if let claimNowMs, job.isStale(nowMs: claimNowMs) {
            parts.append(String(format: String(localized: "no heartbeat %@"),
                                formatCompactElapsed(ms: max(0, claimNowMs - job.heartbeatAt))))
        } else {
            parts.append(formatCompactElapsed(ms: max(0, nowMs - job.startedAt)))
        }
        return parts.joined(separator: " · ")
    }
}

/// Web presence badge (#2296) at native size: shape carries the state and
/// colour keeps its old meaning. Solid green = working, solid blue =
/// background tasks only (both pulse), green ring = connected and waiting,
/// amber solid = a running job that stopped reporting (still), power mark =
/// stopped or archived. The background-coloured halo separates it from the
/// agent icon.
struct SessionPresenceBadge: View {
    @Environment(\.berryTheme) private var theme
    let presence: SessionPresence
    let size: CGFloat

    /// Tailwind blue-400, web's background-work colour in both themes.
    static let backgroundWorkColor = Color(hex: 0x60A5FA)

    var body: some View {
        mark
            .frame(width: size, height: size)
            .padding(2)
            .background(Circle().fill(theme.background))
            .accessibilityElement()
            .accessibilityLabel(Text(LocalizedStringKey(presence.titleKey)))
    }

    @ViewBuilder
    private var mark: some View {
        switch presence {
        case .working, .background:
            // SF Symbol so the system pulse animates it; the still marks
            // (ring, power) never run an animation.
            Image(systemName: "circle.fill")
                .resizable()
                .foregroundStyle(presence == .working ? theme.success : Self.backgroundWorkColor)
                .symbolEffect(.pulse, options: .repeating, isActive: presence.pulses)
        case .waiting:
            Circle()
                .strokeBorder(theme.success, lineWidth: max(1.5, size * 0.2))
        case .stalled:
            // Still amber: a `running` meter nobody has heard from in 15
            // minutes is a record, not work, so it must not wear the working
            // pulse (web: the job dot breathes only while the job is live).
            Image(systemName: "circle.fill")
                .resizable()
                .foregroundStyle(warningAmber(theme))
        case .stopped:
            // Drawn heavier than the other symbols: it renders at ~9pt.
            Image(systemName: "power")
                .font(.system(size: size, weight: .heavy))
                .foregroundStyle(theme.textHint)
        }
    }
}

// MARK: - Rename / delete copy (shared by the list and the chat menu)

enum SessionNameRules {
    /// Hub `PATCH /sessions/:id` accepts 1–255 characters.
    static func isValid(_ name: String) -> Bool {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return !trimmed.isEmpty && trimmed.utf16.count <= 255
    }

    static func deleteMessage(title: String) -> String {
        String(format: String(localized: "Delete “%@”? This can't be undone."), title)
    }

    /// Web `dialog.delete.attachedJob`: the sentence is only true of a *live*
    /// meter. Since v29.248 the session delete asks by the same criterion (a
    /// heartbeat inside `AttachedJob.staleAfterMs`), so a `running` row whose
    /// supervisor is gone no longer blocks anything — the hub cascades it, and
    /// naming it here would warn about a refusal that will not come.
    ///
    /// `attachedJobIsLive` is the hub's own verdict aged on the hub's clock
    /// (`SessionSummary.hasLiveAttachedJob`), so the warning and the `409` that
    /// can follow it come from the same answer.
    static func deleteMessage(title: String, attachedJobIsLive: Bool) -> String {
        let base = deleteMessage(title: title)
        guard attachedJobIsLive else { return base }
        return base + " " + String(localized: "This session still has a live long-running job. The hub will not delete the session while it reports — wait for it to finish.")
    }
}

// MARK: - Recent-directory chip (used by NewSessionView)

struct FilterChip: View {
    let label: String
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(label)
                .font(.footnote)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(
                    selected
                        ? AnyShapeStyle(.tint.opacity(0.18))
                        : AnyShapeStyle(Color.secondary.opacity(0.12)),
                    in: Capsule()
                )
                .foregroundStyle(selected ? AnyShapeStyle(.tint) : AnyShapeStyle(.primary))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// Mac windows get the native sidebar list (vibrant background, rounded
/// accent selection, hover); touch layouts keep the plain list.
private struct PlatformSessionListStyle: ViewModifier {
    func body(content: Content) -> some View {
        #if targetEnvironment(macCatalyst)
        content.listStyle(.sidebar)
        #else
        content.listStyle(.plain)
        #endif
    }
}
