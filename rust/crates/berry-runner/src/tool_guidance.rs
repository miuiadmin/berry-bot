//! Berry CLI system guidance for every agent flavor (Berry 2.2 `2.2-W3-01`).
//!
//! Berry 2.2 replaced the runner's stdio/HTTP MCP bridge with the CLI-First
//! control plane: every adapter spawns a turn-scoped [`crate::tool_transport`]
//! socket and `berry` on `PATH` talks to it. This module owns the words that
//! point each agent at that CLI — the same guidance for Claude, Codex, ACP and
//! Pi, plus the per-turn title steer for Claude (the only flavor that renames
//! through `change_title`).

use crate::adapter::TurnContext;

const ORDINARY_GUIDANCE_HEADER: &str = "\
## Berry platform tools

The `berry` CLI is on `PATH` and authenticated for this session through the runner's local tool transport. Use it (via Bash) whenever platform tools are needed; do not configure any tool server or pass credentials yourself.

- List the tools available to this session: `berry catalog`
- Call any tool by canonical name: `berry call <tool> --args '<json>'`
- Peers: `berry peer list`, `berry peer inspect <id-prefix>`, `berry peer ping <id-prefix> \"<message>\"`, `berry peer spawn \"<message>\" [--name ...] [--agent ...] [--cwd ...]`
- Notify the owner: `berry notify \"<message>\" [--title \"<title>\"]`; ask the user: `berry ask \"<prompt>\" [--option ...]`
- Skills and workspace search: `berry skill list`, `berry skill lookup <name>`, `berry find <query>`, `berry grep <query>`
- Files and media (videos, images, GIFs, audio, PDF/ZIP/APK): `berry-bot send <path...>` (aliases: `berry send <path...>`, `berry send-file <path>`, `berry display-image <path>`), `berry file put <path>`, `berry file get <id>`, `berry file ls`
- Inspect local files: `berry machine-local-read --kind directory [--path <dir>]`, `berry machine-local-read --kind files --path <file>` (or no path to list files), `berry machine-local-read --kind git_diff [--path <file>]` (tool `machine_local_read`)
- Other self tools: `berry session jobs`, `berry tasks --action list`, `berry goal --action show`, `berry search <query>`, `berry machines`

Tools that need human approval exit with code 2 and report `pending_approval`; do not retry them in a loop — the owner must approve the call first.";

const TITLE_GUIDANCE_LINE: &str = "- Rename this chat: `berry session title \"<title>\"`";

const BOT_GUIDANCE_HEADER: &str = "\
## Berry bot tools

The `berry` CLI is on `PATH` and authenticated for this bot home chat through the runner's local tool transport. Use it (via Bash) whenever bot tools are needed; do not configure any tool server or pass credentials yourself.

- List the tools available to this session: `berry catalog`
- Call any tool by canonical name: `berry call <tool> --args '<json>'`
- Ledger: `berry bot-item --action list` (alias `berry bot_item`; also `show`, `add`, `set`, `done`, `ask`, `comment`)
- Schedules: `berry bot-task --action list` (alias `berry bot_task`; also `add`, `pause`, `resume`, `delete`)
- Inspect local files: `berry machine-local-read --kind directory [--path <dir>]` (alias `berry machine_local_read`; also `files`, `git_diff`)
- Peers: `berry peer list`, `berry peer inspect <id-prefix>`, `berry peer ping <id-prefix> \"<message>\"`, `berry peer spawn \"<message>\" [--name ...] [--agent ...] [--cwd ...] [--machine ...]`
- Answer a worker request: `berry call answer_peer --args '{\"sessionIdPrefix\":\"<id-prefix>\",\"requestId\":\"<requestId>\",\"decision\":\"allow_once\"}'` (or `approve`/`deny`/`answers`)
- Notify the owner: `berry notify \"<message>\" [--title \"<title>\"]`
- Skills and workspace search: `berry skill list`, `berry skill lookup <name>`, `berry find <query>`, `berry grep <query>`
- Files and media (videos, images, GIFs, audio, PDF/ZIP/APK): `berry-bot send <path...>` (aliases: `berry send <path...>`, `berry send-file <path>`, `berry display-image <path>`), `berry file put <path>`, `berry file get <id>`, `berry file ls`

Tools that need human approval exit with code 2 and report `pending_approval`; do not retry them in a loop — the owner must approve the call first.";

/// The CLI guidance for an ordinary session. `title_tool` is true for the
/// agent that renames itself through `change_title` (Claude).
pub fn ordinary_guidance(title_tool: bool) -> String {
    const CLOSING: &str = "Tools that need human approval exit with code 2 and report `pending_approval`; do not retry them in a loop \u{2014} the owner must approve the call first.";
    let body = ORDINARY_GUIDANCE_HEADER.replace(CLOSING, "");
    let mut text = body.trim_end().to_string();
    if title_tool {
        text.push('\n');
        text.push_str(TITLE_GUIDANCE_LINE);
    }
    text.push_str("\n\n");
    text.push_str(CLOSING);
    text
}

/// The CLI guidance for a bot's home chat.
pub fn bot_guidance() -> String {
    BOT_GUIDANCE_HEADER.to_string()
}

/// The pointer in an agent's system prompt for `change_title` through the
/// `berry` CLI, in the hub's per-turn rule.
pub fn title_steer(per_turn: bool) -> String {
    if per_turn {
        "Per-turn title updates are enabled for this hub: before finishing each user turn, \
         run `berry session title \"<title>\"` with a concise task title (eight words or fewer, in the \
         conversation's language) that reflects the current focus of the conversation. \
         Rewrite the title every turn, even when the focus has shifted only slightly, and do \
         not skip turns. If a call fails, finish the turn normally without retrying more than \
         once."
            .to_string()
    } else {
        "Set the chat title once with `berry session title \"<title>\"` when the task is clear; \
         rename only if the goal changes substantially."
            .to_string()
    }
}

/// The CLI guidance for this turn, or `None` when no tool transport was
/// started (no hub origin or no session token): the agent then has no
/// authenticated `berry` CLI to use.
pub fn session_guidance(ctx: &TurnContext, transport_active: bool) -> Option<String> {
    if !transport_active {
        return None;
    }
    if ctx.bot.is_some() {
        Some(bot_guidance())
    } else if let Some(tools) = ctx.tools.as_ref() {
        let mut guidance = ordinary_guidance(tools.title_tool);
        if tools.title_tool {
            guidance.push_str("\n\n");
            guidance.push_str(&title_steer(tools.title_per_turn));
        }
        Some(guidance)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordinary_guidance_points_at_the_berry_cli_and_not_a_tool_server() {
        let text = ordinary_guidance(true);
        for expected in [
            "`berry catalog`",
            "`berry call <tool> --args '<json>'`",
            "`berry session title \"<title>\"`",
            "`berry peer spawn",
            "`berry notify",
            "`berry ask",
            "`berry send-file <path>`",
            "`berry display-image <path>`",
            "`berry machine-local-read --kind directory",
            "pending_approval",
        ] {
            assert!(text.contains(expected), "missing {expected}: {text}");
        }
        for forbidden in ["mcp", "MCP", "mcp__berry", "change_title tool"] {
            assert!(!text.contains(forbidden), "leftover {forbidden}: {text}");
        }
        let no_title = ordinary_guidance(false);
        assert!(
            !no_title.contains("berry session title"),
            "non-title flavors are not told to rename: {no_title}"
        );
    }

    #[test]
    fn bot_guidance_mentions_ledger_and_answer_peer() {
        let text = bot_guidance();
        for expected in [
            "bot_item",
            "bot_task",
            "answer_peer",
            "`berry peer spawn",
            "`berry bot-item --action list`",
            "`berry bot-task --action list`",
        ] {
            assert!(text.contains(expected), "missing {expected}: {text}");
        }
        assert!(!text.contains("mcp"), "{text}");
    }

    #[test]
    fn title_steer_names_the_cli_command_and_the_hub_rule() {
        let stock = title_steer(false);
        let per_turn = title_steer(true);
        assert!(
            stock.contains("`berry session title \"<title>\"`"),
            "{stock}"
        );
        assert!(
            per_turn.contains("`berry session title \"<title>\"`"),
            "{per_turn}"
        );
        assert!(
            per_turn.contains("Rewrite the title every turn"),
            "{per_turn}"
        );
        assert_ne!(stock, per_turn);
        assert!(!stock.contains("mcp__berry"), "{stock}");
    }
}
