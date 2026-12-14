import Observation
import SwiftUI
import UIKit
import XCTest
@testable import BerryUI

@MainActor
final class TranscriptTypographyTests: XCTestCase {
    struct Row: Identifiable, Equatable {
        let id: String
        let text: String
    }

    @Observable @MainActor
    final class Driver {
        let rows = (0..<80).map {
            Row(id: String($0), text: "Message \($0) · 中英文阅读。" + String(repeating: "Dynamic Type keeps long answers readable. ", count: 3))
        }
        var weight: LegibilityWeight? = .regular
        var width: CGFloat = 390
        var version = 0
        @ObservationIgnored var layouts: [Int] = []
        @ObservationIgnored var typography: BerryTypography?
    }

    private struct Probe: UIViewRepresentable {
        let driver: Driver
        func makeUIView(context: Context) -> UIView { UIView() }
        func updateUIView(_ view: UIView, context: Context) {
            driver.typography = context.environment.berryTypography
        }
    }

    private struct TextRow: View {
        let row: Row
        @Environment(\.berryTypography) private var typography
        var body: some View {
            Text(row.text)
                .font(typography.bodyFont)
                .lineSpacing(typography.bodyLineSpacing)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private struct Harness: View {
        let driver: Driver
        var body: some View {
            AnchoredTranscriptList(items: driver.rows, historyVersion: driver.version, jumpToken: 0,
                                   historyControlID: "history", onViewport: { _ in },
                                   onLayout: { version, _ in driver.layouts.append(version) }) { row in
                AnyView(TextRow(row: row))
            }
            .overlay { Probe(driver: driver).frame(width: 0, height: 0) }
            .frame(width: driver.width, height: 700)
            .berryTypography()
            .environment(\.legibilityWeight, driver.weight)
        }
    }

    private func setDynamicTypeSize(_ size: DynamicTypeSize, in window: UIWindow) {
        // Match a system text-size change: a SwiftUI-only override does not
        // reliably reach the UIKit representable's environment on iOS 27.
        window.traitOverrides.preferredContentSizeCategory = UIContentSizeCategory(size)
    }

    private func host(_ driver: Driver, size: DynamicTypeSize = .large) throws -> (UIWindow, UICollectionView) {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        setDynamicTypeSize(size, in: window)
        let host = UIHostingController(rootView: Harness(driver: driver))
        window.rootViewController = host
        window.makeKeyAndVisible()
        host.view.layoutIfNeeded()
        func find(_ view: UIView) -> UICollectionView? {
            if let collection = view as? UICollectionView { return collection }
            return view.subviews.lazy.compactMap(find).first
        }
        return (window, try XCTUnwrap(find(host.view)))
    }

    private func settle(_ condition: () -> Bool = { true }, file: StaticString = #filePath, line: UInt = #line) async {
        for _ in 0..<100 {
            try? await Task.sleep(for: .milliseconds(20))
            if condition() {
                try? await Task.sleep(for: .milliseconds(160))
                return
            }
        }
        XCTFail("Typography layout did not settle", file: file, line: line)
    }

    private func browse(_ view: UICollectionView, index: Int) async throws -> UICollectionViewCell {
        view.delegate?.scrollViewWillBeginDragging?(view)
        view.scrollToItem(at: IndexPath(item: index, section: 0), at: .top, animated: false)
        await settle()
        view.contentOffset.y += 31
        view.layoutIfNeeded()
        await settle()
        return try XCTUnwrap(view.cellForItem(at: IndexPath(item: index, section: 0)))
    }

    private func diagnosticSample(anchorID: String, driver: Driver, view: UICollectionView,
                                  phase: String, elapsedMilliseconds: Int) -> [String: Any] {
        let layoutSnapshot = (view.collectionViewLayout as? TranscriptLayout)?
            .diagnosticSnapshot(anchorID: anchorID, in: view) ?? ["layout": "not TranscriptLayout"]
        let visibleRows = view.indexPathsForVisibleItems.sorted().map { indexPath -> [String: Any] in
            let frame = view.cellForItem(at: indexPath)?.frame ?? .zero
            return [
                "id": String(indexPath.item),
                "item": indexPath.item,
                "frame": [Double(frame.minX), Double(frame.minY), Double(frame.width), Double(frame.height)],
            ]
        }
        return [
            "phase": phase,
            "elapsedMilliseconds": elapsedMilliseconds,
            "dynamicTypeSize": view.traitCollection.preferredContentSizeCategory.rawValue,
            "bodySize": (driver.typography.map { Double($0.bodySize) } as Any?) ?? NSNull(),
            "layoutVersions": Array(driver.layouts.suffix(12)),
            "visibleRows": visibleRows,
            "layout": layoutSnapshot,
        ]
    }

    private func elapsedMilliseconds(since start: TimeInterval) -> Int {
        Int(((ProcessInfo.processInfo.systemUptime - start) * 1_000).rounded())
    }

    private func attachDiagnosticTrace(_ samples: [[String: Any]], anchorID: String,
                                       expectedOffset: CGFloat) {
        let record: [String: Any] = [
            "anchorID": anchorID,
            "expectedAnchorOffset": Double(expectedOffset),
            "device": UIDevice.current.name,
            "systemVersion": UIDevice.current.systemVersion,
            "processVersion": ProcessInfo.processInfo.operatingSystemVersionString,
            "samples": samples,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: record, options: [.sortedKeys, .prettyPrinted]) else {
            return
        }
        print("BERRY_TRANSCRIPT_DIAGNOSTIC \(String(decoding: data, as: UTF8.self))")
        let attachment = XCTAttachment(data: data, uniformTypeIdentifier: "public.json")
        attachment.name = "growing-text-deep-offset-diagnostics"
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func testEqualItemsResizeAtLargeTextAndKeepTheHistoryAnchor() async throws {
        let driver = Driver()
        let (window, view) = try host(driver)
        defer { window.isHidden = true }
        await settle { driver.layouts.contains(0) }
        XCTAssertEqual(try XCTUnwrap(driver.typography).bodySize, 16, accuracy: 0.01)
        let farHeight = try await browse(view, index: 60).frame.height
        let cell = try await browse(view, index: 25)
        let oldHeight = cell.frame.height
        let offset = cell.frame.minY - view.contentOffset.y
        let indexPath = IndexPath(item: 25, section: 0)
        setDynamicTypeSize(.xxxLarge, in: window)
        await settle {
            (driver.typography?.bodySize ?? 0) > 16
                && (view.cellForItem(at: indexPath)?.frame.height ?? 0) > oldHeight
        }
        let resized = try XCTUnwrap(view.cellForItem(at: indexPath))
        XCTAssertEqual(resized.frame.minY - view.contentOffset.y, offset, accuracy: 1)
        let typography = try XCTUnwrap(driver.typography)
        XCTAssertEqual(typography.inlineCodeSize / typography.bodySize, 15 / 16, accuracy: 0.001)
        let recycled = try await browse(view, index: 60)
        XCTAssertGreaterThan(recycled.frame.height, farHeight)
    }

    func testMaximumAccessibilitySizeAndBoldTextPreserveBottomFollowing() async throws {
        let driver = Driver()
        let (window, view) = try host(driver)
        defer { window.isHidden = true }
        await settle { driver.layouts.contains(0) }
        let indexPath = IndexPath(item: 79, section: 0)
        setDynamicTypeSize(.accessibility5, in: window)
        driver.weight = .bold
        await settle {
            (driver.typography?.bodySize ?? 0) > 40 && driver.typography?.boldText == true
                && (view.cellForItem(at: indexPath)?.frame.height ?? 0) > 500
        }
        XCTAssertEqual(view.contentOffset.y, view.contentSize.height - view.bounds.height, accuracy: 1)
        let tallHeight = try XCTUnwrap(view.cellForItem(at: indexPath)).frame.height
        XCTAssertGreaterThan(tallHeight, 500)
        setDynamicTypeSize(.large, in: window)
        await settle {
            guard let height = view.cellForItem(at: indexPath)?.frame.height else { return false }
            return driver.typography?.bodySize == 16 && height < tallHeight
        }
        XCTAssertEqual(view.contentOffset.y, view.contentSize.height - view.bounds.height, accuracy: 1)
    }

    func testShrinkingTextClampsAnOffsetBeyondTheNewRowHeight() async throws {
        let driver = Driver()
        let (window, view) = try host(driver, size: .accessibility5)
        defer { window.isHidden = true }
        await settle { driver.layouts.contains(0) }
        let cell = try await browse(view, index: 25)
        // Keep the reading point inside row 25 on both phone and tablet, but
        // far enough in that shrinking past it must clamp the reading anchor.
        let deepOffset = min(400, cell.frame.height / 2)
        XCTAssertGreaterThan(deepOffset, 100)
        let indexPath = IndexPath(item: 25, section: 0)
        view.contentOffset.y = cell.frame.minY + deepOffset
        view.layoutIfNeeded()
        await settle()
        let anchor = try XCTUnwrap(view.cellForItem(at: indexPath))
        XCTAssertEqual(view.contentOffset.y - anchor.frame.minY, deepOffset, accuracy: 1)
        setDynamicTypeSize(.large, in: window)
        await settle {
            guard let height = view.cellForItem(at: indexPath)?.frame.height else { return false }
            return driver.typography?.bodySize == 16 && height < deepOffset
        }
        let resized = try XCTUnwrap(view.cellForItem(at: indexPath))
        XCTAssertLessThan(resized.frame.height, deepOffset)
        XCTAssertEqual(resized.frame.maxY - view.contentOffset.y, 1, accuracy: 1)
    }

    func testGrowingTextDoesNotClampADeepOffsetToAnUnmeasuredEstimate() async throws {
        let driver = Driver()
        let (window, view) = try host(driver, size: .accessibility3)
        defer { window.isHidden = true }
        await settle { driver.layouts.contains(0) }
        let cell = try await browse(view, index: 25)
        // Keep the anchor inside this measured row on iPad as well as iPhone.
        // A fixed 350pt can already be in the next row with tablet metrics.
        let deepOffset = min(350, cell.frame.height / 2)
        XCTAssertGreaterThan(deepOffset, 100, "Exercise an offset beyond the unmeasured height estimate")
        view.contentOffset.y = cell.frame.minY + deepOffset
        view.layoutIfNeeded()
        await settle()

        let anchorID = "25"
        var diagnostics: [[String: Any]] = []
        diagnostics.append(diagnosticSample(anchorID: anchorID, driver: driver, view: view,
                                            phase: "before-typography-change", elapsedMilliseconds: 0))
        defer {
            attachDiagnosticTrace(diagnostics, anchorID: anchorID, expectedOffset: deepOffset)
        }

        let previousSize = try XCTUnwrap(driver.typography).bodySize
        let elapsedStart = ProcessInfo.processInfo.systemUptime
        setDynamicTypeSize(.accessibility5, in: window)
        var observedTypographyChange = false
        for _ in 0..<100 {
            try? await Task.sleep(for: .milliseconds(20))
            diagnostics.append(diagnosticSample(
                anchorID: anchorID, driver: driver, view: view, phase: "wait-for-typography",
                elapsedMilliseconds: elapsedMilliseconds(since: elapsedStart)
            ))
            if (driver.typography?.bodySize ?? 0) > previousSize {
                observedTypographyChange = true
                break
            }
        }
        XCTAssertTrue(observedTypographyChange, "Typography did not update within the existing 2-second bound")

        // Preserve the original assertion timing while sampling the 160 ms settle window.
        for _ in 0..<8 {
            try? await Task.sleep(for: .milliseconds(20))
            diagnostics.append(diagnosticSample(
                anchorID: anchorID, driver: driver, view: view, phase: "settle-before-assertion",
                elapsedMilliseconds: elapsedMilliseconds(since: elapsedStart)
            ))
        }
        let grown = try XCTUnwrap(view.cellForItem(at: IndexPath(item: 25, section: 0)))
        let assertionOffset = view.contentOffset.y - grown.frame.minY
        diagnostics.append(diagnosticSample(
            anchorID: anchorID, driver: driver, view: view, phase: "assertion",
            elapsedMilliseconds: elapsedMilliseconds(since: elapsedStart)
        ))

        // This is diagnostic observation only. It does not delay or repair layout.
        for _ in 0..<100 {
            try? await Task.sleep(for: .milliseconds(20))
            diagnostics.append(diagnosticSample(
                anchorID: anchorID, driver: driver, view: view, phase: "post-assertion",
                elapsedMilliseconds: elapsedMilliseconds(since: elapsedStart)
            ))
        }

        XCTAssertEqual(assertionOffset, deepOffset, accuracy: 1)
    }

    func testReadingWidthAndBoldTextChangesKeepHistoryInPlace() async throws {
        let driver = Driver()
        let (window, view) = try host(driver)
        defer { window.isHidden = true }
        await settle { driver.layouts.contains(0) }
        let indexPath = IndexPath(item: 25, section: 0)
        let measured = try await browse(view, index: indexPath.item)
        // `scrollToItem` can initially position against estimated heights. Set
        // the reading point in the now measured row, not 31pt from an old
        // estimate that can leave the preceding row at the top on iPad.
        let offset: CGFloat = -31
        func top() -> CGFloat { view.contentOffset.y + view.adjustedContentInset.top }
        view.setContentOffset(CGPoint(x: view.contentOffset.x,
                                     y: measured.frame.minY - offset - view.adjustedContentInset.top), animated: false)
        view.layoutIfNeeded()
        await settle {
            guard let frame = view.cellForItem(at: indexPath)?.frame else { return false }
            return abs(frame.minY - top() - offset) < 1 && top() < frame.maxY
        }
        let initialFrame = try XCTUnwrap(view.cellForItem(at: indexPath)).frame
        XCTAssertEqual(initialFrame.minY - top(), offset, accuracy: 1)
        for width: CGFloat in [1024, 768, 507, 320] {
            driver.width = width
            await settle {
                guard let frame = view.cellForItem(at: indexPath)?.frame else { return false }
                return abs(view.bounds.width - width) < 1
                    && abs(frame.width - BerryReadingLayout.contentWidth(in: width)) < 1
                    && abs(frame.midX - width / 2) < 1
                    && abs(frame.minY - top() - offset) < 1
            }
            let frame = try XCTUnwrap(view.cellForItem(at: indexPath)).frame
            XCTAssertEqual(frame.width, BerryReadingLayout.contentWidth(in: width), accuracy: 1)
            XCTAssertEqual(frame.midX, width / 2, accuracy: 1)
            XCTAssertEqual(frame.minY - top(), offset, accuracy: 1)
        }
        driver.weight = .bold
        await settle { driver.typography?.boldText == true }
        let frame = try XCTUnwrap(view.cellForItem(at: indexPath)).frame
        XCTAssertEqual(frame.minY - top(), offset, accuracy: 1)
    }
}
