import AppKit
import WebKit

@main
@MainActor
final class BerryDesktop: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    static func main() {
        let app = NSApplication.shared
        let delegate = BerryDesktop()
        app.setActivationPolicy(.regular)
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }

    private let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1160, height: 780),
                                  styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: true)
    private let settings = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 560, height: 520),
                                    styleMask: [.titled, .closable], backing: .buffered, defer: true)
    private let address = NSTextField()
    private let report = NSTextView()
    private var controls: [NSButton] = []
    private var tray: NSStatusItem?
    private var origin: CoreOrigin?
    private var web: WKWebView?
    private let preference = "CoreOrigin"

    func applicationDidFinishLaunching(_ notification: Notification) {
        window.isReleasedWhenClosed = false
        window.minSize = NSSize(width: 720, height: 460)
        window.center()
        settings.isReleasedWhenClosed = false
        settings.title = "Berry Bot · 设置"
        settings.center()
        configureMenus()
        configureSettings()
        if let saved = UserDefaults.standard.string(forKey: preference), let core = CoreOrigin(saved) {
            connect(to: core)
        } else { showSettings() }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard web != nil || controls.contains(where: { !$0.isEnabled }) else { return .terminateNow }
        let message = "请先保存未发送内容，核对未决服务操作。仅关闭窗口可保留当前工作台，后台任务独立运行。"
        return confirm("退出 Berry Bot 工作台？", message, "退出界面") ? .terminateNow : .terminateCancel
    }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showWorkspace()
        return true
    }

    private func configureMenus() {
        func actions() -> NSMenu {
            let menu = NSMenu(title: "Berry Bot")
            menu.addItem(withTitle: "打开工作台", action: #selector(showWorkspace), keyEquivalent: "1").target = self
            menu.addItem(withTitle: "设置与本机服务…", action: #selector(showSettings), keyEquivalent: ",").target = self
            menu.addItem(withTitle: "重新加载", action: #selector(reload), keyEquivalent: "r").target = self
            menu.addItem(.separator())
            menu.addItem(withTitle: "退出界面（保留后台任务）", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
            return menu
        }
        let bar = NSMenu()
        bar.addItem(withTitle: "", action: nil, keyEquivalent: "").submenu = actions()
        let edit = NSMenu(title: "编辑")
        for (title, selector, key) in [("撤销", "undo:", "z"), ("剪切", "cut:", "x"), ("复制", "copy:", "c"),
                                        ("粘贴", "paste:", "v"), ("全选", "selectAll:", "a"), ("关闭窗口", "performClose:", "w")] {
            edit.addItem(withTitle: title, action: Selector(selector), keyEquivalent: key)
        }
        bar.addItem(withTitle: "", action: nil, keyEquivalent: "").submenu = edit
        NSApp.mainMenu = bar
        tray = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        tray?.button?.title = "Berry"
        tray?.menu = actions()
    }

    private func configureSettings() {
        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        guard let content = settings.contentView else { return }
        content.addSubview(stack)
        address.placeholderString = "https://core.example.com"
        address.stringValue = UserDefaults.standard.string(forKey: preference).flatMap(CoreOrigin.init)?.url.absoluteString ?? ""
        let connect = NSButton(title: "连接", target: self, action: #selector(applyAddress))
        connect.keyEquivalent = "\r"
        stack.addArrangedSubview(NSTextField(labelWithString: "用户工作台 · Core 地址（HTTPS 或本机回环 HTTP）"))
        stack.addArrangedSubview(NSStackView(views: [address, connect]))
        stack.addArrangedSubview(NSTextField(labelWithString: "本机按站点保留登录和草稿。更换用户前请先退出网页账号。"))
        let divider = NSBox()
        divider.boxType = .separator
        divider.widthAnchor.constraint(equalToConstant: 520).isActive = true
        stack.addArrangedSubview(divider)
        stack.addArrangedSubview(NSTextField(labelWithString: "本机 Berry Agent · 设备凭据与网页登录独立"))
        controls = [NSButton(title: "登记…", target: self, action: #selector(registerDevice)),
                    NSButton(title: "查询状态", target: self, action: #selector(status)),
                    NSButton(title: "选择目录并启动…", target: self, action: #selector(start)),
                    NSButton(title: "停止…", target: self, action: #selector(stop)),
                    NSButton(title: "接管 Headless…", target: self, action: #selector(transfer)),
                    NSButton(title: "转回 Headless…", target: self, action: #selector(detach)),
                    NSButton(title: "检查更新请求…", target: self, action: #selector(reviewUpdate))]
        stack.addArrangedSubview(NSStackView(views: Array(controls.prefix(4))))
        stack.addArrangedSubview(NSStackView(views: Array(controls.dropFirst(4))))
        let scroll = NSScrollView()
        scroll.hasVerticalScroller = true
        scroll.borderType = .bezelBorder
        report.isEditable = false
        report.isRichText = false
        report.isVerticallyResizable = true
        report.autoresizingMask = [.width]
        report.textContainer?.widthTracksTextView = true
        report.textContainerInset = NSSize(width: 8, height: 8)
        scroll.documentView = report
        stack.addArrangedSubview(scroll)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 20),
            stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 20),
            address.widthAnchor.constraint(equalToConstant: 425),
            scroll.widthAnchor.constraint(equalToConstant: 520), scroll.heightAnchor.constraint(equalToConstant: 210)
        ])
        report.string = DesktopService.executable(in: Bundle.main.bundleURL) == nil ? "开发模式：仅远端工作台。" : "点击查询状态检查本机服务。"
    }

    @objc private func showWorkspace() {
        guard web != nil else { return showSettings() }
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
    }
    @objc private func showSettings() {
        NSApp.activate(ignoringOtherApps: true)
        settings.makeKeyAndOrderFront(nil)
    }
    @objc private func reload() { web?.reload() }

    private func confirm(_ title: String, _ message: String, _ button: String) -> Bool {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: "取消")
        alert.addButton(withTitle: button)
        return alert.runModal() == .alertSecondButtonReturn
    }

    @objc private func applyAddress() {
        guard let core = CoreOrigin(address.stringValue) else {
            let alert = NSAlert()
            alert.messageText = "请输入有效 Core 地址，不带路径、账号、查询或片段。"
            alert.runModal()
            return
        }
        if core == origin { settings.close(); showWorkspace(); return }
        if web != nil && !confirm("切换 Core？", "将加载另一站点。原站点的登录和草稿保留在本机。", "切换") { return }
        UserDefaults.standard.set(core.url.absoluteString, forKey: preference)
        settings.close()
        connect(to: core)
    }

    private func connect(to core: CoreOrigin) {
        web?.stopLoading()
        web?.navigationDelegate = nil
        origin = core
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        let view = WKWebView(frame: window.contentView?.bounds ?? .zero, configuration: config)
        view.navigationDelegate = self
        view.uiDelegate = self
        web = view
        window.contentView = view
        window.title = "Berry Bot · \(core.url.absoluteString)"
        view.load(URLRequest(url: core.url))
        showWorkspace()
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        let allowed = webView === web && action.targetFrame != nil && origin?.allows(action.request.url) == true
        decisionHandler(allowed ? .allow : .cancel)
    }
    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void) {
        let allowed = webView === web && response.canShowMIMEType && origin?.allows(response.response.url) == true
        decisionHandler(allowed ? .allow : .cancel)
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard webView === web, (error as NSError).code != NSURLErrorCancelled else { return }
        window.title = "Berry Bot · 连接失败，请检查 Core 地址后按 ⌘R 重试"
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if webView === web, let origin { window.title = "Berry Bot · \(origin.url.absoluteString)" }
    }

    @objc private func registerDevice() {
        guard let core = CoreOrigin(address.stringValue) else { report.string = "请先填写有效的 Core 地址。"; return }
        let prompt = NSAlert()
        prompt.messageText = "登记本机设备"
        prompt.informativeText = "目标：\(core.url.absoluteString)\n输入该 Core 的设备令牌（CLI_API_TOKEN）。凭据仅保存到本机受限的 Agent 配置文件，不会交给网页。登记后仍需单独确认启动。"
        let field = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 26))
        prompt.accessoryView = field
        prompt.addButton(withTitle: "取消")
        prompt.addButton(withTitle: "保存设备配置")
        if prompt.runModal() == .alertSecondButtonReturn { performService(.register(core, field.stringValue)) }
        field.stringValue = ""
    }
    @objc private func status() { performService(.status) }
    @objc private func start() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url?.standardizedFileURL.resolvingSymlinksInPath(),
              confirm("启用本机服务并允许远程访问？", "已登记 Core 的授权用户可通过 AI Agent 在所选目录执行任务和修改文件。关闭窗口后服务继续运行，并在本用户登录时自动启动。停止服务可取消自动启动。\n\n\(url.path)", "允许并启动") else { return }
        performService(.start(url))
    }
    @objc private func stop() {
        guard confirm("停止本机 Berry Agent？", "本机所有运行中的任务和远程连接可能中断。关闭窗口无需停止服务。", "停止服务") else { return }
        performService(.stop)
    }
    @objc private func transfer() {
        guard confirm("将本机服务交接给桌面版？", "将由桌面版接管服务和更新管理权。请先核对服务状态及在途任务。", "确认交接") else { return }
        performService(.transfer)
    }
    @objc private func detach() {
        guard confirm("转回 Headless 独立管理？", "请先停止本机服务，核对在途任务和独立安装。交接后由 Headless 管理服务与更新。请确认交接结果后再移除桌面应用。", "已停止，确认转回") else { return }
        performService(.detach)
    }
    @objc private func reviewUpdate() {
        guard confirm("受理桌面更新请求？", "确认后将请求本机服务受理，并在浏览器打开 Berry Bot 的 GitHub Releases。受理不代表已更新，请自行核对版本并安装。", "确认受理并查看") else { return }
        performService(.reviewUpdate)
    }
    private func performService(_ action: ServiceAction) {
        guard controls.allSatisfy(\.isEnabled) else { return }
        controls.forEach { $0.isEnabled = false }
        report.string = "等待本机服务响应…"
        Task {
            let result = await Task.detached { DesktopService.run(action) }.value
            report.string = result.message
            if case .reviewUpdate = action, result.accepted {
                let releases = URL(string: "https://github.com/miuiadmin/berry-bot/releases")!
                report.string += "\n已受理请求，尚未安装更新。"
                if !NSWorkspace.shared.open(releases) { report.string += "\n请手动打开 \(releases.absoluteString)" }
            }
            controls.forEach { $0.isEnabled = true }
        }
    }
}
