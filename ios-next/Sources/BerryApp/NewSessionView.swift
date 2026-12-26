import SwiftUI
import BerryCore

/// 新建会话 sheet：选机器（默认在线优先）+ agent（默认 claude）+ 可选
/// model / cwd / tag。提交调 `BerryCoreClient.createSession`
/// （`POST /api/v1/sessions`），成功后 model 关闭 sheet 并打开新会话。
struct NewSessionView: View {
    @EnvironmentObject private var model: BerryAppModel

    @State private var selectedMachineId = ""
    @State private var agent = "claude"
    @State private var modelName = ""
    @State private var cwd = ""
    @State private var tag = ""

    var body: some View {
        NavigationStack {
            Form {
                Section("机器（默认选在线）") {
                    if model.machines.isEmpty && model.machinesLoading {
                        HStack(spacing: 8) {
                            ProgressView()
                            Text("加载机器…")
                                .foregroundStyle(.secondary)
                        }
                    }
                    if model.machines.isEmpty && !model.machinesLoading {
                        Text("暂无机器，先点「刷新机器」")
                            .foregroundStyle(.secondary)
                    }
                    if !model.machines.isEmpty {
                        Picker("机器", selection: $selectedMachineId) {
                            ForEach(model.machines) { machine in
                                Text(machine.dropdownLabel).tag(machine.id)
                            }
                        }
                    }
                    Button {
                        Task { await model.refreshMachines() }
                    } label: {
                        Text(model.machinesLoading ? "刷新机器…" : "刷新机器")
                    }
                    .disabled(model.machinesLoading)
                    if let machinesError = model.machinesError {
                        Text("机器列表失败: \(machinesError)")
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                }

                Section("Agent") {
                    TextField("agent（默认 claude，如 codex）", text: $agent)
                        .berryInputHints()
                    TextField("模型 model（可选，如 glm-5.4）", text: $modelName)
                        .berryInputHints()
                    TextField("工作目录 cwd（可选）", text: $cwd)
                        .berryInputHints()
                    TextField("标签 tag（可选）", text: $tag)
                        .berryInputHints()
                }

                if let newSessionError = model.newSessionError {
                    Section {
                        Text(newSessionError)
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                }

                Section {
                    Button {
                        Task {
                            await model.createSession(
                                machineId: selectedMachineId,
                                agent: agent,
                                cwd: cwd,
                                tag: tag,
                                model: modelName
                            )
                        }
                    } label: {
                        HStack {
                            Text(model.newSessionBusy ? "创建中…" : "创建并打开")
                            if model.newSessionBusy {
                                Spacer()
                                ProgressView()
                            }
                        }
                    }
                    .disabled(!canCreate)
                }
            }
            .navigationTitle("新建会话")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { model.dismissNewSession() }
                        .disabled(model.newSessionBusy)
                }
            }
        }
        .task {
            await model.refreshMachines()
            selectDefaultMachineIfNeeded()
        }
        .onChange(of: model.machines) { machines in
            selectDefaultMachineIfNeeded(machines)
        }
    }

    private var canCreate: Bool {
        !model.newSessionBusy
            && !selectedMachineId.trimmed.isEmpty
            && !agent.trimmed.isEmpty
    }

    private func selectDefaultMachineIfNeeded(_ machines: [BerryMachineDto]? = nil) {
        let list = machines ?? model.machines
        guard !list.isEmpty else { return }
        if selectedMachineId.isEmpty || !list.contains(where: { $0.id == selectedMachineId }) {
            selectedMachineId = (list.first(where: { $0.isOnline }) ?? list[0]).id
        }
    }
}
