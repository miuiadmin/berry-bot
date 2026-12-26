import SwiftUI
import BerryCore

/// 会话列表：连接状态 + 服务器会话（`GET /api/v1/sessions`，由核心的
/// `listSessionsJson` 拉取并解码）。
struct SessionListView: View {
    @EnvironmentObject private var model: BerryAppModel

    var body: some View {
        List {
            Section {
                HStack(spacing: 8) {
                    Circle()
                        .fill(statusColor)
                        .frame(width: 8, height: 8)
                    Text(model.connectionStatus)
                    Spacer()
                    if let hubVersion = model.hubVersion {
                        Text(hubVersion)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                if let connectionError = model.connectionError {
                    Text(connectionError)
                        .font(.footnote)
                        .foregroundStyle(.red)
                }
            }

            // Machines + new session (B10c): GET /api/v1/machines + POST /api/v1/sessions
            Section {
                HStack {
                    Button("新建会话") { model.openNewSession() }
                    Spacer()
                    Button {
                        Task { await model.refreshMachines() }
                    } label: {
                        Text(model.machinesLoading ? "刷新机器…" : "刷新机器")
                    }
                    .disabled(model.machinesLoading)
                }
                Text(machineSummary)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                if let machinesError = model.machinesError {
                    Text("机器列表失败: \(machinesError)")
                        .font(.footnote)
                        .foregroundStyle(.red)
                }
            }

            Section("会话 (\(model.sessions.count))") {
                if model.sessionsLoading && model.sessions.isEmpty {
                    HStack(spacing: 8) {
                        ProgressView()
                        Text("加载会话…")
                            .foregroundStyle(.secondary)
                    }
                }
                if !model.sessionsLoading && model.sessions.isEmpty {
                    Text("暂无会话")
                        .foregroundStyle(.secondary)
                }
                ForEach(model.sessions) { session in
                    Button {
                        Task { await model.openSession(session.id) }
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(session.displayTitle)
                                .font(.body)
                                .foregroundStyle(.primary)
                                .lineLimit(2)
                            if let subtitle = session.subtitle {
                                Text(subtitle)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Text(session.id)
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                                .lineLimit(1)
                        }
                        .padding(.vertical, 2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(.plain)
                }
            }

            if let actionError = model.actionError {
                Section {
                    Text(actionError)
                        .font(.footnote)
                        .foregroundStyle(.red)
                }
            }
        }
        .navigationTitle("Berry")
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button("退出") { Task { await model.signOut() } }
            }
            ToolbarItemGroup(placement: .primaryAction) {
                Button("新建") { model.openNewSession() }
                Button("刷新") { Task { await model.refreshSessions() } }
            }
        }
        .refreshable {
            await model.refreshSessions()
            await model.refreshMachines()
        }
        .task {
            await model.refreshSessions()
            await model.refreshMachines()
        }
        .sheet(isPresented: $model.showNewSession) {
            NewSessionView()
                .environmentObject(model)
        }
    }

    private var machineSummary: String {
        if model.machines.isEmpty {
            return model.machinesLoading ? "加载机器…" : "无机器"
        }
        let online = model.machines.filter { $0.isOnline }.count
        return "机器 \(online)/\(model.machines.count) 在线"
    }

    private var statusColor: Color {
        switch model.connectionStatus {
        case "已连接": return .green
        case "已断开": return .orange
        case "连接中…": return .yellow
        default: return .gray
        }
    }
}
