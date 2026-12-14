import Foundation

/// Display hints only. Never rename the call used to authorize, invoke or reconcile a tool.
public struct ToolDisplayCatalog: Equatable, Sendable {
    private var names: [String: String] = [:]
    public init(_ raw: JSONValue? = nil) {
        guard case .object(let root)? = raw, root["version"] == .number(1),
              case .array(let tools)? = root["tools"], tools.count <= 128 else { return }
        for case .object(let item) in tools {
            guard case .string(let name)? = item["canonicalName"], let rule = Self.supported[name],
                  item["category"] == .string(rule.0), item["aliases"] == .array(rule.1.map(JSONValue.string)) else { continue }
            for alias in [name] + rule.1 { names[alias] = name }
        }
    }
    public func display(_ tool: ChatToolCall) -> ChatToolCall {
        let key = tool.name.hasPrefix("functions.") ? String(tool.name.dropFirst(10)) : tool.name
        guard let name = names[key] else { return tool }
        var copy = tool
        copy.name = name
        return copy
    }
    // Supported v1 rules from shared/src/toolSemantics.v1.json.
    private static let supported: [String: (String, [String])] = [
        "Bash": ("shell", ["bash", "Shell", "shell", "terminal", "run_command", "execute_command", "exec_command", "run_shell_command", "shell_command"]),
        "CodexBash": ("shell", []),
        "Read": ("file-read", ["read", "read_file", "view_file", "readFile"]),
        "NotebookRead": ("file-read", []),
        "Edit": ("file-change", ["edit", "edit_file", "replace_file_content", "replace", "editFile"]),
        "MultiEdit": ("file-change", ["multiedit", "multi_edit"]),
        "Write": ("file-change", ["write", "write_file", "write_to_file", "writeFile"]),
        "NotebookEdit": ("file-change", []),
        "CodexPatch": ("file-change", ["apply_patch", "patch"]),
        "CodexDiff": ("file-change", []),
        "Grep": ("search", ["grep", "grep_search", "search_file_content"]),
        "Glob": ("search", ["glob", "search_files", "find_files"]),
        "LS": ("search", ["ls", "list", "list_dir", "list_directory"]),
        "WebSearch": ("web", ["websearch", "web_search", "google_web_search", "search_web"]),
        "WebFetch": ("web", ["webfetch", "web_fetch", "web_extract", "fetch_url"]),
        "Agent": ("agent", ["agent", "subagent", "subagent_fork"]),
        "Task": ("agent", ["task"]),
        "CodexAgent": ("agent", []),
        "spawn_agent": ("agent", []),
        "TodoWrite": ("plan", ["todo_write", "todo_list", "todowrite", "write_todos"]),
        "update_plan": ("plan", []),
    ]
}
