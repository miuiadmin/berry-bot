import Foundation
import BerryClient
import BerryProtocol
import Testing

/// The hub's model catalog on the native pickers (Android and iOS were left
/// behind by the web): a `<flavor>-models` row now says which gateway the
/// model lives on and whether this machine can use it; Claude's rows come
/// from `GET /api/machines/:id/claude-models`; a refused switch is said in
/// words instead of `HTTP 409 (model_unavailable)`.
///
/// Web reference: `web/src/components/AssistantChat/modelOptions.ts`
/// (`buildDshCatalogPickerOptions`, `buildClaudeCatalogPickerOptions`,
/// `getClaudeLaunchModelOptions`) and `web/src/lib/modelCatalogLabels.ts`.
/// Every gateway, machine and model name here is made up.
@Suite("Model catalog rows on pickers")
struct ModelCatalogPickerTests {
    // MARK: Fixtures (made-up names)

    /// dsh model ids are JSON `[route, model]` tuples, sent back verbatim.
    private static let aFirst = #"[\"berry-aaaaaaaa\",\"a-first\"]"#
    private static let aShared = #"[\"berry-aaaaaaaa\",\"shared\"]"#
    private static let bShared = #"[\"berry-bbbbbbbb\",\"shared\"]"#
    private static let bSecond = #"[\"berry-bbbbbbbb\",\"b-second\"]"#

    /// What `GET /api/sessions/:id/dsh-models` answers once the hub's model
    /// catalog is active: the machine's own gateway first, then a gateway
    /// whose key is on another machine that is away / too old.
    private func dshCatalog(revision: Int? = 7) -> AgentModelsResponse {
        AgentModelsResponse(
            success: true,
            availableModels: [
                AgentModelSummary(modelId: Self.aFirst, name: "A First", sourceId: "src_aaaaaaaa",
                                  sourceName: "Gateway A", available: true, isCurrent: true),
                AgentModelSummary(modelId: Self.aShared, name: "Shared", sourceId: "src_aaaaaaaa",
                                  sourceName: "Gateway A", available: true),
                AgentModelSummary(modelId: Self.bShared, name: "Shared", sourceId: "src_bbbbbbbb",
                                  sourceName: "Gateway B", available: false, unavailableReason: "machine-offline"),
                AgentModelSummary(modelId: Self.bSecond, name: "B Second", sourceId: "src_bbbbbbbb",
                                  sourceName: "Gateway B", available: false, unavailableReason: "machine-old-runner"),
            ],
            catalogRevision: revision
        )
    }

    private func session(
        flavor: String,
        model: String? = nil,
        effort: String? = nil,
        modelReasoningEffort: String? = nil,
        active: Bool = true,
        modelSourceId: String? = nil
    ) -> Session {
        Session(
            id: "s1", namespace: "default", seq: 1, createdAt: 1, updatedAt: 1,
            active: active, activeAt: 1,
            metadata: SessionMetadata(path: "/repo", host: "box", flavor: flavor, modelSourceId: modelSourceId),
            metadataVersion: 1, agentState: nil, agentStateVersion: 1, thinking: false, thinkingAt: 0,
            model: model, modelReasoningEffort: modelReasoningEffort, effort: effort
        )
    }

    // MARK: clients-2 · dsh rows carry the gateway and the reachability

    @Test func agentRowsDecodeTheCatalogFieldsAndStayDecodableWithoutThem() throws {
        let catalog = try BerryJSON.decoder.decode(
            AgentModelsResponse.self,
            from: Data(#"""
            {"success":true,"catalogRevision":7,"currentModelId":"[\"berry-aaaaaaaa\",\"a-first\"]",
             "availableModels":[
              {"modelId":"[\"berry-aaaaaaaa\",\"a-first\"]","name":"A First",
               "sourceId":"src_aaaaaaaa","sourceName":"Gateway A","available":true,"isCurrent":true},
              {"modelId":"[\"berry-bbbbbbbb\",\"b-second\"]","name":"B Second",
               "sourceId":"src_bbbbbbbb","sourceName":"Gateway B","available":false,"unavailableReason":"machine-offline"}
            ]}
            """#.utf8)
        )
        #expect(catalog.catalogRevision == 7)
        let current = try #require(catalog.availableModels?.first)
        #expect(current.sourceId == "src_aaaaaaaa")
        #expect(current.sourceName == "Gateway A")
        #expect(current.available == true)
        #expect(current.isCurrent == true)
        let away = try #require(catalog.availableModels?.last)
        #expect(away.sourceId == "src_bbbbbbbb")
        #expect(away.available == false)
        #expect(away.unavailableReason == "machine-offline")
        #expect(away.isCurrent == nil)

        // An older hub (or the runner's own list) sends none of it.
        let plain = try BerryJSON.decoder.decode(
            AgentModelsResponse.self,
            from: Data(#"{"success":true,"availableModels":[{"modelId":"m","name":"M"}]}"#.utf8)
        )
        #expect(plain.catalogRevision == nil)
        let row = try #require(plain.availableModels?.first)
        #expect(row.sourceId == nil && row.sourceName == nil && row.available == nil)
        #expect(row.unavailableReason == nil && row.isCurrent == nil)
    }

    @Test func dshSessionRowsGroupByGatewayAndGreyOutWhatThisMachineCannotUse() {
        let options = AgentModelCatalog.sessionModelOptions(
            flavor: .dsh, response: dshCatalog(), currentModel: Self.aFirst
        )
        // The hub's order stands (own gateway first); each row names its
        // gateway, so the two "Shared" rows are told apart; a row this
        // machine cannot use is still listed, disabled, with the reason.
        #expect(options == [
            CatalogOption(value: nil, label: "Default"),
            CatalogOption(value: Self.aFirst, label: "A First", group: "Gateway A"),
            CatalogOption(value: Self.aShared, label: "Shared", group: "Gateway A"),
            CatalogOption(value: Self.bShared, label: "Shared", group: "Gateway B",
                          disabled: true, disabledReason: "That machine is offline"),
            CatalogOption(value: Self.bSecond, label: "B Second", group: "Gateway B",
                          disabled: true, disabledReason: "That machine's Berry Bot needs an update"),
        ])
    }

    @Test func dshNewSessionRowsFollowTheCatalogToo() {
        let options = AgentModelCatalog.newSessionModelOptions(flavor: .dsh, response: dshCatalog())
        #expect(options == [
            NewSessionOption(value: "auto", label: "Default"),
            NewSessionOption(value: Self.aFirst, label: "A First", group: "Gateway A"),
            NewSessionOption(value: Self.aShared, label: "Shared", group: "Gateway A"),
            NewSessionOption(value: Self.bShared, label: "Shared", group: "Gateway B",
                             disabled: true, disabledReason: "That machine is offline"),
            NewSessionOption(value: Self.bSecond, label: "B Second", group: "Gateway B",
                             disabled: true, disabledReason: "That machine's Berry Bot needs an update"),
        ])
    }

    @Test func dshRowsStayFlatWhileTheCatalogIsNotAnswering() {
        // No `catalogRevision` (older hub, or the runner's own list): exactly
        // the rows as before, whatever the row fields say.
        let session = AgentModelCatalog.sessionModelOptions(
            flavor: .dsh, response: dshCatalog(revision: nil), currentModel: nil
        )
        #expect(session == [
            CatalogOption(value: nil, label: "Default"),
            CatalogOption(value: Self.aFirst, label: "A First"),
            CatalogOption(value: Self.aShared, label: "Shared"),
            CatalogOption(value: Self.bShared, label: "Shared"),
            CatalogOption(value: Self.bSecond, label: "B Second"),
        ])
        let form = AgentModelCatalog.newSessionModelOptions(flavor: .dsh, response: dshCatalog(revision: nil))
        #expect(form == [
            NewSessionOption(value: "auto", label: "Default"),
            NewSessionOption(value: Self.aFirst, label: "A First"),
            NewSessionOption(value: Self.aShared, label: "Shared"),
            NewSessionOption(value: Self.bShared, label: "Shared"),
            NewSessionOption(value: Self.bSecond, label: "B Second"),
        ])
    }

    @Test func sessionConfigSheetGetsTheAnnotatedDshRows() {
        let sheet = buildSessionConfigState(
            detail: session(flavor: "dsh", model: Self.aFirst), summary: nil,
            codexModels: .idle, agentModels: .loaded(dshCatalog())
        )
        #expect(sheet.model == Self.aFirst)
        #expect(sheet.modelOptions?.last == CatalogOption(
            value: Self.bSecond, label: "B Second", group: "Gateway B",
            disabled: true, disabledReason: "That machine's Berry Bot needs an update"
        ))
        #expect(sheet.modelOptions?.filter(\.disabled).map(\.value) == [Self.bShared, Self.bSecond])
    }

    @Test func anUnlistedCurrentDshModelStaysVisibleAlongsideTheCatalog() {
        // A session still on a model the list no longer offers keeps its row
        // (right after Default) — the list never blanks the current model.
        let options = AgentModelCatalog.sessionModelOptions(
            flavor: .dsh, response: dshCatalog(), currentModel: #"[\"berry-cccccccc\",\"c-old\"]"#
        )
        #expect(options.prefix(2) == [
            CatalogOption(value: nil, label: "Default"),
            CatalogOption(value: #"[\"berry-cccccccc\",\"c-old\"]"#, label: #"[\"berry-cccccccc\",\"c-old\"]"#),
        ])
        #expect(options.count == 6)
    }

    @Test func aRememberedModelStaysVisibleWhenTheListCannotBeRead() {
        // A dsh pair as it is stored (the suite's other ids are opaque and
        // need not parse); this one is named, so it has to.
        let bSecond = #"["berry-bbbbbbbb","b-second"]"#
        // The form remembers a model the user picked last time (a draft, the
        // launch default). While the machine's list is not read — still
        // loading, or not readable — Default stands in for the list, and
        // the remembered model is a row of its own right after it, named as
        // a model: the field must never read Default while the form would
        // create on another model.
        let remembered = AgentModelCatalog.newSessionModelOptions(
            flavor: .dsh, catalog: nil, selectedModel: bSecond
        )
        #expect(remembered == [
            NewSessionOption(value: "auto", label: "Default"),
            NewSessionOption(value: bSecond, label: "b-second"),
        ])
        // A catalog value is named by its model too; another flavor's
        // remembered value is shown as it is stored.
        #expect(AgentModelCatalog.newSessionModelOptions(
            flavor: .dsh, catalog: nil, selectedModel: "src_aaaaaaaa:a-big"
        ).last == NewSessionOption(value: "src_aaaaaaaa:a-big", label: "a-big"))
        #expect(AgentModelCatalog.newSessionModelOptions(
            flavor: .pi, catalog: nil, selectedModel: "a/m"
        ).last == NewSessionOption(value: "a/m", label: "a/m"))
        // Default, or nothing remembered: Default alone (and "Auto" for the
        // flavors that call it so).
        let defaultOnly = [NewSessionOption(value: "auto", label: "Default")]
        #expect(AgentModelCatalog.newSessionModelOptions(flavor: .dsh, catalog: nil, selectedModel: "auto") == defaultOnly)
        #expect(AgentModelCatalog.newSessionModelOptions(flavor: .dsh, catalog: nil, selectedModel: " ") == defaultOnly)
        #expect(AgentModelCatalog.newSessionModelOptions(
            flavor: .cursor, catalog: nil, selectedModel: "auto"
        ) == [NewSessionOption(value: "auto", label: "Auto")])
        // With the list read, the list decides: a value it does not have is
        // not added back (the form then puts the choice on Default).
        let catalog = dshCatalog()
        #expect(AgentModelCatalog.newSessionModelOptions(
            flavor: .dsh, catalog: catalog, selectedModel: #"["berry-cccccccc","c-old"]"#
        ) == AgentModelCatalog.newSessionModelOptions(flavor: .dsh, response: catalog))
    }

    @Test func pickerRowsBucketByGatewayInFirstAppearanceOrder() {
        // The rows without a gateway lead as one unnamed bucket; each
        // gateway follows in the order it first appears, rows in order.
        let groups = ModelCatalog.grouped(AgentModelCatalog.sessionModelOptions(
            flavor: .dsh, response: dshCatalog(), currentModel: nil
        ))
        #expect(groups == [
            OptionGroup(name: nil, options: [CatalogOption(value: nil, label: "Default")]),
            OptionGroup(name: "Gateway A", options: [
                CatalogOption(value: Self.aFirst, label: "A First", group: "Gateway A"),
                CatalogOption(value: Self.aShared, label: "Shared", group: "Gateway A"),
            ]),
            OptionGroup(name: "Gateway B", options: [
                CatalogOption(value: Self.bShared, label: "Shared", group: "Gateway B",
                              disabled: true, disabledReason: "That machine is offline"),
                CatalogOption(value: Self.bSecond, label: "B Second", group: "Gateway B",
                              disabled: true, disabledReason: "That machine's Berry Bot needs an update"),
            ]),
        ])
        // A bare list (no catalog) is one unnamed bucket.
        #expect(ModelCatalog.grouped(NewSessionCatalogs.claudeModels) == [
            OptionGroup(name: nil, options: NewSessionCatalogs.claudeModels),
        ])
    }

    @Test func unknownReasonCodesFallBackToThePlainSentence() {
        // The reason codes the hub puts on rows and refusals; an unknown
        // one (a newer hub) still gets words rather than a raw code.
        #expect(ModelCatalogText.unavailableReason("http-401") == "Wrong key")
        #expect(ModelCatalogText.unavailableReason("http-403") == "Wrong key")
        #expect(ModelCatalogText.unavailableReason("network") == "This machine can't connect")
        #expect(ModelCatalogText.unavailableReason("timeout") == "This machine can't connect")
        #expect(ModelCatalogText.unavailableReason("machine-offline") == "That machine is offline")
        #expect(ModelCatalogText.unavailableReason("machine-old-runner") == "That machine's Berry Bot needs an update")
        #expect(ModelCatalogText.unavailableReason("no-key") == "This machine can't use it")
        #expect(ModelCatalogText.unavailableReason("not-mounted") == "This machine can't use it")
        // A ticked model the gateway did not offer on its last read is not this machine's fault.
        #expect(ModelCatalogText.unavailableReason("model-missing") == "The gateway did not list this model last time")
        // A new session the catalog could not give a launch plan for is not the machine's fault either.
        #expect(ModelCatalogText.unavailableReason("catalog-unavailable")
            == "The model list could not answer right now. Try again in a moment, or pick a model of this machine's own.")
        #expect(ModelCatalogText.unavailableReason("made-up-code") == "This machine can't use it")
        #expect(ModelCatalogText.unavailableReason(nil) == "This machine can't use it")
    }

    @Test func everyCodeTheHubPutsOnARowOrARefusalReadsAsOnTheWeb() {
        // The hub's table of picker-row codes (handbook §3.12; the refusal
        // of a switch or a new session draws on the same codes plus two of
        // its own): which ones have a sentence of their own and which read
        // as the plain "cannot use it" is decided there, the same for every
        // client. A code the hub adds has to be added here and there.
        let ownWords = [
            "machine-offline": ModelCatalogText.machineOffline,
            "machine-old-runner": ModelCatalogText.machineOldRunner,
            "model-missing": ModelCatalogText.modelMissing,
            "http-401": ModelCatalogText.badKey,
            "http-403": ModelCatalogText.badKey,
            "network": ModelCatalogText.unreachable,
            "timeout": ModelCatalogText.unreachable,
        ]
        for (code, words) in ownWords {
            #expect(ModelCatalogText.unavailableReason(code) == words)
            #expect(words != ModelCatalogText.unavailable)
        }
        // No machine holds the key / not on the fixed route / the rest:
        // the plain sentence, as on the web. So the two fallbacks the hub
        // itself can write (`unreachable`, `unavailable`).
        for code in ["no-key", "not-mounted", "http-404", "bad-response", "unreachable", "unavailable"] {
            #expect(ModelCatalogText.unavailableReason(code) == ModelCatalogText.unavailable)
        }
        // A refused switch or new session: the row codes, or why this
        // session cannot be moved.
        #expect(ModelCatalogText.modelSwitchRefusal(reasonCode: "model-missing") == ModelCatalogText.modelMissing)
        #expect(ModelCatalogText.modelSwitchRefusal(reasonCode: "not-mounted") == ModelCatalogText.unavailable)
        // Only a new session gets this one: the hub could not hand its
        // runner the launch plan.
        #expect(ModelCatalogText.modelSwitchRefusal(reasonCode: "catalog-unavailable")
            == ModelCatalogText.catalogUnavailable)
        #expect(ModelCatalogText.modelSwitchRefusal(reasonCode: "session-started-before-catalog")
            == ModelCatalogText.startedBeforeCatalog)
        #expect(ModelCatalogText.modelSwitchRefusal(reasonCode: "session-started-locally")
            == ModelCatalogText.startedLocally)
    }

    @Test func aModelTheGatewayStoppedListingIsGreyedWithItsOwnReason() {
        // The hub lists a ticked model the gateway did not offer on its last
        // read — greyed, `unavailableReason: 'model-missing'`. The row must
        // not blame this machine.
        let response = ClaudeModelsResponse(
            success: true,
            catalogRevision: 5,
            availableModels: [
                ClaudeModelSummary(value: "default", displayName: "a-small"),
                ClaudeModelSummary(value: "src_aaaaaaaa:a-big", displayName: "A Big",
                                  sourceId: "src_aaaaaaaa", sourceName: "Gateway A", available: true),
                ClaudeModelSummary(value: "src_aaaaaaaa:a-gone", displayName: "A Gone",
                                  sourceId: "src_aaaaaaaa", sourceName: "Gateway A",
                                  available: false, unavailableReason: "model-missing"),
            ]
        )
        let row = ClaudeModelCatalog.sessionOptions(
            response: response, currentModel: nil, currentSourceId: nil
        ).options.last
        #expect(row?.disabled == true)
        #expect(row?.disabledReason == ModelCatalogText.modelMissing)
        // The create form's row says the same.
        let form = ClaudeModelCatalog.newSessionOptions(
            response: response, selectedModel: "auto", notListedSuffix: "x"
        ).last
        #expect(form?.disabled == true)
        #expect(form?.disabledReason == row?.disabledReason)
    }
}

/// Claude's model rows when the hub's model catalog answers (web
/// `buildClaudeCatalogPickerOptions`, `getClaudeLaunchModelOptions`).
@Suite("Claude catalog rows on pickers")
struct ClaudeCatalogPickerTests {
    private static let aBig = "src_aaaaaaaa:a-big"
    private static let aShared = "src_aaaaaaaa:shared"
    private static let bFirst = "src_bbbbbbbb:b-first"
    private static let bShared = "src_bbbbbbbb:shared"
    private static let bSecond1m = "src_bbbbbbbb:b-second[1m]"
    private static let notListed = "no longer listed"

    /// What `GET /api/machines/:id/claude-models` answers with the hub's
    /// model catalog active: the machine's default first, then its own
    /// gateway's models, then a gateway whose key is on another machine
    /// that is away.
    private func catalog(revision: Int? = 3) -> ClaudeModelsResponse {
        ClaudeModelsResponse(
            success: true,
            catalogRevision: revision,
            availableModels: [
                ClaudeModelSummary(value: "default", displayName: "a-small"),
                ClaudeModelSummary(value: Self.aBig, displayName: "A Big", sourceId: "src_aaaaaaaa",
                                  sourceName: "Gateway A", available: true, effortLevels: ["low", "high"]),
                ClaudeModelSummary(value: Self.aShared, displayName: "Shared", sourceId: "src_aaaaaaaa",
                                  sourceName: "Gateway A", available: true),
                ClaudeModelSummary(value: Self.bFirst, displayName: "B First", sourceId: "src_bbbbbbbb",
                                  sourceName: "Gateway B", available: false, unavailableReason: "machine-offline"),
                ClaudeModelSummary(value: Self.bShared, displayName: "Shared", sourceId: "src_bbbbbbbb",
                                  sourceName: "Gateway B", available: false, unavailableReason: "machine-offline"),
                ClaudeModelSummary(value: Self.bSecond1m, displayName: "B Second 1M", sourceId: "src_bbbbbbbb",
                                  sourceName: "Gateway B", available: false, unavailableReason: "machine-offline"),
            ]
        )
    }

    @Test func claudeRowsDecodeTheWireShapeAndStayDecodableWithoutIt() throws {
        let response = try BerryJSON.decoder.decode(
            ClaudeModelsResponse.self,
            from: Data(#"""
            {"success":true,"catalogRevision":3,"availableModels":[
             {"value":"default","displayName":"a-small","isCurrent":true},
             {"value":"src_aaaaaaaa:a-big","displayName":"A Big","sourceId":"src_aaaaaaaa","sourceName":"Gateway A",
              "available":true,"isCurrent":false,"effortLevels":["low","high"]}
            ]}
            """#.utf8)
        )
        #expect(response.catalogRevision == 3)
        #expect(response.availableModels?.first?.isCurrent == true)
        let row = try #require(response.availableModels?.last)
        #expect(row.value == "src_aaaaaaaa:a-big")
        #expect(row.displayName == "A Big")
        #expect(row.sourceId == "src_aaaaaaaa")
        #expect(row.sourceName == "Gateway A")
        #expect(row.available == true)
        #expect(row.unavailableReason == nil)
        #expect(row.isCurrent == false)
        #expect(row.effortLevels == ["low", "high"])

        // An older hub answers with the CLI's own list and none of it.
        let plain = try BerryJSON.decoder.decode(
            ClaudeModelsResponse.self,
            from: Data(#"{"success":true,"availableModels":[{"value":"opus","displayName":"Opus"},{"value":"sonnet"}]}"#.utf8)
        )
        #expect(plain.catalogRevision == nil)
        #expect(plain.availableModels == [
            ClaudeModelSummary(value: "opus", displayName: "Opus"),
            ClaudeModelSummary(value: "sonnet"),
        ])
    }

    @Test func aCatalogValueNamesItsGatewayAndItsModel() {
        let parsed = ClaudeModelCatalog.parseCatalogValue("src_aaaaaaaa:a-big[1m]")
        #expect(parsed?.sourceId == "src_aaaaaaaa")
        #expect(parsed?.model == "a-big[1m]")
        // What `claude` lists itself goes to the machine as it is.
        #expect(ClaudeModelCatalog.parseCatalogValue("opus") == nil)
        #expect(ClaudeModelCatalog.parseCatalogValue("a-big") == nil)
        #expect(ClaudeModelCatalog.parseCatalogValue("src_AAAAAAAA:a-big") == nil)
        #expect(ClaudeModelCatalog.parseCatalogValue("src_aaaaaaaa:") == nil)
        #expect(ClaudeModelCatalog.parseCatalogValue("src_aaaaaaaa") == nil)
        #expect(ClaudeModelCatalog.stripping1mSuffix("a-big[1M]") == "a-big")
        #expect(ClaudeModelCatalog.stripping1mSuffix("a-big") == "a-big")
    }

    @Test func sessionRowsComeFromTheCatalogGroupedAndGreyed() {
        let rows = ClaudeModelCatalog.sessionOptions(response: catalog(), currentModel: nil, currentSourceId: nil)
        // "Default" takes the hub's default model name; the rows keep the
        // hub's order under their gateway; the unreachable gateway's rows
        // are listed but disabled; the built-in aliases are gone (every
        // alias would land on one model anyway).
        #expect(rows.options == [
            CatalogOption(value: nil, label: "a-small"),
            CatalogOption(value: Self.aBig, label: "A Big", group: "Gateway A"),
            CatalogOption(value: Self.aShared, label: "Shared", group: "Gateway A"),
            CatalogOption(value: Self.bFirst, label: "B First", group: "Gateway B",
                          disabled: true, disabledReason: "That machine is offline"),
            CatalogOption(value: Self.bShared, label: "Shared", group: "Gateway B",
                          disabled: true, disabledReason: "That machine is offline"),
            CatalogOption(value: Self.bSecond1m, label: "B Second 1M", group: "Gateway B",
                          disabled: true, disabledReason: "That machine is offline"),
        ])
        #expect(rows.currentValue == nil)
        #expect(!rows.options.contains { ["Opus", "Sonnet", "Haiku", "Fable"].contains($0.label) })
    }

    @Test func sessionRowsFindTheCurrentModelByGatewayAndModel() {
        // The session stores the agent's own model string and the gateway
        // it was picked from; the row is `gateway:model`
        // (web `findMatchingClaudeCatalogIndex`).
        func current(_ model: String?, _ sourceId: String?) -> String? {
            ClaudeModelCatalog.sessionOptions(
                response: catalog(), currentModel: model, currentSourceId: sourceId
            ).currentValue
        }
        #expect(current(Self.bFirst, nil) == Self.bFirst)              // the row's own value
        #expect(current("b-first", "src_bbbbbbbb") == Self.bFirst)     // gateway + model
        #expect(current("a-big", nil) == Self.aBig)                    // the model alone
        #expect(current(" a-big ", nil) == Self.aBig)
        #expect(current("a-big[1m]", "src_aaaaaaaa") == Self.aBig)     // the [1m] aside
        #expect(current("b-second", "src_bbbbbbbb") == Self.bSecond1m) // the [1m] aside, on its gateway
        // A model two gateways share is the session's gateway's.
        #expect(current("shared", "src_bbbbbbbb") == Self.bShared)
        #expect(current("shared", "src_aaaaaaaa") == Self.aShared)
        #expect(current("shared", nil) == Self.aShared)                // the machine's own first
        #expect(current(nil, "src_bbbbbbbb") == nil)                   // on the default
        #expect(current("default", nil) == nil)
        #expect(current("auto", nil) == nil)
    }

    @Test func sessionRowsKeepAModelTheCatalogDoesNotList() {
        // A session from before the catalog (an alias) keeps its row, right
        // after Default — the menu never blanks the current model.
        let alias = ClaudeModelCatalog.sessionOptions(
            response: catalog(), currentModel: "opus", currentSourceId: nil
        )
        #expect(alias.currentValue == "opus")
        #expect(alias.options.prefix(2) == [
            CatalogOption(value: nil, label: "a-small"),
            CatalogOption(value: "opus", label: "Opus"),
        ])
        #expect(alias.options.count == 7)

        // A bare model name on a known gateway goes back with the gateway's
        // prefix, the form the hub expects.
        let gone = ClaudeModelCatalog.sessionOptions(
            response: catalog(), currentModel: "made-up-model", currentSourceId: "src_cccccccc"
        )
        #expect(gone.currentValue == "src_cccccccc:made-up-model")
        #expect(gone.options[1] == CatalogOption(value: "src_cccccccc:made-up-model", label: "made-up-model"))
    }

    @Test func sessionRowsAreTheBuiltInPresetsWhileTheCatalogIsNotAnswering() {
        let rows = ClaudeModelCatalog.sessionOptions(
            response: catalog(revision: nil), currentModel: "sonnet", currentSourceId: "src_aaaaaaaa"
        )
        #expect(rows.options == ModelCatalog.claudeModelOptions(currentModel: "sonnet"))
        #expect(rows.currentValue == "sonnet")
        let unlisted = ClaudeModelCatalog.sessionOptions(
            response: catalog(revision: nil), currentModel: "made-up-model", currentSourceId: nil
        )
        #expect(unlisted.options == ModelCatalog.claudeModelOptions(currentModel: "made-up-model"))
        #expect(unlisted.currentValue == "made-up-model")
    }

    @Test func createFormRowsComeFromTheCatalog() {
        let options = ClaudeModelCatalog.newSessionOptions(
            response: catalog(), selectedModel: "auto", notListedSuffix: Self.notListed
        )
        // The catalog's own "default" row is the form's Default; no aliases.
        #expect(options == [
            NewSessionOption(value: "auto", label: "Default"),
            NewSessionOption(value: Self.aBig, label: "A Big", group: "Gateway A"),
            NewSessionOption(value: Self.aShared, label: "Shared", group: "Gateway A"),
            NewSessionOption(value: Self.bFirst, label: "B First", group: "Gateway B",
                             disabled: true, disabledReason: "That machine is offline"),
            NewSessionOption(value: Self.bShared, label: "Shared", group: "Gateway B",
                             disabled: true, disabledReason: "That machine is offline"),
            NewSessionOption(value: Self.bSecond1m, label: "B Second 1M", group: "Gateway B",
                             disabled: true, disabledReason: "That machine is offline"),
        ])
        // A selected catalog row is just a row: no suffix.
        let selected = ClaudeModelCatalog.newSessionOptions(
            response: catalog(), selectedModel: Self.aBig, notListedSuffix: Self.notListed
        )
        #expect(selected == options)
    }

    @Test func createFormKeepsASelectionTheCatalogNoLongerLists() {
        // Restored from a draft, or ticked off elsewhere since: the pick
        // stays (the form never switches it on its own), marked as gone.
        let options = ClaudeModelCatalog.newSessionOptions(
            response: catalog(), selectedModel: "src_dddddddd:made-up-model", notListedSuffix: Self.notListed
        )
        #expect(options.prefix(2) == [
            NewSessionOption(value: "auto", label: "Default"),
            NewSessionOption(value: "src_dddddddd:made-up-model", label: "made-up-model (\(Self.notListed))"),
        ])
        #expect(options.count == 7)
        // An alias picked before the catalog answered is kept too.
        let alias = ClaudeModelCatalog.newSessionOptions(
            response: catalog(), selectedModel: "opus", notListedSuffix: Self.notListed
        )
        #expect(alias[1] == NewSessionOption(value: "opus", label: "Opus (\(Self.notListed))"))
    }

    @Test func createFormRowsAreTheBuiltInPresetsWhileTheCatalogIsNotAnswering() {
        let presets = ClaudeModelCatalog.newSessionOptions(
            response: catalog(revision: nil), selectedModel: "haiku", notListedSuffix: Self.notListed
        )
        #expect(presets == NewSessionCatalogs.claudeModels)
        // A selection the presets do not have stays visible, as before.
        let unlisted = ClaudeModelCatalog.newSessionOptions(
            response: catalog(revision: nil), selectedModel: "made-up-model", notListedSuffix: Self.notListed
        )
        #expect(unlisted.prefix(2) == [
            NewSessionOption(value: "auto", label: "Default"),
            NewSessionOption(value: "made-up-model", label: "made-up-model (\(Self.notListed))"),
        ])
        #expect(unlisted.dropFirst(2).map(\.value) == ["opus", "fable", "sonnet", "haiku"])
    }

    @Test func configSheetUsesTheClaudeCatalogOnceLoaded() {
        let sheet = buildSessionConfigState(
            detail: claudeSession(model: "b-first", modelSourceId: "src_bbbbbbbb"), summary: nil,
            codexModels: .idle, claudeModels: .loaded(catalog())
        )
        // The menu's selection is the row's catalog value.
        #expect(sheet.model == Self.bFirst)
        #expect(sheet.modelOptions?.first == CatalogOption(value: nil, label: "a-small"))
        #expect(sheet.modelOptions?.filter(\.disabled).map(\.value) == [Self.bFirst, Self.bShared, Self.bSecond1m])
        #expect(!sheet.modelOptionsLoading && !sheet.modelLoadFailed)
    }

    @Test func configSheetKeepsThePresetsUntilTheCatalogLandsAndAfterAFailure() {
        // While the catalog loads the built-in rows stay, greyed, behind
        // the sheet's spinner.
        let loading = buildSessionConfigState(
            detail: claudeSession(model: "sonnet"), summary: nil,
            codexModels: .idle, claudeModels: .loading
        )
        #expect(loading.modelOptions == ModelCatalog.claudeModelOptions(currentModel: "sonnet"))
        #expect(loading.model == "sonnet")
        #expect(loading.modelOptionsLoading)
        // A failed fetch is not an error: the built-in rows stay, usable.
        let failed = buildSessionConfigState(
            detail: claudeSession(model: "sonnet"), summary: nil,
            codexModels: .idle, claudeModels: .failed
        )
        #expect(failed.modelOptions == ModelCatalog.claudeModelOptions(currentModel: "sonnet"))
        #expect(!failed.modelOptionsLoading && !failed.modelLoadFailed)
        // An older hub's answer (no `catalogRevision`) reads the same.
        let plain = buildSessionConfigState(
            detail: claudeSession(model: "sonnet"), summary: nil,
            codexModels: .idle, claudeModels: .loaded(catalog(revision: nil))
        )
        #expect(plain.modelOptions == ModelCatalog.claudeModelOptions(currentModel: "sonnet"))
        #expect(plain.model == "sonnet")
        // So does a revision that came with no rows: not a Default-only menu.
        let bare = buildSessionConfigState(
            detail: claudeSession(model: "sonnet"), summary: nil,
            codexModels: .idle,
            claudeModels: .loaded(ClaudeModelsResponse(success: true, catalogRevision: 9, availableModels: []))
        )
        #expect(bare.modelOptions == ModelCatalog.claudeModelOptions(currentModel: "sonnet"))
        #expect(bare.model == "sonnet")
        #expect(!bare.modelOptionsLoading && !bare.modelLoadFailed)
    }

    @Test func theSheetPassesTheSessionsGatewayToTheRows() {
        // Two gateways list a model of the same name. The sheet hands the
        // session's gateway (`metadata.modelSourceId`) to the row builder,
        // so the menu stands on the session's row, not the first gateway's.
        let response = ClaudeModelsResponse(
            success: true,
            catalogRevision: 3,
            availableModels: [
                ClaudeModelSummary(value: "default", displayName: "a-small"),
                ClaudeModelSummary(value: Self.aShared, displayName: "Shared",
                                  sourceId: "src_aaaaaaaa", sourceName: "Gateway A", available: true),
                ClaudeModelSummary(value: Self.bShared, displayName: "Shared",
                                  sourceId: "src_bbbbbbbb", sourceName: "Gateway B", available: true),
            ]
        )
        let onB = buildSessionConfigState(
            detail: claudeSession(model: "shared", modelSourceId: "src_bbbbbbbb"), summary: nil,
            codexModels: .idle, claudeModels: .loaded(response)
        )
        #expect(onB.model == Self.bShared)
        let onA = buildSessionConfigState(
            detail: claudeSession(model: "shared", modelSourceId: "src_aaaaaaaa"), summary: nil,
            codexModels: .idle, claudeModels: .loaded(response)
        )
        #expect(onA.model == Self.aShared)
    }

    @Test func aRevisionWithoutRowsKeepsTheBuiltInRows() {
        // A revision with no rows reads as "not answering": the built-in
        // rows stand in — in the sheet and in the create form alike.
        let empty = ClaudeModelsResponse(success: true, catalogRevision: 9, availableModels: [])
        #expect(!ClaudeModelCatalog.isAnswering(empty))
        #expect(!ClaudeModelCatalog.isAnswering(ClaudeModelsResponse(success: true, catalogRevision: 9)))
        let rows = ClaudeModelCatalog.sessionOptions(
            response: empty, currentModel: "sonnet", currentSourceId: "src_aaaaaaaa"
        )
        #expect(rows.options == ModelCatalog.claudeModelOptions(currentModel: "sonnet"))
        #expect(rows.currentValue == "sonnet")
        let form = ClaudeModelCatalog.newSessionOptions(
            response: empty, selectedModel: "haiku", notListedSuffix: Self.notListed
        )
        #expect(form == NewSessionCatalogs.claudeModels)
    }

    @Test func machineClaudeModelsHitsTheMachineRoute() async throws {
        let performer = RecordingPerformer()
        let api = try makeStoreAPIClient(performer: performer)
        await performer.enqueue(json: #"{"success":true,"catalogRevision":1,"availableModels":[{"value":"default"},{"value":"src_aaaaaaaa:a-big","sourceName":"Gateway A"}]}"#)
        let response = try await api.machineClaudeModels(machineId: "mach 1")
        #expect(response.catalogRevision == 1)
        #expect(response.availableModels?.last?.sourceName == "Gateway A")
        let urls = await performer.requests.compactMap { $0.url }
        #expect(urls.map(\.path) == ["/api/machines/mach 1/claude-models"])
    }
}

/// What the user reads when the hub refuses a model (a switch in the
/// session sheet, a new session from the create form) or any other call
/// fails (web `modelSwitchRefusalMessage`, `apiErrorMessage`).
@Suite("Refused models and failed calls in words")
struct ModelRefusalTextTests {
    /// The hub's refusal: 409 `{error, code: 'model_unavailable', reasonCode}`.
    private func refusal(_ reasonCode: String?) -> APIError {
        let body = reasonCode.map {
            #"{"error":"This model cannot be used on this machine (\#($0))","code":"model_unavailable","reasonCode":"\#($0)"}"#
        } ?? #"{"error":"This model cannot be used on this machine","code":"model_unavailable"}"#
        return APIError(status: 409, responseBody: Data(body.utf8))
    }

    private func error(_ status: Int, _ body: String) -> APIError {
        APIError(status: status, responseBody: Data(body.utf8))
    }

    @Test func aRefusedModelIsSaidInWordsByItsReasonCode() {
        // Not the hub's English sentence, and not `HTTP 409 (model_unavailable)`.
        #expect(refusal("machine-offline").errorDescription == "That machine is offline")
        #expect(refusal("machine-old-runner").errorDescription == "That machine's Berry Bot needs an update")
        #expect(refusal("http-401").errorDescription == "Wrong key")
        #expect(refusal("no-key").errorDescription == "This machine can't use it")
        #expect(refusal("session-started-before-catalog").errorDescription
            == "This session was started before the model list existed. Reopen it once to switch to a model of another gateway.")
        #expect(refusal("session-started-locally").errorDescription
            == "This session was resumed from a terminal. Reopen it once to switch to a model of another gateway.")
        // A newer hub's code, or none: still words.
        #expect(refusal("made-up-code").errorDescription == "This machine can't use it")
        #expect(refusal(nil).errorDescription == "This machine can't use it")
        // A new session on a catalog model the hub could not hand a launch
        // plan for: said by its own code, not as "this machine can't use it".
        #expect(refusal("catalog-unavailable").errorDescription
            == "The model list could not answer right now. Try again in a moment, or pick a model of this machine's own.")
    }

    @Test func theReasonCodeStaysReadableOnTheError() {
        #expect(refusal("machine-offline").reasonCode == "machine-offline")
        #expect(refusal(nil).reasonCode == nil)
        #expect(refusal("machine-offline").code == "model_unavailable")
        #expect(ModelCatalogText.modelSwitchRefusal(reasonCode: "session-started-before-catalog")
            == ModelCatalogText.startedBeforeCatalog)
        #expect(ModelCatalogText.modelSwitchRefusal(reasonCode: "session-started-locally")
            == ModelCatalogText.startedLocally)
        #expect(ModelCatalogText.modelSwitchRefusal(reasonCode: "machine-offline") == ModelCatalogText.machineOffline)
        #expect(ModelCatalogText.modelSwitchRefusal(reasonCode: nil) == ModelCatalogText.unavailable)
    }

    @Test func otherFailuresUseTheHubSentenceWhenItHasOne() {
        // `{error, code?}` is the hub's error shape; its sentence is what
        // the user gets — in any language the hub speaks, as before.
        #expect(error(503, #"{"error":"Machine is offline"}"#).errorDescription == "Machine is offline")
        #expect(error(400, #"{"error":"Name is taken","code":"bad_name"}"#).errorDescription == "Name is taken")
        #expect(error(500, #"{"error":"disk full","debug":"private detail"}"#).errorDescription == "disk full")
        #expect(APIError(status: 503, body: #"{"error":"No machine online"}"#).errorDescription == "No machine online")
        // The same parts, built by hand.
        #expect(APIError(status: 409, code: "model_unavailable", reasonCode: "machine-offline").errorDescription
            == "That machine is offline")
    }

    @Test func failuresWithoutASentenceKeepTheStatusAndCodeLine() {
        #expect(error(409, #"{"code":"session_inactive"}"#).errorDescription == "HTTP 409 (session_inactive)")
        // An empty sentence is no sentence: the status line stands.
        #expect(error(500, #"{"error":""}"#).errorDescription?.hasPrefix("HTTP 500") == true)
        #expect(error(502, "Bad Gateway").errorDescription == "HTTP 502")
        #expect(error(502, "<html>Bad Gateway</html>").errorDescription == "HTTP 502")
        #expect(APIError(status: 404).errorDescription == "HTTP 404")
        // A body with only an error keeps its sentence as the pseudo-code.
        #expect(error(418, #"{"error":"short and stout"}"#).code == "short and stout")
        #expect(APIError(status: 409, code: "Cannot delete active session. Archive it first.").errorDescription
            == "HTTP 409 (Cannot delete active session. Archive it first.)")
    }

    @Test func theAppTestFixturesReadAsTheHubSentence() {
        // The app-target tests (`ios/BerryTests`) feed exactly these bodies
        // to the same tray and sheet paths and expect the hub's sentence.
        // They run only on a simulator, so the package pins their fixtures
        // here: a change to `errorDescription` fails this first.
        func described(_ status: Int, _ body: String) -> String? {
            APIError(status: status, responseBody: Data(body.utf8)).errorDescription
        }
        // AttachmentUploadPresentationTests: a failed upload, a refused resume.
        #expect(described(500, #"{"success":false,"error":"Fixture upload failure — retry should succeed"}"#)
            == "Fixture upload failure — retry should succeed")
        #expect(described(503, #"{"error":"Machine offline"}"#) == "Machine offline")
        // SessionConfigTests / SessionConfigPresentationTests: a rejected change.
        #expect(described(409, #"{"error":"Config rejected"}"#) == "Config rejected")
    }
}

private func claudeSession(model: String?, modelSourceId: String? = nil) -> Session {
    Session(
        id: "s1", namespace: "default", seq: 1, createdAt: 1, updatedAt: 1,
        active: true, activeAt: 1,
        metadata: SessionMetadata(path: "/repo", host: "box", flavor: "claude", modelSourceId: modelSourceId),
        metadataVersion: 1, agentState: nil, agentStateVersion: 1, thinking: false, thinkingAt: 0,
        model: model, modelReasoningEffort: nil, effort: nil
    )
}
