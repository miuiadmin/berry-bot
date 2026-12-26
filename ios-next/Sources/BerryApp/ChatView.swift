import SwiftUI
import BerryCore

/// 聊天页：全部内容来自 Rust core 的 `SessionView`（`sessionViewJson(sessionId:)`）：
/// `messages`（已定型时间线，含 thinking）/ `streams`（流式中）/ `tools`（工具卡）/
/// `pendingPermissions`（授权按钮）/ `questions`（提问卡片）/ `goal` / `plan` / `usage`。
struct ChatView: View {
    let sessionId: String
    @EnvironmentObject private var model: BerryAppModel
    @State private var draft = ""
    @State private var questionAnswers: [String: String] = [:]
    @State private var showTerminal = false
    @State private var showModeSheet = false

    private var sessionView: BerrySessionView? { model.currentView }

    var body: some View {
        VStack(spacing: 0) {
            if let actionError = model.actionError {
                Text(actionError)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 4)
            }

            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 10) {
                        if let view = sessionView {
                            summarySection(view)
                            ModeStatusBar { showModeSheet = true }
                            GoalCardView(sessionId: sessionId, goal: view.goal, commands: view.goalCommands)
                                .id(sessionId)
                            if let plan = view.plan {
                                PlanCardView(plan: plan)
                                    .id("\(sessionId):\(plan.planId):\(plan.status ?? "")")
                            }
                            if !view.workflows.isEmpty {
                                Text("Workflows (\(view.workflows.count))")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .padding(.top, 4)
                                ForEach(view.workflows) { workflow in
                                    WorkflowCardView(workflow: workflow)
                                }
                            }
                            if !view.background.isEmpty {
                                Text("Background (\(view.background.count))")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .padding(.top, 4)
                                ForEach(view.background) { task in
                                    BackgroundTaskCardView(task: task)
                                }
                            }
                            if !view.subagents.isEmpty {
                                Text("Subagents (\(view.subagents.count))")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .padding(.top, 4)
                                ForEach(view.subagents) { subagent in
                                    SubagentCardView(subagent: subagent)
                                }
                            }
                            if !view.errors.isEmpty {
                                ErrorListCard(errors: view.errors)
                            }
                            if !view.notices.isEmpty {
                                NoticeListCard(notices: view.notices)
                            }
                            if !view.compactions.isEmpty {
                                CompactionListCard(compactions: view.compactions)
                            }
                            ForEach(view.messages) { message in
                                MessageBubble(message: message)
                            }
                            ForEach(view.streams) { stream in
                                StreamBubble(stream: stream)
                            }
                            if !view.tools.isEmpty {
                                Text("工具调用 (\(view.tools.count))")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .padding(.top, 4)
                                ForEach(view.tools) { tool in
                                    ToolCard(tool: tool)
                                }
                            }
                        } else {
                            Text("正在加载会话…")
                                .foregroundStyle(.secondary)
                                .padding()
                        }
                        Color.clear.frame(height: 1).id("bottom")
                    }
                    .padding(12)
                }
                .onChange(of: sessionView?.messages.count ?? 0) { _ in
                    withAnimation { proxy.scrollTo("bottom", anchor: .bottom) }
                }
                .onChange(of: sessionView?.streams.last?.text ?? "") { _ in
                    proxy.scrollTo("bottom", anchor: .bottom)
                }
            }

            if let view = sessionView, !view.pendingPermissions.isEmpty || !view.questions.isEmpty {
                approvalsSection(view)
            }

            composer
        }
        .navigationTitle(sessionView?.title ?? sessionId)
        .berryInlineNavigationTitle()
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button("会话") { Task { await model.leaveSession() } }
            }
            ToolbarItem(placement: .primaryAction) {
                Button("终端") { showTerminal = true }
            }
        }
        .sheet(isPresented: $showTerminal) {
            NavigationStack {
                TerminalView(sessionId: sessionId)
            }
        }
        .sheet(isPresented: $showModeSheet) {
            ModeEditSheet(
                initialPermission: model.currentPermissionMode,
                initialInteraction: model.currentInteractionMode
            )
            .environmentObject(model)
        }
    }

    // MARK: - Sections

    @ViewBuilder
    private func summarySection(_ view: BerrySessionView) -> some View {
        if let usage = view.usage {
            Text("用量 · \(usage.summary)")
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
        if view.needsResync {
            Text("需要重新同步（\(view.resyncReason ?? "snapshot_required")）…")
                .font(.caption)
                .foregroundStyle(.orange)
        }
    }

    @ViewBuilder
    private func approvalsSection(_ view: BerrySessionView) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(view.pendingPermissions) { permission in
                PermissionCard(permission: permission) { optionId in
                    Task { await model.respondPermission(requestId: permission.requestId, optionId: optionId) }
                }
            }
            ForEach(view.questions) { question in
                QuestionCard(
                    question: question,
                    answer: bindingForAnswer(question.requestId),
                    onSubmit: { text in
                        Task { await model.answerQuestion(requestId: question.requestId, text: text) }
                    },
                    onDecline: {
                        questionAnswers[question.requestId] = nil
                        Task { await model.declineQuestion(requestId: question.requestId) }
                    }
                )
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(.thinMaterial)
    }

    private var composer: some View {
        HStack(alignment: .bottom, spacing: 8) {
            TextField("输入消息…", text: $draft, axis: .vertical)
                .lineLimit(1...5)
                .textFieldStyle(.roundedBorder)
                .berryInputHints()
            if sessionView?.isTurnActive == true {
                Button("停止") {
                    Task { await model.cancelTurn() }
                }
                .buttonStyle(.bordered)
            }
            Button("发送") {
                let text = draft
                draft = ""
                Task { await model.sendPrompt(text) }
            }
            .buttonStyle(.borderedProminent)
            .disabled(draft.trimmed.isEmpty || model.sending || model.currentSessionId == nil)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(.bar)
    }

    private func bindingForAnswer(_ requestId: String) -> Binding<String> {
        Binding(
            get: { questionAnswers[requestId] ?? "" },
            set: { questionAnswers[requestId] = $0 }
        )
    }
}

// MARK: - Row views

private struct MessageBubble: View {
    let message: BerryTimelineMessage

    @ViewBuilder
    var body: some View {
        if message.hasText {
            VStack(alignment: message.isUser ? .trailing : .leading, spacing: 2) {
                Text(message.isThinking ? "思考" : roleLabel)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                Text(message.text)
                    .font(message.isThinking ? .caption : .body)
                    .foregroundStyle(message.isThinking ? .secondary : .primary)
                    .textSelection(.enabled)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: message.isUser ? .trailing : .leading)
                    .background(bubbleColor, in: RoundedRectangle(cornerRadius: 10))
            }
            .frame(maxWidth: .infinity, alignment: message.isUser ? .trailing : .leading)
        }
    }

    private var roleLabel: String {
        switch message.role {
        case "user": return "你"
        case "assistant": return "助手"
        case "system": return "系统"
        default: return message.role
        }
    }

    private var bubbleColor: Color {
        if message.isThinking { return Color.secondary.opacity(0.08) }
        if message.isUser { return Color.accentColor.opacity(0.18) }
        return Color.secondary.opacity(0.12)
    }
}

private struct StreamBubble: View {
    let stream: BerryStreamBuffer

    @ViewBuilder
    var body: some View {
        if !stream.text.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
                Text(stream.isReasoning ? "思考中…" : "流式输出中…")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                Text(stream.text + " ▍")
                    .font(stream.isReasoning ? .caption : .body)
                    .foregroundStyle(stream.isReasoning ? .secondary : .primary)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.accentColor.opacity(0.06), in: RoundedRectangle(cornerRadius: 10))
            }
        }
    }
}

private struct ToolCard: View {
    let tool: BerryToolCall

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(tool.displayTitle)
                    .font(.subheadline)
                    .bold()
                    .lineLimit(2)
                Spacer()
                Text(tool.status)
                    .font(.caption2)
                    .foregroundStyle(statusColor)
            }
            if let input = tool.input {
                Text("入参: \(input.displayText)")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(6)
            }
            if let output = tool.output {
                Text("结果: \(output.displayText)")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(8)
            }
            if let error = tool.error, !error.isEmpty {
                Text("错误: \(error)")
                    .font(.caption2)
                    .foregroundStyle(.red)
                    .lineLimit(4)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
    }

    private var statusColor: Color {
        switch tool.status {
        case "completed": return .green
        case "failed": return .red
        case "in_progress", "pending", "awaiting_approval": return .orange
        default: return .gray
        }
    }
}

private struct PermissionCard: View {
    let permission: BerryPermissionRequest
    let onRespond: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("需要授权 · \(permission.displayTitle)")
                .font(.subheadline)
                .bold()
            if let description = permission.description, !description.isEmpty {
                Text(description)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            if let input = permission.input {
                Text(input.displayText)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(4)
            }
            HStack(spacing: 8) {
                ForEach(permission.options) { option in
                    Button(option.displayName) {
                        onRespond(option.optionId)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(option.isAllow ? .green : .red)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(Color.orange.opacity(0.10), in: RoundedRectangle(cornerRadius: 10))
    }
}

private struct QuestionCard: View {
    let question: BerryQuestion
    let answer: Binding<String>
    let onSubmit: (String) -> Void
    let onDecline: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("需要回答 · \(question.displayPrompt)")
                .font(.subheadline)
                .bold()
            if let toolCallId = question.toolCallId, !toolCallId.isEmpty {
                Text("toolCallId: \(toolCallId)")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            TextField("输入回答", text: answer)
                .textFieldStyle(.roundedBorder)
                .berryInputHints()
            HStack(spacing: 8) {
                Button("提交回答") {
                    onSubmit(answer.wrappedValue)
                }
                .buttonStyle(.borderedProminent)
                .disabled(answer.wrappedValue.trimmed.isEmpty)
                Button("拒绝") {
                    onDecline()
                }
                .buttonStyle(.bordered)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(Color.accentColor.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
    }
}
