import SwiftUI
import BerryCore

/// 终端（PTY）占位页。
/// 终端通道是独立的 `WS /ws/v1/terminal`（`terminal.open|input|resize|close`），
/// 目前 `BerryClientFfi` 尚未导出终端帧接口，本版只做占位（见 README 未做列表）。
struct TerminalView: View {
    let sessionId: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: "terminal")
                .font(.title)
                .foregroundStyle(.secondary)
            Text("终端 (PTY)")
                .font(.headline)
            Text("会话 \(sessionId)")
                .font(.caption)
                .foregroundStyle(.secondary)
            Text("TODO：终端通道（WS /ws/v1/terminal：terminal.open / input / resize / close）尚未接入 BerryCore FFI，本版仅占位。")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 24)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .navigationTitle("终端")
        .berryInlineNavigationTitle()
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button("关闭") { dismiss() }
            }
        }
    }
}
