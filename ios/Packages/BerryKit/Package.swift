// swift-tools-version: 6.0
import PackageDescription

// BerryUI (SwiftUI + swift-markdown + Highlightr) cannot build on Linux, but
// BerryProtocol and BerryClient are pure Foundation and are compile- and
// fixture-verified in a Linux container by `ios/scripts/linux-test.sh`.
// Package manifests are Swift evaluated on the build host, so `#if os(Linux)`
// is the supported way to drop the UI product/targets (and their third-party
// dependencies) from the Linux build while keeping one manifest.

var products: [Product] = [
    .library(name: "BerryProtocol", targets: ["BerryProtocol"]),
    .library(name: "BerryClient", targets: ["BerryClient"]),
]

var dependencies: [Package.Dependency] = []

var targets: [Target] = [
    // Pure protocol layer: wire models, chat pipeline, window logic.
    // Must stay Foundation-only so it can be verified against
    // shared/fixtures/** without any UI or transport concerns.
    .target(name: "BerryProtocol"),
    // Transport layer: APIClient, auth, SSE, stores (lands in M1).
    .target(name: "BerryClient", dependencies: ["BerryProtocol"]),
    .testTarget(name: "BerryProtocolTests", dependencies: ["BerryProtocol"]),
    // BerryProtocol is named directly by SSE tests (SyncEvent assertions).
    .testTarget(name: "BerryClientTests", dependencies: ["BerryClient", "BerryProtocol"]),
]

#if !os(Linux)
products.append(.library(name: "BerryUI", targets: ["BerryUI"]))
// `BerryCore` is an Apple-only target (not yet wired into the app's linked
// products until the XCFramework is added to the project). Keeping it out of
// `products` avoids linking the generated UniFFI symbols into targets that
// have not been given the native library yet; `swift build --target BerryCore`
// and `ios/scripts/core-ffi-smoke.sh` compile and exercise it.
dependencies += [
    // GFM parsing for the custom SwiftUI markdown renderer (BerryUI).
    // The org moved from `apple` to `swiftlang`; product name is `Markdown`.
    .package(url: "https://github.com/swiftlang/swift-markdown.git", from: "0.5.0"),
    // JavaScriptCore-backed highlight.js wrapper for code blocks. Kept
    // behind the `SyntaxHighlighting` protocol so it can be swapped out.
    .package(url: "https://github.com/raspu/Highlightr.git", from: "2.2.0"),
]
targets += [
    // Clang module for the generated UniFFI C header (module name matches
    // `#if canImport(berry_client_uniffiFFI)` in the generated Swift binding).
    .target(
        name: "berry_client_uniffiFFI",
        path: "Sources/berry_client_uniffiFFI",
        publicHeadersPath: "include"
    ),
    // Thin Swift wrapper over the Rust client core + W1-07 presenter contract
    // (`--target BerryCore`; generated binding files sync via
    // `ios/scripts/sync-uniffi-bindings.sh`).
    .target(
        name: "BerryCore",
        dependencies: ["BerryProtocol", "berry_client_uniffiFFI"],
        path: "Sources/BerryCore"
    ),
    // Rendering foundation: markdown renderer + pre-parse transforms,
    // code blocks with syntax highlighting, unified-diff view, theme.
    .target(
        name: "BerryUI",
        dependencies: [
            "BerryProtocol",
            .product(name: "Markdown", package: "swift-markdown"),
            .product(name: "Highlightr", package: "Highlightr"),
        ]
    ),
    .testTarget(name: "BerryUITests", dependencies: ["BerryUI"]),
]
#endif

let package = Package(
    name: "BerryKit",
    platforms: [
        // The app targets iOS 17+. macOS is declared so `swift test` can run
        // the package on macOS CI runners (the code is pure Foundation).
        .iOS(.v17),
        .macOS(.v14),
    ],
    products: products,
    dependencies: dependencies,
    targets: targets
)
