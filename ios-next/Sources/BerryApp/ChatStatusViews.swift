import SwiftUI
import BerryCore

// Status sections for the thin chat shell: mode, goal, plan approval and
// read-only cards for workflows / background / subagents / errors / notices /
// compactions. Mirrors web-next/src/render.js; all state lives in
// BerryAppModel / Rust core.

// Canonical mode vocabulary (mirrors `shared/src/modes.ts` / web-next MODE_VOCAB).
enum BerryModes {
    static let vocabulary: [String] = [
        "default",
        "acceptEdits",
        "auto",
        "bypassPermissions",
        "plan",
        "ask",
        "debug",
        "autoReview",
        "read-only",
        "safe-yolo",
        "yolo",
        "request-review",
        "always-proceed",
    ]

    static func options(current: String?) -> [String] {
        var list = vocabulary
        if let current, !current.isEmpty, !list.contains(current) {
            list.insert(current, at: 0)
        }
        return list
    }
}

private func phaseTone(_ status: String) -> Color {
    switch status.lowercased() {
    case "completed", "succeeded", "done", "approved", "resolved":
        return .green
    case "failed", "blocked", "lost", "error", "rejected":
        return .red
    case "running", "in_progress", "pending", "awaiting_approval", "monitoring", "waiting", "proposed":
        return .orange
    default:
        return .gray
    }
}

// MARK: - Mode status strip + edit sheet

struct ModeStatusBar: View {
    @EnvironmentObject private var model: BerryAppModel
    let onEdit: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text("模式").font(.caption).bold()
                if model.modeBusy {
                    Text("应用中…").font(.caption2).foregroundStyle(.orange)
                }
                Spacer()
                Button("修改") { onEdit() }
                    .buttonStyle(.bordered)
                    .disabled(model.modeBusy)
            }
            Text("权限模式: \(model.currentPermissionMode ?? "未设置") · 交互模式: \(model.currentInteractionMode ?? "未设置")")
                .font(.caption)
            if let error = model.modeError {
                Text(error).font(.caption2).foregroundStyle(.red)
            }
            if let note = model.modeNote {
                Text(note).font(.caption2).foregroundStyle(.green)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(8)
        .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
    }
}

struct ModeEditSheet: View {
    @EnvironmentObject private var model: BerryAppModel
    @Environment(\.dismiss) private var dismiss
    @State private var permission: String
    @State private var interaction: String

    init(initialPermission: String?, initialInteraction: String?) {
        _permission = State(initialValue: initialPermission ?? "")
        _interaction = State(initialValue: initialInteraction ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("权限模式") {
                    Picker("权限模式", selection: $permission) {
                        Text("（未设置）").tag("")
                        ForEach(BerryModes.options(current: model.currentPermissionMode), id: \.self) { mode in
                            Text(mode).tag(mode)
                        }
                    }
                    .pickerStyle(.menu)
                }
                Section("交互模式") {
                    Picker("交互模式", selection: $interaction) {
                        Text("（未设置）").tag("")
                        ForEach(BerryModes.options(current: model.currentInteractionMode), id: \.self) { mode in
                            Text(mode).tag(mode)
                        }
                    }
                    .pickerStyle(.menu)
                }
                Section {
                    Text("只提交与当前值不同的轴；成功后显示立即更新，并由 snapshot / session.mode.changed 事件刷新。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    if let error = model.modeError {
                        Text(error).font(.caption).foregroundStyle(.red)
                    }
                }
                Section {
                    Button(model.modeBusy ? "应用中…" : "应用模式") {
                        Task {
                            let ok = await model.applySessionMode(
                                permissionMode: permission.isEmpty ? nil : permission,
                                interactionMode: interaction.isEmpty ? nil : interaction
                            )
                            if ok { dismiss() }
                        }
                    }
                    .disabled(model.modeBusy)
                }
            }
            .navigationTitle("会话模式")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
            }
        }
    }
}

// MARK: - Goal section

struct GoalCardView: View {
    @EnvironmentObject private var model: BerryAppModel
    let sessionId: String
    let goal: BerryGoal?
    let commands: [BerryGoalCommandInfo]

    @State private var objective = ""
    @State private var budgetText = ""
    @State private var inputError: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text("Goal").font(.caption).bold()
                Spacer()
                Text(goal?.status ?? "none")
                    .font(.caption2)
                    .foregroundStyle(goal == nil ? Color.gray : Color.blue)
            }
            if let goal {
                Text(goal.progressText).font(.caption2).foregroundStyle(.secondary)
                Text(goal.objective).font(.subheadline)
                if let reason = goal.lastReason, !reason.isEmpty {
                    Text("reason: \(reason)").font(.caption2).foregroundStyle(.secondary)
                }
            } else {
                Text("当前无 goal（none）").font(.caption).foregroundStyle(.secondary)
            }
            TextField("objective（设置目标必填，≤4000 字符）", text: $objective)
                .textFieldStyle(.roundedBorder)
                .berryInputHints()
                .disabled(model.goalBusy)
            TextField("tokenBudget（可选，≥0 整数）", text: $budgetText)
                .textFieldStyle(.roundedBorder)
                .berryInputHints()
                .disabled(model.goalBusy)
            Button("设置目标") { submitSet() }
                .buttonStyle(.borderedProminent)
                .disabled(model.goalBusy)
            HStack(spacing: 8) {
                Button("刷新 (show)") {
                    Task { await model.issueGoalCommand("show") }
                }
                Button("暂停") {
                    Task { await model.issueGoalCommand("pause") }
                }
                .disabled(goal == nil)
                Button("恢复") {
                    Task { await model.issueGoalCommand("resume") }
                }
                .disabled(goal == nil)
                Button("清除") {
                    Task { await model.issueGoalCommand("clear") }
                }
                .disabled(goal == nil)
            }
            .buttonStyle(.bordered)
            .disabled(model.goalBusy)
            if model.goalBusy {
                Text("goal 命令发送中…").font(.caption2).foregroundStyle(.secondary)
            }
            if let inputError {
                Text(inputError).font(.caption).foregroundStyle(.red)
            }
            if let error = model.goalError {
                Text(error).font(.caption).foregroundStyle(.red)
            }
            if let note = model.goalNote {
                Text(note).font(.caption).foregroundStyle(.green)
            }
            if !commands.isEmpty {
                let recent = Array(commands.suffix(5).reversed())
                Text("goal.command 历史（最近 \(recent.count)/\(commands.count) 条）")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                ForEach(Array(recent.enumerated()), id: \.offset) { _, command in
                    Text(goalCommandLine(command))
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(8)
        .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
        .onChange(of: sessionId) { _ in
            objective = ""
            budgetText = ""
            inputError = nil
        }
    }

    private func submitSet() {
        let obj = objective.trimmed
        guard !obj.isEmpty else {
            inputError = "设置目标需要非空的 objective"
            return
        }
        guard obj.count <= 4000 else {
            inputError = "objective 不能超过 4000 字符"
            return
        }
        let rawBudget = budgetText.trimmed
        var budget: Int64?
        if !rawBudget.isEmpty {
            guard let parsed = Int64(rawBudget), parsed >= 0 else {
                inputError = "tokenBudget 必须是非负整数（当前 \"\(rawBudget)\"）"
                return
            }
            budget = parsed
        }
        inputError = nil
        Task {
            let ok = await model.issueGoalCommand("set", objective: obj, tokenBudget: budget)
            if ok {
                objective = ""
                budgetText = ""
            }
        }
    }

    private func goalCommandLine(_ command: BerryGoalCommandInfo) -> String {
        var bits: [String] = [command.action.isEmpty ? "?" : command.action]
        if command.executedLocally == true { bits.append("local") }
        if let objective = command.objective, !objective.isEmpty {
            bits.append(String(objective.prefix(80)))
        }
        if let seq = command.seq { bits.append("#\(seq)") }
        return bits.joined(separator: " · ")
    }
}

// MARK: - Plan card + approval controls

struct PlanCardView: View {
    @EnvironmentObject private var model: BerryAppModel
    let plan: BerryPlan

    @State private var feedback = ""
    @State private var inputError: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text("计划 (\(plan.entries?.count ?? 0))").font(.caption).bold()
                if let kind = plan.kind, !kind.isEmpty {
                    Text(kind).font(.caption2).foregroundStyle(.secondary)
                }
                if let status = plan.status, !status.isEmpty {
                    Text(status).font(.caption2).foregroundStyle(phaseTone(status))
                }
            }
            let entries = plan.entries ?? []
            if !entries.isEmpty {
                ForEach(Array(entries.enumerated()), id: \.offset) { _, entry in
                    Text("[\(entry.status ?? "pending")] \(entry.content)").font(.caption)
                }
            } else if let markdown = plan.markdown, !markdown.isEmpty {
                Text(markdown).font(.caption)
            } else {
                Text("（无条目）").font(.caption).foregroundStyle(.secondary)
            }
            if plan.isPendingProposed {
                TextField("拒绝反馈 feedback（reject 可选，≤4000 字符）", text: $feedback)
                    .textFieldStyle(.roundedBorder)
                    .berryInputHints()
                    .disabled(model.planBusy)
                HStack(spacing: 8) {
                    Button(model.planBusy ? "提交中…" : "批准 (Approve)") {
                        inputError = nil
                        Task {
                            let ok = await model.respondPlan(planId: plan.planId, decision: "approve")
                            if ok { feedback = "" }
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(model.planBusy)
                    Button("拒绝 (Reject)") {
                        let fb = feedback.trimmed
                        if fb.count > 4000 {
                            inputError = "feedback 不能超过 4000 字符"
                        } else {
                            inputError = nil
                            Task {
                                let ok = await model.respondPlan(
                                    planId: plan.planId,
                                    decision: "reject",
                                    feedback: fb.isEmpty ? nil : fb
                                )
                                if ok { feedback = "" }
                            }
                        }
                    }
                    .buttonStyle(.bordered)
                    .disabled(model.planBusy)
                }
                Text("提交后由 hub 广播 plan.updated{status:\"approved\"|\"rejected\"} 更新状态")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            if let inputError {
                Text(inputError).font(.caption).foregroundStyle(.red)
            }
            if let error = model.planError {
                Text(error).font(.caption).foregroundStyle(.red)
            }
            if let note = model.planNote {
                Text(note).font(.caption).foregroundStyle(.green)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(8)
        .background(Color.secondary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
        .onChange(of: plan.planId) { _ in
            feedback = ""
            inputError = nil
        }
    }
}

// MARK: - Workflow / background / subagent cards

struct WorkflowCardView: View {
    let workflow: BerryWorkflow

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text("Workflow: \(workflow.displayName)")
                    .font(.subheadline)
                    .bold()
                    .lineLimit(2)
                Spacer()
                Text(workflow.status).font(.caption2).foregroundStyle(phaseTone(workflow.status))
                if workflow.background == true {
                    Text("background").font(.caption2).foregroundStyle(.secondary)
                }
            }
            if let jobId = workflow.jobId, !jobId.isEmpty {
                Text("job \(jobId)").font(.caption2).foregroundStyle(.secondary)
            }
            if let description = workflow.description, !description.isEmpty {
                Text(description).font(.caption).foregroundStyle(.secondary)
            }
            ForEach(Array(workflow.phases.enumerated()), id: \.offset) { _, phase in
                let title = (phase.title?.isEmpty == false ? phase.title! : "(untitled)")
                let statusSuffix = phase.status.map { " [\($0)]" } ?? ""
                Text("\(phase.index). \(title)\(statusSuffix)").font(.caption)
                if let detail = phase.detail, !detail.isEmpty {
                    Text(detail).font(.caption2).foregroundStyle(.secondary)
                }
            }
            ForEach(Array(workflow.agents.enumerated()), id: \.offset) { _, agent in
                let label = (agent.label?.isEmpty == false ? agent.label! : (agent.agentId ?? "(agent)"))
                let stateSuffix = agent.state.map { " [\($0)]" } ?? ""
                Text("\(agent.index). \(label)\(stateSuffix)").font(.caption)
                let meta = agentMeta(agent)
                if !meta.isEmpty {
                    Text(meta).font(.caption2).foregroundStyle(.secondary)
                }
                if let error = agent.error, !error.isEmpty {
                    Text("error: \(error)").font(.caption2).foregroundStyle(.red)
                }
            }
            if let error = workflow.error, !error.isEmpty {
                Text("error: \(error)").font(.caption).foregroundStyle(.red)
            }
            if let value = workflow.returnValue, !value.isEmpty {
                Text("return: \(String(value.prefix(500)))")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(8)
        .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
    }

    private func agentMeta(_ agent: BerryWorkflowAgent) -> String {
        var bits: [String] = []
        if let model = agent.model, !model.isEmpty { bits.append(model) }
        if let tokens = agent.tokens { bits.append("\(tokens) tok") }
        if let toolCalls = agent.toolCalls { bits.append("\(toolCalls) tools") }
        if let durationMs = agent.durationMs { bits.append("\(durationMs)ms") }
        if let agentId = agent.agentId, !agentId.isEmpty { bits.append(agentId) }
        return bits.joined(separator: " · ")
    }
}

struct BackgroundTaskCardView: View {
    let task: BerryBackgroundTask

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Text(task.displayLabel).font(.subheadline).bold().lineLimit(2)
                Text(task.kind ?? "unknown").font(.caption2).foregroundStyle(.secondary)
                Spacer()
                Text(task.status).font(.caption2).foregroundStyle(phaseTone(task.status))
            }
            let badges = badgeLine
            if !badges.isEmpty {
                Text(badges)
                    .font(.caption2)
                    .foregroundStyle(task.needsUserAction == true ? Color.red : Color.orange)
            }
            if let command = task.command, !command.isEmpty {
                Text(command).font(.caption).foregroundStyle(.secondary)
            }
            if let description = task.description, !description.isEmpty {
                Text(String(description.prefix(120))).font(.caption2).foregroundStyle(.secondary)
            }
            if let outputPath = task.outputPath, !outputPath.isEmpty {
                Text(outputPath).font(.caption2).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(8)
        .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
    }

    private var badgeLine: String {
        var bits: [String] = []
        if task.awaited == true { bits.append("awaited") }
        if task.needsUserAction == true { bits.append("needs user action") }
        if let exitCode = task.exitCode { bits.append("exit \(exitCode)") }
        return bits.joined(separator: " · ")
    }
}

struct SubagentCardView: View {
    let subagent: BerrySubagent

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Text(subagent.displayName).font(.subheadline).bold().lineLimit(2)
                Spacer()
                Text(subagent.status).font(.caption2).foregroundStyle(phaseTone(subagent.status))
            }
            let meta = metaLine
            if !meta.isEmpty {
                Text(meta).font(.caption2).foregroundStyle(.secondary)
            }
            if let result = subagent.result, !result.isEmpty {
                Text(String(result.prefix(160))).font(.caption).foregroundStyle(.secondary)
            }
            if let error = subagent.error, !error.isEmpty {
                Text("error: \(error)").font(.caption2).foregroundStyle(.red)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(8)
        .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
    }

    private var metaLine: String {
        var bits: [String] = []
        if let agentType = subagent.agentType, !agentType.isEmpty { bits.append(agentType) }
        if let model = subagent.model, !model.isEmpty { bits.append(model) }
        if let parent = subagent.parentAgentId, !parent.isEmpty { bits.append("parent \(parent)") }
        if let origin = subagent.origin, !origin.isEmpty { bits.append("origin \(origin)") }
        if let tokens = subagent.tokens { bits.append("\(tokens) tok") }
        return bits.joined(separator: " · ")
    }
}

// MARK: - Errors / notices / compactions

struct ErrorListCard: View {
    let errors: [BerryErrorEntry]
    @State private var expanded = false

    var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(errors.enumerated()), id: \.offset) { _, entry in
                    errorRow(entry)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 4)
        } label: {
            Text("Errors (\(errors.count))").font(.caption).bold()
        }
        .padding(8)
        .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
    }

    @ViewBuilder
    private func errorRow(_ entry: BerryErrorEntry) -> some View {
        let resolved = entry.resolved == true
        let badge = resolved ? "resolved" : (entry.error?.retryable == true ? "retryable" : "error")
        let header = [badge, entry.error?.kind ?? "", entry.error?.code ?? ""]
            .filter { !$0.isEmpty }
            .joined(separator: " · ")
        Text(header).font(.caption2).foregroundStyle(resolved ? Color.green : Color.red)
        if let message = entry.error?.message, !message.isEmpty {
            Text(message).font(.caption)
        }
        if let retry = entry.retry {
            Text(retryLine(retry)).font(.caption2).foregroundStyle(.secondary)
        }
    }

    private func retryLine(_ retry: BerryErrorRetry) -> String {
        var bits = ["retry \(retry.attempt.map(String.init) ?? "?")/\(retry.maxAttempts.map(String.init) ?? "?")"]
        if let after = retry.retryAfterMs { bits.append("after \(after)ms") }
        if let message = retry.message, !message.isEmpty { bits.append(message) }
        return bits.joined(separator: " · ")
    }
}

struct NoticeListCard: View {
    let notices: [BerryNotice]
    @State private var expanded = false

    var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(notices.enumerated()), id: \.offset) { _, notice in
                    noticeRow(notice)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 4)
        } label: {
            Text("Notices (\(notices.count))").font(.caption).bold()
        }
        .padding(8)
        .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
    }

    @ViewBuilder
    private func noticeRow(_ notice: BerryNotice) -> some View {
        let severity = (notice.severity?.isEmpty == false ? notice.severity! : "info")
        let tone: Color = {
            switch severity.lowercased() {
            case "error": return .red
            case "warning", "warn": return .orange
            default: return .blue
            }
        }()
        Text("\(severity)\(notice.title.map { " · \($0)" } ?? "")")
            .font(.caption2)
            .foregroundStyle(tone)
        if let body = notice.displayBody {
            Text(body).font(.caption).foregroundStyle(.secondary)
        }
    }
}

struct CompactionListCard: View {
    let compactions: [BerryCompaction]

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Compactions (\(compactions.count))").font(.caption).bold()
            ForEach(compactions) { compaction in
                CompactionRow(compaction: compaction)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(8)
        .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
    }

    private struct CompactionRow: View {
        let compaction: BerryCompaction

        var body: some View {
            let status = compaction.status?.isEmpty == false ? compaction.status! : "unknown"
            let header = headerLine(status: status)
            Text(header).font(.caption2).foregroundStyle(phaseTone(status))
            if let summary = compaction.summary, !summary.isEmpty {
                Text(String(summary.prefix(160))).font(.caption).foregroundStyle(.secondary)
            }
            if let error = compaction.error, !error.isEmpty {
                Text("error: \(error)").font(.caption2).foregroundStyle(.red)
            }
        }

        private func headerLine(status: String) -> String {
            var bits: [String] = [status]
            if let trigger = compaction.trigger, !trigger.isEmpty { bits.append("trigger \(trigger)") }
            if let before = compaction.tokensBefore {
                bits.append("tokens \(before) → \(compaction.tokensAfter.map(String.init) ?? "-")")
            }
            return bits.joined(separator: " · ")
        }
    }
}
