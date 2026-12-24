import { trimIdent } from "@/utils/trimIdent";
import { buildSessionCitationSteerInstruction, SESSION_CITATION_DISABLED_STEER } from "@berry/protocol/sessionCitation";
import { isPeerToolsDisabled } from "@/modules/common/peerTools";
import { shouldIncludeCoAuthoredBy } from "./claudeSettings";
import { withSessionJobInstruction } from "@/modules/common/sessionJobInstruction";
import { withSessionSummaryInstruction } from "@/modules/common/sessionSummaryInstruction";
import { buildTitleSteer } from "@/modules/common/titleInstruction";

/**
 * Stock (per-turn mode off) title steer, kept verbatim so off-mode prompts
 * stay byte-identical to the pre-toggle constant.
 */
/**
 * Base system prompt shared across all configurations. The pointer to the title tool and the peer steer are
 * resolved at call time so the hub toggles applied at session bootstrap (after module import) are honored.
 */
function buildBaseSystemPrompt(env: NodeJS.ProcessEnv): string {
    return trimIdent(`
    ${buildTitleSteer('mcp__berry__change_title', env)}
    ${isPeerToolsDisabled(env) ? SESSION_CITATION_DISABLED_STEER : buildSessionCitationSteerInstruction({
        inspectTool: 'mcp__berry__inspect_peer',
    })}
`);
}

/**
 * Co-authored-by credits to append when enabled
 */
const CO_AUTHORED_CREDITS = (() => trimIdent(`
    When making commit messages, you SHOULD also give credit to Berry Bot like so:

    <main commit message>

    via [Berry Bot](https://github.com/miuiadmin/berry-bot)

    Co-Authored-By: Berry Bot <miuiadmin@users.noreply.github.com>
`))();

/**
 * Resolve the Claude append-system-prompt text.
 * Co-Authored-By is read once from Claude settings; session-summary
 * contract, the per-turn title steer, and the peer steer are resolved at
 * call time so hub toggles / env apply after session bootstrap.
 */
export function getSystemPrompt(env: NodeJS.ProcessEnv = process.env): string {
    const includeCoAuthored = shouldIncludeCoAuthoredBy();
    const base = includeCoAuthored
        ? buildBaseSystemPrompt(env) + '\n\n' + CO_AUTHORED_CREDITS
        : buildBaseSystemPrompt(env);
    return withSessionSummaryInstruction(withSessionJobInstruction(base), env);
}
