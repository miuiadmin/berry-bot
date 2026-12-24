import BerryProtocol
import Testing

struct DshQuestionReducerTests {
    private let raw: JSONValue = ["questions": [["question": "Raw prompt"]]]
    private let versioned: JSONValue = [
        "berryDshQuestionVersion": 1,
        "questions": [["question": "Permission prompt", "allowFreeText": false]]
    ]

    private func call(isSidechain: Bool = false, parent: String? = nil) -> NormalizedMessage {
        NormalizedMessage(id: "tool-row", createdAt: 100, content: .agent([
            .toolCall(.init(id: "native-call", name: "ask_user_question", input: raw,
                            uuid: "tool-row", parentUUID: isSidechain ? "task-row" : nil))
        ]), isSidechain: isSidechain, parentToolUseId: parent)
    }

    private var pending: AgentStateRequest {
        .init(tool: "ask_user_question", arguments: versioned, createdAt: 101, toolCallId: "native-call")
    }

    @Test func toolCallIdKeepsOneCardAndUsesPermissionArguments() throws {
        let state = AgentState(requests: ["approval-id": pending])
        let tools = reduceChatBlocks([call()], agentState: state).blocks.compactMap(\.asToolCall)
        #expect(tools.count == 1)
        let tool = try #require(tools.first?.tool)
        #expect(tool.id == "native-call")
        #expect(tool.permission?.id == "approval-id")
        #expect(tool.permission?.status == .pending)
        #expect(tool.input == versioned)

        let legacy = AgentState(requests: ["approval-id": .init(tool: "ask_user_question", arguments: [
            "berryDshQuestionVersion": "1", "questions": []
        ], toolCallId: "native-call")])
        #expect(reduceChatBlocks([call()], agentState: legacy).blocks.first?.asToolCall?.tool.input == raw)
    }

    @Test func oldWindowStillShowsPendingDshButNotLegacyOrCompletedRequests() throws {
        let completed: AgentStateCompletedRequest = .init(tool: "ask_user_question", arguments: versioned,
                                                          status: .approved, toolCallId: "settled-call")
        let state = AgentState(requests: ["approval-id": pending,
            "legacy-id": .init(tool: "ask_user_question", arguments: raw, createdAt: 98, toolCallId: "legacy-call")
        ], completedRequests: ["settled-id": completed])
        let newer = NormalizedMessage(id: "later", createdAt: 200, content: .user(text: "later message", attachments: nil))
        for messages in [[newer], [call(isSidechain: true), newer]] {
            let tools = reduceChatBlocks(messages, agentState: state).blocks.compactMap(\.asToolCall)
            #expect(tools.map(\.id) == ["native-call"])
            let tool = try #require(tools.first?.tool)
            #expect(tool.permission?.id == "approval-id")
            #expect(tool.permission?.status == .pending)
            #expect(tool.input == versioned)
        }
    }

    @Test func alreadyRenderedNestedCardIsNotSynthesizedAtRoot() throws {
        let parent = NormalizedMessage(id: "task-row", createdAt: 99, content: .agent([
            .toolCall(.init(id: "task-call", name: "Task", uuid: "task-row"))
        ]))
        let state = AgentState(requests: ["approval-id": pending])
        let tools = reduceChatBlocks([parent, call(isSidechain: true, parent: "task-call")], agentState: state)
            .blocks.compactMap(\.asToolCall)
        #expect(tools.map(\.id) == ["task-call"])
        let child = try #require(tools.first?.children.first?.asToolCall?.tool)
        #expect(child.permission?.id == "approval-id")
        #expect(child.input == versioned)
    }

    @Test func completedCardKeepsVersionedArgumentsAndAnswers() throws {
        let answers: JSONValue = ["0": [], "__berry_dsh_ask_user_v1": [#"{"0":{"selected":[]}}"#]]
        let completed: AgentStateCompletedRequest = .init(tool: "ask_user_question", arguments: versioned,
            status: .approved, answers: answers, toolCallId: "native-call")
        let state = AgentState(completedRequests: ["approval-id": completed])
        let result = NormalizedMessage(id: "result-row", createdAt: 200, content: .agent([
            .toolResult(.init(toolUseId: "native-call", content: "done", uuid: "result-row"))
        ]))
        for messages in [[call(), result], [result, call()]] {
            let tools = reduceChatBlocks(messages, agentState: state).blocks.compactMap(\.asToolCall)
            #expect(tools.count == 1)
            let tool = try #require(tools.first?.tool)
            #expect(tool.input == versioned)
            #expect(tool.permission?.id == "approval-id")
            #expect(tool.permission?.answers == answers)
        }
    }
}
