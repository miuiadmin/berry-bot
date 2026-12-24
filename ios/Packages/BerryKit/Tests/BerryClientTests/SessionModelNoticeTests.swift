import Foundation
import BerryClient
import BerryProtocol
import Testing

/// The two records the hub writes on a session's metadata when the model it
/// runs on is not what the list says — a fallback to another model, a stale
/// plan — and the notices the chat screen makes of them (web
/// `ModelFallbackNotice`). Every gateway, machine and model name here is
/// made up.
@Suite("Session model notices")
struct SessionModelNoticeTests {
    /// A dsh session whose model is on a gateway that is not mounted on the
    /// machine any more, reopened while the machine holding that gateway's
    /// key is away: started on the machine's own default model, which the
    /// record says by leaving `to` empty.
    private let backToTheMachineDefault = SessionMetadata(
        path: "/repo", host: "box", flavor: "dsh",
        modelFallback: SessionModelFallback(
            from: #"["berry-bbbbbbbb","b-second"]"#, fromSourceId: "src_bbbbbbbb",
            to: "", toSourceId: "src_aaaaaaaa", at: 1_700_000_000_000, reasonCode: "machine-offline"
        )
    )

    private func gatewayName(_ sourceId: String) -> String? {
        ["src_aaaaaaaa": "Home gateway", "src_bbbbbbbb": "Work gateway"][sourceId]
    }

    @Test func decodesBothRecordsAndReadsAbsentAndClearedAsNone() throws {
        let metadata = try BerryJSON.decoder.decode(SessionMetadata.self, from: Data(#"""
        {"path":"/repo","host":"box","flavor":"claude",
         "modelFallback":{"from":"opus","fromSourceId":"src_aaaaaaaa","to":"sonnet","toSourceId":null,
                          "at":1700000000000,"reasonCode":"no-key"},
         "modelPlanStale":{"reasonCode":"gateway-changed","at":1700000000005}}
        """#.utf8))
        #expect(metadata.modelFallback == SessionModelFallback(
            from: "opus", fromSourceId: "src_aaaaaaaa", to: "sonnet", toSourceId: nil,
            at: 1_700_000_000_000, reasonCode: "no-key"
        ))
        #expect(metadata.modelPlanStale == SessionModelPlanStale(reasonCode: "gateway-changed", at: 1_700_000_000_005))
        // An older hub: absent. A resolved record: the hub writes `null`.
        let plain = try BerryJSON.decoder.decode(
            SessionMetadata.self, from: Data(#"{"path":"/repo","host":"box"}"#.utf8)
        )
        #expect(plain.modelFallback == nil && plain.modelPlanStale == nil)
        let cleared = try BerryJSON.decoder.decode(
            SessionMetadata.self,
            from: Data(#"{"path":"/repo","host":"box","modelFallback":null,"modelPlanStale":null}"#.utf8)
        )
        #expect(cleared.modelFallback == nil && cleared.modelPlanStale == nil)
    }

    @Test func aModelIsNamedNotShownAsItsStoredValue() {
        // dsh stores a `[route, model]` pair; a Claude session sits on the
        // catalog's `src_…:model` until its process claims it.
        #expect(AgentModelCatalog.parseDshModelValue(#"["berry-bbbbbbbb","b-second"]"#)?.modelId == "b-second")
        #expect(AgentModelCatalog.parseDshModelValue(#"["berry-bbbbbbbb","b-second"]"#)?.route == "berry-bbbbbbbb")
        #expect(AgentModelCatalog.parseDshModelValue(#"["berry-bbbbbbbb","b-second","extra"]"#) == nil)
        #expect(AgentModelCatalog.parseDshModelValue(#"["berry-bbbbbbbb",42]"#) == nil)
        #expect(AgentModelCatalog.parseDshModelValue(#"["berry-bbbbbbbb",""]"#) == nil)
        #expect(AgentModelCatalog.parseDshModelValue("opus") == nil)
        #expect(SessionModelNotices.modelName(#"["berry-bbbbbbbb","b-second"]"#) == "b-second")
        #expect(SessionModelNotices.modelName("src_aaaaaaaa:a-big[1m]") == "a-big[1m]")
        #expect(SessionModelNotices.modelName("opus") == "opus")
        #expect(SessionModelNotices.modelName("") == "")
    }

    @Test func theFallbackNoticeSaysWhatItRunsOnWhatWasPlannedAndWhy() {
        let notice = SessionModelNotices.notices(
            metadata: backToTheMachineDefault, gatewayName: gatewayName
        ).first
        #expect(notice?.kind == .fallback)
        // The planned model as a model, with its gateway; the reason in the
        // pickers' words; what it runs on in words, not blank.
        #expect(notice?.rendered().title == "Running on another model than planned")
        #expect(notice?.rendered().body
            == "This is running on the machine's own default model; planned was b-second on Work gateway (That machine is offline).")
    }

    @Test func aGatewayTheScreenDoesNotKnowStaysUnnamed() {
        let notice = SessionModelNotices.notices(metadata: backToTheMachineDefault).first
        #expect(notice?.rendered().body
            == "This is running on the machine's own default model; planned was b-second (That machine is offline).")
    }

    @Test func aRecordedModelIsSaidWithItsGateway() {
        let metadata = SessionMetadata(
            path: "/repo", host: "box", flavor: "claude",
            modelFallback: SessionModelFallback(
                from: "opus", fromSourceId: "src_bbbbbbbb",
                to: "src_aaaaaaaa:glm-5.4", toSourceId: "src_aaaaaaaa", at: 5, reasonCode: "no-key"
            )
        )
        #expect(SessionModelNotices.notices(metadata: metadata, gatewayName: gatewayName).first?.rendered().body
            == "This is running on glm-5.4 on Home gateway; planned was opus on Work gateway (This machine can't use it).")
    }

    @Test func theStalePlanNoticeSaysWhyAndToReopen() {
        // The two codes the hub writes, and a code it may add: shown as it is.
        let reasons = [
            "gateway-changed": "its gateway moved or was removed, or the list was switched off",
            "push-failed": "its process refused the new setup",
            "made-up-code": "made-up-code",
        ]
        for (code, reason) in reasons {
            let metadata = SessionMetadata(
                path: "/repo", host: "box", flavor: "claude",
                modelPlanStale: SessionModelPlanStale(reasonCode: code, at: 5)
            )
            let notice = SessionModelNotices.notices(metadata: metadata).first
            #expect(notice?.kind == .planStale)
            #expect(notice?.rendered().title == "The model list changed; reopen to pick it up")
            #expect(notice?.rendered().body
                == "This session still runs on what the list said before the change, because the change could not be handed to its process (\(reason)). Reopen it once and it runs on the list as it is now.")
        }
    }

    @Test func bothRecordsGiveTwoNoticesStaleFirstAndClearedOnesNone() {
        let metadata = SessionMetadata(
            path: "/repo", host: "box", flavor: "claude",
            modelFallback: SessionModelFallback(from: "opus", to: "sonnet", at: 1, reasonCode: "no-key"),
            modelPlanStale: SessionModelPlanStale(reasonCode: "gateway-changed", at: 5)
        )
        #expect(SessionModelNotices.notices(metadata: metadata).map(\.kind) == [.planStale, .fallback])
        #expect(SessionModelNotices.notices(metadata: SessionMetadata(path: "/repo", host: "box")).isEmpty)
        #expect(SessionModelNotices.notices(metadata: nil).isEmpty)
    }

    @Test func aNoticeIsTheSameOneWhileTheRecordIsAndAnotherWhenItChanges() {
        func identity(_ fallback: SessionModelFallback, gatewayName: (String) -> String? = { _ in nil }) -> String? {
            SessionModelNotices.notices(
                metadata: SessionMetadata(path: "/repo", host: "box", modelFallback: fallback),
                gatewayName: gatewayName
            ).first?.identity
        }
        let record = SessionModelFallback(
            from: "opus", fromSourceId: "src_aaaaaaaa", to: "sonnet", toSourceId: "src_aaaaaaaa",
            at: 1, reasonCode: "no-key"
        )
        let same = identity(record)
        #expect(same == identity(record))
        // Another time, another reason, another model: another notice.
        #expect(same != identity(SessionModelFallback(
            from: "opus", fromSourceId: "src_aaaaaaaa", to: "sonnet", toSourceId: "src_aaaaaaaa", at: 2, reasonCode: "no-key"
        )))
        #expect(same != identity(SessionModelFallback(
            from: "opus", fromSourceId: "src_aaaaaaaa", to: "sonnet", toSourceId: "src_aaaaaaaa", at: 1, reasonCode: "machine-offline"
        )))
        #expect(same != identity(SessionModelFallback(
            from: "opus", fromSourceId: "src_aaaaaaaa", to: "haiku", toSourceId: "src_aaaaaaaa", at: 1, reasonCode: "no-key"
        )))
        // A gateway's name learned later is not a new record.
        #expect(identity(record, gatewayName: { _ in "Home gateway" }) == same)
        // A stale plan's notice follows its own record.
        func staleIdentity(_ stale: SessionModelPlanStale) -> String? {
            SessionModelNotices.notices(
                metadata: SessionMetadata(path: "/repo", host: "box", modelPlanStale: stale)
            ).first?.identity
        }
        #expect(staleIdentity(SessionModelPlanStale(reasonCode: "gateway-changed", at: 5))
            != staleIdentity(SessionModelPlanStale(reasonCode: "push-failed", at: 5)))
        #expect(staleIdentity(SessionModelPlanStale(reasonCode: "gateway-changed", at: 5))
            != staleIdentity(SessionModelPlanStale(reasonCode: "gateway-changed", at: 6)))
    }
}

/// Which model notices the user closed, per session.
@Suite("Model notice dismissals")
struct ModelNoticeDismissalsTests {
    @MainActor
    @Test func aClosedNoticeStaysClosedForItsRecordAndItsSession() {
        let store = InMemoryModelNoticeDismissals()
        #expect(store.dismissedNoticeIds(sessionId: "s1").isEmpty)
        store.dismissNotice(id: "fallback|opus|-|sonnet|-|1|no-key", sessionId: "s1")
        #expect(store.dismissedNoticeIds(sessionId: "s1") == ["fallback|opus|-|sonnet|-|1|no-key"])
        #expect(store.dismissedNoticeIds(sessionId: "s2").isEmpty, "another session's notices are not closed")
    }

    @MainActor
    @Test func userDefaultsKeepTheLastFewIdentitiesPerSessionAndPerHub() throws {
        let suiteName = "ModelNoticeDismissalsTests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let store = UserDefaultsModelNoticeDismissals(scope: "https://hub.test", defaults: defaults)
        for index in 0..<12 {
            store.dismissNotice(id: "n\(index)", sessionId: "s1")
        }
        #expect(store.dismissedNoticeIds(sessionId: "s1") == Set((4..<12).map { "n\($0)" }))
        // Closing the same one again moves nothing.
        store.dismissNotice(id: "n11", sessionId: "s1")
        #expect(store.dismissedNoticeIds(sessionId: "s1").count == 8)
        // Another hub's store of the same session id sees none of it.
        let otherHub = UserDefaultsModelNoticeDismissals(scope: "https://other.test", defaults: defaults)
        #expect(otherHub.dismissedNoticeIds(sessionId: "s1").isEmpty)
        // And a store opened anew reads what was closed before.
        let reopened = UserDefaultsModelNoticeDismissals(scope: "https://hub.test", defaults: defaults)
        #expect(reopened.dismissedNoticeIds(sessionId: "s1").contains("n11"))
    }
}
