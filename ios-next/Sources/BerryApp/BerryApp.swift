import SwiftUI
import BerryCore

/// 应用入口。业务逻辑全部在 Rust Berry Core（经 `BerryCoreClient` actor）；
/// 这里只是 SwiftUI 薄壳。
@main
public struct BerryApp: App {
    public init() {}

    public var body: some Scene {
        WindowGroup {
            BerryRootView()
        }
    }
}

/// 根视图：持有 `BerryAppModel`，按 `screen` 在 登录 / 会话列表 / 聊天 之间切换。
/// 也可在宿主 Xcode App target 中被嵌入（`WindowGroup { BerryRootView() }`）。
public struct BerryRootView: View {
    @StateObject private var model = BerryAppModel()

    public init() {}

    public var body: some View {
        NavigationStack {
            Group {
                switch model.screen {
                case .login:
                    LoginView()
                case .sessions:
                    SessionListView()
                case .chat(let sessionId):
                    ChatView(sessionId: sessionId)
                }
            }
        }
        .environmentObject(model)
        .task { await model.restoreSessionIfNeeded() }
    }
}
