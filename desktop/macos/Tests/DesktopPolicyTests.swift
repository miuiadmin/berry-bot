// swiftc -parse-as-library desktop/macos/Sources/DesktopPolicy.swift desktop/macos/Tests/DesktopPolicyTests.swift -o /tmp/berry-policy && /tmp/berry-policy
import Foundation

@main
struct DesktopPolicyTests {
    private static func run(_ file: URL, _ arguments: [String]) throws {
        let child = Process()
        child.executableURL = file
        child.arguments = arguments
        try child.run()
        child.waitUntilExit()
        precondition(child.terminationReason == .exit && child.terminationStatus == 0, "\(arguments)")
    }

    private static func signedFixture(_ bundle: URL, _ helper: URL) throws {
        let fm = FileManager.default
        let executable = bundle.appendingPathComponent("Contents/MacOS/Probe")
        let resource = bundle.appendingPathComponent("Contents/Resources/fixture")
        try fm.createDirectory(at: executable.deletingLastPathComponent(), withIntermediateDirectories: true)
        try fm.createDirectory(at: resource.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("original".utf8).write(to: resource)
        let info = ["CFBundleIdentifier": "com.berry.bot.desktop", "CFBundleExecutable": "Probe", "CFBundlePackageType": "APPL"]
        try PropertyListEncoder().encode(info).write(to: bundle.appendingPathComponent("Contents/Info.plist"))
        try fm.copyItem(at: Bundle.main.executableURL!, to: executable)
        try fm.copyItem(at: executable, to: helper)
        let codesign = URL(fileURLWithPath: "/usr/bin/codesign")
        try run(codesign, ["--force", "--sign", "-", helper.path])
        try run(codesign, ["--force", "--sign", "-", bundle.path])
        #if BERRY_DESKTOP_ADHOC
        try run(executable, ["probe", "accepted"])
        #else
        try run(executable, ["probe", "blocked"])
        #endif
        try Data("modified".utf8).write(to: resource)
        try run(executable, ["probe", "blocked"])
        try Data("original".utf8).write(to: resource)
        try Data("unsigned".utf8).write(to: helper)
        try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)
        try run(executable, ["probe", "blocked"])
    }

    static func main() throws {
        if CommandLine.arguments.dropFirst().first == "probe" {
            let result = DesktopService.run(.register(CoreOrigin("https://test.invalid")!, "fixture"))
            if CommandLine.arguments.last == "accepted" {
                precondition(result.accepted && result.message.contains("private pipe verified"), result.message)
            } else { precondition(!result.accepted && result.message.contains("签名"), result.message) }
            return
        }
        if Array(CommandLine.arguments.dropFirst()) == ["desktop-service", "register"] {
            let payload = try JSONDecoder().decode([String: String].self, from: FileHandle.standardInput.readDataToEndOfFile())
            precondition(payload == ["url": "https://test.invalid/", "token": "fixture"])
            print("private pipe verified")
            return
        }
        precondition(ServiceAction.detach.arguments == ["detach"])
        precondition(ServiceAction.reviewUpdate.arguments == ["review-update"])
        for value in ["https://core.example", "http://localhost:8000/", "http://127.0.0.1:3000", "http://[::1]:3000"] {
            precondition(CoreOrigin(value) != nil, value)
        }
        for value in ["http://core.example", "http://localhost.example", "http://127.1", "http://127.0.0.1@evil.com",
                      "https://user:pass@core.example", "https://core.example/?token=123", "https://core.example/#jwt",
                      "https://core.example/path", "file:///Applications", "javascript:void(0)", "https://a:65536",
                      "https://a:0", "https://a\\@b", "https://bad%2Eexample", "https://0177.0.0.1", "https://0x7f000001"] {
            precondition(CoreOrigin(value) == nil, value)
        }
        let core = CoreOrigin(" HTTPS://Core.Example:443/ ")!
        precondition(core == CoreOrigin("https://core.example"))
        precondition(core.allows(URL(string: "https://core.example:443/sessions/123?q=x#item")))
        precondition(!core.allows(nil))
        for value in ["https://core.example.evil.com/", "https://core.example:3000", "http://core.example",
                      "https://user@core.example", "file:///etc/hosts", "berry://start", "javascript:alert(1)"] {
            precondition(!core.allows(URL(string: value)), value)
        }
        precondition(ServiceAction.register(core, "test-only").arguments == ["register"])
        precondition(ServiceAction.status.arguments == ["status"])
        precondition(ServiceAction.transfer.arguments == ["transfer"])
        precondition(ServiceAction.stop.arguments == ["stop"])
        precondition(ServiceAction.start(URL(fileURLWithPath: "/")).arguments == nil)
        precondition(ServiceAction.start(core.url).arguments == nil)
        let fm = FileManager.default
        let temp = fm.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent(UUID().uuidString)
        let bundle = temp.appendingPathComponent("Test.app")
        let helper = bundle.appendingPathComponent("Contents/Helpers/berry-bot")
        try fm.createDirectory(at: helper.deletingLastPathComponent(), withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: temp) }
        let directory = temp.appendingPathComponent("workspace ; $HOME --stop")
        try fm.createDirectory(at: directory, withIntermediateDirectories: false)
        precondition(ServiceAction.start(directory).arguments == ["start", "--workspace-root", directory.path])
        precondition(DesktopService.executable(in: bundle) == nil)
        precondition(fm.createFile(atPath: helper.path, contents: Data(), attributes: [.posixPermissions: 0o700]))
        precondition(DesktopService.executable(in: bundle) == helper)
        let other = temp.appendingPathComponent("other")
        try fm.moveItem(at: helper, to: other)
        try fm.createSymbolicLink(at: helper, withDestinationURL: other)
        precondition(DesktopService.executable(in: bundle) == nil)
        try fm.removeItem(at: helper)
        try signedFixture(bundle, helper)
        print("Desktop policy tests passed")
    }
}
