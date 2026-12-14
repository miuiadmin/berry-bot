import Foundation
import BerryProtocol
import Testing

/// The model-catalog sentences in the app's four languages (the package's
/// English, which is also the key of `Localizable.xcstrings`, and its ja /
/// ru / zh-Hans entries), pinned to the web's own
/// (`web/src/lib/locales/<locale>.ts`): the Android `ModelCatalogStringsTest`
/// twin. A sentence missing from a language, or one that drifted from the
/// web's wording, is red here. The web's locale files are read from the
/// checkout this test runs in; without them (a package checked out alone)
/// the comparisons are skipped, the presence checks are not.
/// A file the tests read: absent (a package staged alone, as in the Linux
/// container), present but unreadable (said loudly), or read.
private enum Source<Value> {
    case missing
    case failed(String)
    case ready(Value)
}

extension Source: Sendable where Value: Sendable {}

@Suite("Model catalog sentences are the web's")
struct WebModelCatalogStringsTests {
    /// iOS language tag → web locale file.
    private static let webLocaleOf = ["en": "en", "zh-Hans": "zh-CN", "ja": "ja", "ru": "ru"]

    /// The app's sentences beside the web's keys, for the sentences both
    /// have: why a model cannot be used where the session runs.
    private static let shared: [(ios: String, web: String)] = [
        (ModelCatalogText.badKey, "modelCatalog.reason.badKey"),
        (ModelCatalogText.unreachable, "modelCatalog.reason.unreachable"),
        (ModelCatalogText.unavailable, "modelCatalog.reason.unavailable"),
        (ModelCatalogText.machineOffline, "modelCatalog.reason.machineOffline"),
        (ModelCatalogText.machineOldRunner, "modelCatalog.reason.machineOldRunner"),
        (ModelCatalogText.modelMissing, "modelCatalog.reason.modelMissing"),
        (ModelCatalogText.catalogUnavailable, "modelCatalog.reason.catalogUnavailable"),
        (ModelCatalogText.startedBeforeCatalog, "modelCatalog.reason.startedBeforeCatalog"),
        (ModelCatalogText.startedLocally, "modelCatalog.reason.startedLocally"),
        // … and the two notices the chat screen makes of the hub's records.
        (ModelNoticeText.fallbackTitle, "modelCatalog.fallback.title"),
        (ModelNoticeText.fallbackBody, "modelCatalog.fallback.body"),
        (ModelNoticeText.modelOnGateway, "modelCatalog.fallback.modelOnGateway"),
        (ModelNoticeText.machineDefault, "modelCatalog.fallback.machineDefault"),
        (ModelNoticeText.planStaleTitle, "modelCatalog.planStale.title"),
        (ModelNoticeText.planStaleBody, "modelCatalog.planStale.body"),
        (ModelNoticeText.planStaleGatewayChanged, "modelCatalog.planStale.reason.gateway-changed"),
        (ModelNoticeText.planStalePushFailed, "modelCatalog.planStale.reason.push-failed"),
        // … and what the create form says while the chosen model cannot be used.
        (NewSessionCatalogs.modelOutOfReach, "newSession.model.outOfReach"),
    ]

    /// A sentence the web may not have written in every language yet:
    /// compared only where the web has it.
    private static let whereTheWebHasIt: [(ios: String, web: String)] = [
        (ModelCatalogText.noLongerListed, "newSession.claudeModel.notListed"),
    ]

    /// The web keys whose sentence must be known here by name: a sentence
    /// the web adds is noticed even before it is mapped.
    private static let webKeyPrefixes = [
        "modelCatalog.reason.", "modelCatalog.fallback.", "modelCatalog.planStale.",
    ]

    // MARK: - Where the files are

    /// Repo root resolved from this file's own location:
    /// `ios/Packages/BerryKit/Tests/BerryClientTests/…` → package root → `../../..`.
    private static func repoRoot() -> URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // Tests/BerryClientTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // package root: ios/Packages/BerryKit
            .appendingPathComponent("../../..")
            .standardizedFileURL
    }

    private static func read<Value>(_ relativePath: String, _ body: (Data) throws -> Value) -> Source<Value> {
        let url = repoRoot().appendingPathComponent(relativePath)
        guard FileManager.default.fileExists(atPath: url.path) else { return .missing }
        do {
            return .ready(try body(Data(contentsOf: url)))
        } catch {
            return .failed("\(relativePath): \(error)")
        }
    }

    /// Runs `body` on a source that is there; an unreadable file is an issue.
    private static func use<Value>(_ source: Source<Value>, _ body: (Value) throws -> Void) throws {
        switch source {
        case .missing: break
        case .failed(let why): Issue.record("could not read \(why)")
        case .ready(let value): try body(value)
        }
    }

    /// key → value of each web locale file that is in the checkout.
    private static let webSentences: [String: Source<[String: String]>] = {
        var result: [String: Source<[String: String]>] = [:]
        for locale in Set(webLocaleOf.values) {
            result[locale] = read("web/src/lib/locales/\(locale).ts") { data in
                let text = try #require(String(data: data, encoding: .utf8))
            var sentences: [String: String] = [:]
            for rawLine in text.split(separator: "\n", omittingEmptySubsequences: false) {
                var line = Substring(rawLine).drop(while: \.isWhitespace)
                guard line.first == "'" else { continue }
                line.removeFirst()
                guard let keyEnd = line.firstIndex(of: "'") else { continue }
                let key = String(line[..<keyEnd])
                line = line[line.index(after: keyEnd)...]
                guard line.first == ":" else { continue }
                line = line.dropFirst().drop(while: \.isWhitespace)
                guard let value = readStringLiteral(&line) else { continue }
                sentences[key] = value
            }
            return sentences
            }
        }
        return result
    }()

    /// A quoted string literal at the start of `line` (a backslash escapes
    /// the next character); the line is consumed up to its end.
    private static func readStringLiteral(_ line: inout Substring) -> String? {
        guard let quote = line.first, quote == "'" || quote == "\"" else { return nil }
        line.removeFirst()
        var value = ""
        while let character = line.first {
            line.removeFirst()
            if character == "\\" {
                guard let escaped = line.first else { return nil }
                line.removeFirst()
                value.append(escaped)
            } else if character == quote {
                return value
            } else {
                value.append(character)
            }
        }
        return nil // unterminated
    }

    private static func web(_ locale: String) -> Source<[String: String]> {
        webSentences[locale] ?? .missing
    }

    /// `Localizable.xcstrings` as key → language → value. A localization
    /// without a plain `stringUnit` (a plural variation) has no value here.
    private static let catalog: Source<[String: [String: String]]> = read("ios/Berry/Resources/Localizable.xcstrings") { data in
        struct Catalog: Decodable {
            struct Entry: Decodable {
                struct Unit: Decodable {
                    let value: String
                }
                struct Language: Decodable {
                    let stringUnit: Unit?
                }
                let localizations: [String: Language]?
            }
            let strings: [String: Entry]
        }
        let decoded = try JSONDecoder().decode(Catalog.self, from: data)
        var result: [String: [String: String]] = [:]
        for (key, entry) in decoded.strings {
            result[key] = (entry.localizations ?? [:]).compactMapValues { $0.stringUnit?.value }
        }
        return result
    }

    // MARK: - Placeholders

    /// The web writes `{name}`; the app's English writes `%@` in the same
    /// order, and a translation may number them (`%2$@`) where its order
    /// differs. An app sentence is read back as the web's `{name}`s, by the
    /// order they have in the web's English sentence.
    private static func placeholderNames(of english: String) -> [String] {
        var names: [String] = []
        var rest = Substring(english)
        while let open = rest.firstIndex(of: "{"), let close = rest[open...].firstIndex(of: "}") {
            names.append(String(rest[rest.index(after: open)..<close]))
            rest = rest[rest.index(after: close)...]
        }
        return names
    }

    private static func named(_ value: String, english: String) -> String {
        let names = placeholderNames(of: english)
        var rest = Substring(value)
        var result = ""
        var next = 0
        func name(_ position: Int) -> String {
            position < names.count ? "{\(names[position])}" : "{?\(position + 1)}"
        }
        while let percent = rest.firstIndex(of: "%") {
            result += rest[..<percent]
            rest = rest[percent...]
            let digits = rest.dropFirst().prefix(while: \.isNumber)
            if !digits.isEmpty, rest.dropFirst(1 + digits.count).hasPrefix("$@") {
                result += name((Int(digits) ?? 0) - 1)
                rest = rest.dropFirst(1 + digits.count + 2)
            } else if rest.hasPrefix("%@") {
                result += name(next)
                next += 1
                rest = rest.dropFirst(2)
            } else {
                result.append("%")
                rest = rest.dropFirst()
            }
        }
        return result + rest
    }

    // MARK: - Tests

    /// In the full checkout the files are there and they read: a path that
    /// moved, or a file that no longer parses, is red here and not a skip.
    @Test func theFilesOfTheFullCheckoutAreRead() throws {
        guard FileManager.default.fileExists(atPath: Self.repoRoot().appendingPathComponent("ios/Berry.xcodeproj").path) else {
            return // a package staged alone (the Linux container): nothing to compare with
        }
        try Self.use(Self.catalog) { catalog in
            #expect(catalog.count > 700, "Localizable.xcstrings read \(catalog.count) entries")
        }
        for locale in Set(Self.webLocaleOf.values) {
            try Self.use(Self.web(locale)) { sentences in
                #expect(sentences.count > 100, "\(locale).ts read \(sentences.count) sentences")
            }
        }
    }

    @Test func everySentenceIsInTheCatalogInAllFourLanguages() throws {
        try Self.use(Self.catalog) { catalog in
            for pair in Self.shared + Self.whereTheWebHasIt {
                // The English is the key itself; the other three are entries.
                try #require(catalog[pair.ios] != nil, "\(pair.ios.debugDescription) is not in Localizable.xcstrings")
                for language in Self.webLocaleOf.keys where language != "en" {
                    #expect(catalog[pair.ios]?[language]?.isEmpty == false, "\(pair.ios.debugDescription) is missing in \(language)")
                }
            }
        }
    }

    @Test(arguments: Set(webLocaleOf.values).sorted())
    func theSentencesAreTheWebsWords(locale: String) throws {
        let language = Self.webLocaleOf.first { $0.value == locale }?.key ?? locale
        try Self.use(Self.catalog) { catalog in
            try Self.use(Self.web("en")) { webEnglish in
                try Self.use(Self.web(locale)) { webLocale in
                    for pair in Self.shared + Self.whereTheWebHasIt {
                        guard let webValue = webLocale[pair.web] else {
                            // Only a sentence the web may not have written everywhere yet may be missing.
                            #expect(Self.whereTheWebHasIt.contains { $0.web == pair.web }, "the web's \(locale).ts has no \(pair.web)")
                            continue
                        }
                        let english = try #require(webEnglish[pair.web], "the web's en.ts has no \(pair.web)")
                        let appValue = language == "en"
                            ? pair.ios
                            : try #require(catalog[pair.ios]?[language], "\(pair.ios.debugDescription) has no \(language)")
                        #expect(Self.named(appValue, english: english) == webValue,
                                "\(pair.web) differs in \(language):\n  app: \(appValue)\n  web: \(webValue)")
                    }
                }
            }
        }
    }

    @Test func everySentenceTheWebWritesForTheseKeysIsKnownHere() throws {
        try Self.use(Self.web("en")) { webEnglish in
            let known = Set((Self.shared + Self.whereTheWebHasIt).map(\.web))
            for key in webEnglish.keys where Self.webKeyPrefixes.contains(where: { key.hasPrefix($0) }) {
                #expect(known.contains(key), "the web has \(key); iOS has no sentence for it yet")
            }
        }
    }
}
