// swift-tools-version:5.9
import PackageDescription

// Berry Next — iOS 薄前端壳（SwiftUI），业务逻辑全部在 Rust Berry Core
// （berry-client-core），经 UniFFI 生成的 Swift 绑定（`BerryClientFfi`）调用。
//
// Targets:
//   * berry_client_uniffiFFI — 生成头文件 + modulemap（模块名与生成 Swift 的
//     `#if canImport(berry_client_uniffiFFI)` 一致；SwiftPM 用 include/module.modulemap）。
//   * BerryCore — Sources/BerryCore/Generated/berry_client_uniffi.swift（生成物，勿手改）
//                 + BerryCoreClient / BerryModels（薄包装与 JSON 模型）。
//   * BerryApp  — SwiftUI 薄壳（@main、登录、会话列表、聊天、终端占位）。
//
// 原生静态库 `libberry_client_uniffi.a` 不随源码提交：按 triple 编译后由宿主 App
// target 链接（xcframework，或构建时传 `-Xlinker -L<dir> -Xlinker -lberry_client_uniffi`）。
// 步骤见 README.md。
let package = Package(
    name: "BerryNext",
    platforms: [
        .iOS(.v16),
    ],
    products: [
        .library(name: "BerryCore", targets: ["BerryCore"]),
        .library(name: "BerryApp", targets: ["BerryApp"]),
    ],
    targets: [
        // C header + module map. Target name == Clang module name == `berry_client_uniffiFFI`.
        .target(
            name: "berry_client_uniffiFFI",
            path: "Sources/berry_client_uniffiFFI",
            publicHeadersPath: "include"
        ),
        .target(
            name: "BerryCore",
            dependencies: ["berry_client_uniffiFFI"],
            path: "Sources/BerryCore",
            // Reference copies of the generated header + modulemap live in Generated/ for
            // sync diffing; the real Clang module comes from the target above.
            exclude: [
                "Generated/berry_client_uniffiFFI.h",
                "Generated/berry_client_uniffiFFI.modulemap",
            ]
        ),
        .target(
            name: "BerryApp",
            dependencies: ["BerryCore"],
            path: "Sources/BerryApp"
        ),
    ]
)
