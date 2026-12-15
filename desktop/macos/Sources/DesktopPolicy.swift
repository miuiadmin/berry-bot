import Foundation
import Darwin
import Security

struct CoreOrigin: Equatable, Sendable {
    let url: URL

    init?(_ input: String) {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.contains(where: { $0.isWhitespace || $0.isNewline || "\\%".contains($0) }),
              var parts = URLComponents(string: text),
              let scheme = parts.scheme?.lowercased(), let host = parts.host?.lowercased(),
              !host.isEmpty, host.utf8.allSatisfy({ $0 < 128 }),
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.path.isEmpty || parts.path == "/", (1...65535).contains(parts.port ?? 443),
              scheme == "https" || (scheme == "http" && ["localhost", "127.0.0.1", "[::1]"].contains(host)) else { return nil }
        var ipv6 = in6_addr()
        if host.hasPrefix("[") {
            guard host.hasSuffix("]"), inet_pton(AF_INET6, String(host.dropFirst().dropLast()), &ipv6) == 1 else { return nil }
        } else {
            let labels = host.split(separator: ".", omittingEmptySubsequences: false)
            guard host.count <= 253, labels.allSatisfy({ label in
                (1...63).contains(label.count) && label.first != "-" && label.last != "-" &&
                    label.allSatisfy { $0.isLetter || $0.isNumber || $0 == "-" }
            }) else { return nil }
            // WebKit canonicalizes legacy numeric IPv4 forms differently from Foundation.
            if let last = labels.last, last.allSatisfy(\.isNumber) || last.hasPrefix("0x") {
                guard labels.count == 4, labels.allSatisfy({ UInt8($0).map(String.init) == String($0) }) else { return nil }
            }
        }
        parts.scheme = scheme
        parts.host = host
        if parts.port == (scheme == "https" ? 443 : 80) { parts.port = nil }
        parts.path = "/"
        guard let url = parts.url else { return nil }
        self.url = url
    }

    func allows(_ target: URL?) -> Bool {
        guard let target, target.user == nil, target.password == nil,
              target.scheme?.lowercased() == url.scheme, target.host?.lowercased() == url.host else { return false }
        let standard = url.scheme == "https" ? 443 : 80
        return (target.port ?? standard) == (url.port ?? standard)
    }
}

enum ServiceAction: Sendable {
    case status, start(URL), stop, transfer, detach, reviewUpdate, register(CoreOrigin, String)

    var arguments: [String]? {
        switch self {
        case .register: return ["register"]
        case .status: return ["status"]
        case .stop: return ["stop"]
        case .transfer: return ["transfer"]
        case .detach: return ["detach"]
        case .reviewUpdate: return ["review-update"]
        case .start(let directory):
            let path = directory.path
            guard directory.isFileURL, path.hasPrefix("/"), path != "/",
                  !path.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains),
                  directory.standardizedFileURL.resolvingSymlinksInPath().path == path else { return nil }
            return ["start", "--workspace-root", path]
        }
    }
}

struct VerifiedCode {
    private let identity: SecRequirement
    private let team: String?
    private let leaf: Data?

    private static func requirement(_ expression: String) -> SecRequirement? {
        var result: SecRequirement?
        guard SecRequirementCreateWithString(expression as CFString, [], &result) == errSecSuccess else { return nil }
        return result
    }

    private init?(_ location: URL, application: Bool) {
        var ref: SecStaticCode?
        let checks = SecCSFlags(rawValue: kSecCSStrictValidate | kSecCSCheckAllArchitectures | kSecCSCheckNestedCode)
        guard SecStaticCodeCreateWithPath(location as CFURL, [], &ref) == errSecSuccess, let ref,
              SecStaticCodeCheckValidity(ref, checks, nil) == errSecSuccess else { return nil }
        var result: CFDictionary?
        guard SecCodeCopySigningInformation(ref, SecCSFlags(rawValue: kSecCSSigningInformation), &result) == errSecSuccess,
              let info = result as? [String: Any], let hash = info[kSecCodeInfoUnique as String] as? Data, !hash.isEmpty,
              let flags = info[kSecCodeInfoFlags as String] as? UInt32,
              flags & SecCodeSignatureFlags.linkerSigned.rawValue == 0,
              let pin = Self.requirement("cdhash H\"\(hash.map { String(format: "%02x", $0) }.joined())\"") else { return nil }
        if application && info[kSecCodeInfoIdentifier as String] as? String != "com.berry.bot.desktop" { return nil }
        identity = pin
        team = info[kSecCodeInfoTeamIdentifier as String] as? String
        let certs = info[kSecCodeInfoCertificates as String] as? [SecCertificate]
        leaf = certs?.first.map { SecCertificateCopyData($0) as Data }
        #if BERRY_DESKTOP_ADHOC
        if flags & SecCodeSignatureFlags.adhoc.rawValue != 0 && team == nil && leaf == nil { return }
        #endif
        guard flags & SecCodeSignatureFlags.adhoc.rawValue == 0, team?.isEmpty == false, leaf != nil,
              let developerID = Self.requirement("anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"),
              SecStaticCodeCheckValidity(ref, SecCSFlags(rawValue: kSecCSCheckAllArchitectures), developerID) == errSecSuccess else { return nil }
    }

    static func service(in bundle: URL, helper: URL) -> VerifiedCode? {
        guard let app = VerifiedCode(bundle, application: true), let service = VerifiedCode(helper, application: false),
              app.team == service.team, app.leaf == service.leaf else { return nil }
        var current: SecCode?
        guard SecCodeCopySelf([], &current) == errSecSuccess, let current,
              SecCodeCheckValidity(current, [], app.identity) == errSecSuccess else { return nil }
        return service
    }

    // Recheck the live guest before releasing the pipe payload, not just its pre-launch path.
    func matches(pid: pid_t) -> Bool {
        var guest: SecCode?
        let attributes = [kSecGuestAttributePid as String: NSNumber(value: pid)] as CFDictionary
        guard pid > 0, SecCodeCopyGuestWithAttributes(nil, attributes, [], &guest) == errSecSuccess, let guest else { return false }
        return SecCodeCheckValidity(guest, [], identity) == errSecSuccess
    }
}

struct ServiceResult: Sendable {
    let message: String
    let accepted: Bool
    init(_ message: String, accepted: Bool = false) {
        self.message = message
        self.accepted = accepted
    }
}

enum DesktopService {
    static func executable(in bundle: URL) -> URL? {
        let file = bundle.resolvingSymlinksInPath().appendingPathComponent("Contents/Helpers/berry-bot")
        guard bundle.pathExtension == "app", file.resolvingSymlinksInPath() == file,
              (try? file.resourceValues(forKeys: [.isRegularFileKey]))?.isRegularFile == true,
              FileManager.default.isExecutableFile(atPath: file.path) else { return nil }
        return file
    }

    // Native controls only. No shell, WebKit messages, inherited secrets or terminal. Registration uses a private pipe.
    static func run(_ action: ServiceAction) -> ServiceResult {
        guard let file = executable(in: Bundle.main.bundleURL) else { return ServiceResult("未找到内置服务。仍可连接远端 Core。") }
        guard let arguments = action.arguments else { return ServiceResult("所选目录无效，请重新选择。") }
        let process = Process(), output = Pipe()
        process.executableURL = file
        process.arguments = ["desktop-service"] + arguments
        process.environment = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": NSHomeDirectory(), "USER": NSUserName()]
        let input = Pipe()
        var registration: Data?
        if case .register(let core, let token) = action {
            guard !token.isEmpty, token.utf8.count <= 2048,
                  let data = try? JSONEncoder().encode(["url": core.url.absoluteString, "token": token]) else { return ServiceResult("设备令牌长度无效") }
            registration = data
            process.standardInput = input
        } else { process.standardInput = FileHandle.nullDevice }
        process.standardOutput = output
        process.standardError = output
        guard let verified = VerifiedCode.service(in: Bundle.main.bundleURL, helper: file) else {
            return ServiceResult("应用或内置服务签名、归属校验失败，未执行操作。请重新安装完整应用。")
        }
        do {
            try process.run()
            if let registration {
                guard verified.matches(pid: process.processIdentifier) else {
                    try? input.fileHandleForWriting.close()
                    return ServiceResult("运行中的服务身份校验失败，未发送凭据。")
                }
                try input.fileHandleForWriting.write(contentsOf: registration)
                try input.fileHandleForWriting.close()
            }
            var data = Data()
            while let chunk = try output.fileHandleForReading.read(upToCount: 8192), !chunk.isEmpty {
                data.append(chunk.prefix(65536 - data.count))
            }
            process.waitUntilExit()
            let text = String(decoding: data, as: UTF8.self)
            let kind = process.terminationReason == .exit ? "退出码" : "终止信号"
            return ServiceResult("\(kind) \(process.terminationStatus)\n\(text)",
                                 accepted: process.terminationReason == .exit && process.terminationStatus == 0)
        } catch { return ServiceResult("服务操作结果未知，请查询状态。\n\(error.localizedDescription)") }
    }
}
