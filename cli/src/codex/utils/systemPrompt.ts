/**
 * Codex-specific system prompt for local mode.
 *
 * This prompt instructs Codex to call the berry__change_title function
 * to set appropriate chat session titles.
 */

import { trimIdent } from '@/utils/trimIdent';
import { buildSessionCitationSteerInstruction, SESSION_CITATION_DISABLED_STEER } from '@berry/protocol/sessionCitation';
import { isPeerToolsDisabled } from '@/modules/common/peerTools';
import { withSessionJobInstruction } from '@/modules/common/sessionJobInstruction';
import { withSessionSummaryInstruction } from '@/modules/common/sessionSummaryInstruction';
import { buildPerTurnTitleParagraph, buildTitleSteer, isAutoTitlePerTurnEnabled } from '@/modules/common/titleInstruction';

/**
 * Title instruction for Codex to call the berry-bot MCP tool (per-turn mode off —
 * kept verbatim as the default so off-mode prompts stay byte-identical).
 * Note: Codex exposes MCP tools under the `functions.` namespace,
 * so the tool is called as `functions.berry__change_title`.
 */
function buildCodexTitleInstruction(env: NodeJS.ProcessEnv): string {
    return trimIdent(`
    ${buildTitleSteer('functions.berry__change_title (or its available alias)', env)}
    ${isPeerToolsDisabled(env) ? SESSION_CITATION_DISABLED_STEER : buildSessionCitationSteerInstruction({
        inspectTool: 'functions.berry__inspect_peer',
    })}
`);
}

/**
 * Import-time snapshot resolved from process.env only; does not reflect the
 * hub toggle applied at session bootstrap. Kept for existing tests — use
 * getCodexSystemPrompt(env) in production paths.
 *
 * @deprecated use getCodexSystemPrompt(env)
 */
export const TITLE_INSTRUCTION = buildCodexTitleInstruction(process.env)

/**
 * Per-turn variant: swaps the sparing block for the shared rewrite steer
 * (keeps the Codex alias hint) while display/citation blocks stay put.
 */
function buildPerTurnTitleInstruction(env: NodeJS.ProcessEnv): string {
    return trimIdent(`
    ${buildPerTurnTitleParagraph('functions.berry__change_title (or its available alias)')}
    ${isPeerToolsDisabled(env) ? SESSION_CITATION_DISABLED_STEER : buildSessionCitationSteerInstruction({
        inspectTool: 'functions.berry__inspect_peer',
    })}
`);
}

/**
 * The system prompt to inject via developer_instructions in local mode.
 * Session-summary contract, the per-turn title steer, and the peer steer are
 * resolved at call time (hub toggles / env).
 */
export function getCodexSystemPrompt(env: NodeJS.ProcessEnv = process.env): string {
    const base = isAutoTitlePerTurnEnabled(env)
        ? buildPerTurnTitleInstruction(env)
        : buildCodexTitleInstruction(env);
    return withSessionSummaryInstruction(withSessionJobInstruction(base), env);
}

/**
 * @deprecated Import-time snapshot; use getCodexSystemPrompt(env).
 */
export const codexSystemPrompt = TITLE_INSTRUCTION
