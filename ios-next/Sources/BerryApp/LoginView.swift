import SwiftUI
import BerryCore

/// 登录页：填服务器 + 直接粘贴 token（`GET /api/v1/auth/me` 验一下再连），
/// 或展开账号密码（`POST /api/v1/auth/login` 换 accessToken）。
struct LoginView: View {
    @EnvironmentObject private var model: BerryAppModel
    @State private var username = ""
    @State private var password = ""
    @State private var showPasswordLogin = false

    var body: some View {
        Form {
            Section("Berry Core 服务器") {
                TextField("https://berry.ucyy.cn", text: $model.serverUrl)
                    .berryInputHints(url: true)
            }

            Section("访问 Token") {
                SecureField("Bearer token（管理员或用户 token）", text: $model.token)
                    .berryInputHints()
                Button {
                    Task { await model.signInWithToken() }
                } label: {
                    HStack {
                        Text("用 Token 连接")
                        if model.authBusy {
                            Spacer()
                            ProgressView()
                        }
                    }
                }
                .disabled(model.authBusy || model.token.trimmed.isEmpty || model.serverUrl.trimmed.isEmpty)
            }

            Section {
                DisclosureGroup("用账号密码登录", isExpanded: $showPasswordLogin) {
                    TextField("用户名", text: $username)
                        .berryInputHints()
                    SecureField("密码", text: $password)
                    Button("登录并获取 Token") {
                        Task { await model.signInWithPassword(username: username, password: password) }
                    }
                    .disabled(model.authBusy || username.trimmed.isEmpty || password.isEmpty)
                }
            }

            if let authError = model.authError {
                Section {
                    Text(authError)
                        .font(.footnote)
                        .foregroundStyle(.red)
                }
            }

            Section {
                Text("登录成功后自动连接 WebSocket（核心负责自动重连、心跳与订阅恢复）。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
        .navigationTitle("登录 Berry Core")
    }
}
