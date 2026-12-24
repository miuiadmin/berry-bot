import { trimIdent } from '@/utils/trimIdent';
import { buildPerTurnTitleParagraph, buildTitleInstruction, isAutoTitlePerTurnEnabled } from './titleInstruction';

/** Shell fallback for `berry-bot doctor inline-media` only — not injected into agent prompts. */
export const INLINE_MEDIA_SHELL_FALLBACK = trimIdent(`
    If display_image / display_video / display_media tools are not in your tool list, inline media via shell from the Berry Bot repo (needs bun + @modelcontextprotocol/sdk):
    cd <berry-bot-repo-root> && bun scripts/tooling/berry-bot-display-image.mjs <berry-bot-session-id-prefix> <absolute-file-path> "title"
    Use the Berry Bot session uuid prefix from the web URL /sessions/<uuid> (first 8 chars), not cursorSessionId or other agent-native ids.
    Run berry-bot doctor inline-media to list active bridges and copy the exact command.
`);

/**
 * Title instructions for OpenCode first-prompt /
 * berry-bot-instructions.md. Cursor uses native MCP overlay + tool descriptions instead
 * (no user-turn prepend — that path was prompt-taint).
 */
export const BERRY_MCP_BRIDGE_PROMPT = buildTitleInstruction('berry_change_title');

/**
 * Per-turn aware bridge prompt: with the toggle on, the stock title pointer
 * is swapped for the shared rewrite steer (same tool id). Off-mode returns
 * the constant above byte-identically.
 */
export function buildBerryMcpBridgePrompt(env: NodeJS.ProcessEnv = process.env): string {
    if (!isAutoTitlePerTurnEnabled(env)) {
        return BERRY_MCP_BRIDGE_PROMPT;
    }
    return trimIdent(`
    ${buildPerTurnTitleParagraph('berry_change_title')}
`);
}
