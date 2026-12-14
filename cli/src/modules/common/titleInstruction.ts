/**
 * The `change_title` tool: its description, the pointer to it in each agent's prompt, and this fork's
 * per-turn mode.
 *
 * Upstream keeps the rule of when to rename in the tool's description (`CHANGE_TITLE_TOOL_DESCRIPTION`) and
 * puts a one-line pointer in the prompt (`buildTitleInstruction`).
 *
 * The stock rule tells agents to call change_title "sparingly", so session titles drift stale on long,
 * evolving conversations. When the operator opts in to per-turn mode (hub settings toggle or env), both the
 * description and the pointer are swapped for a per-turn rewrite steer (`buildTitleSteer` and
 * `buildChangeTitleToolDescription` resolve the mode; nothing else needs to know about it).
 *
 * Resolution order for the toggle:
 * 1. Explicit `BERRY_AUTO_TITLE_PER_TURN` env (0|false|off|no → off; anything else → on)
 * 2. Hub preference applied via `applyHubAutoTitlePerTurn` (from session bootstrap)
 * 3. Default: off (stock rule, matches upstream behavior)
 *
 * Hub-side manual renames set `metadata.nameLocked`; the hub keeps the pinned
 * name over agent writes until per-turn mode is re-enabled (which clears every
 * lock). Nothing here needs to track that — this module only shapes prompts.
 */

/** MCP `change_title` tool description (stock mode). When to rename belongs here, not in every agent's prompt. */
export const CHANGE_TITLE_TOOL_DESCRIPTION =
    'Change the title of the current Berry Bot chat session. ' +
    'Call once when the user\'s primary objective is clear; use a concise task title. ' +
    'Do not rename for routine progress, substeps, implementation details, or slightly better wording. ' +
    'Rename only when the objective changes substantially and the existing title would be misleading.'

/** MCP `change_title` tool description (per-turn mode). */
export const CHANGE_TITLE_TOOL_DESCRIPTION_PER_TURN =
    'Change the title of the current Berry Bot chat session. Per-turn mode is enabled: call this at the end of every user turn ' +
    'with a concise task title (eight words or fewer, in the conversation\'s language) reflecting the current focus, ' +
    'rewriting the title even when the focus has shifted only slightly.'

/** Always-on pointer: agents that list MCP tools by name only need a reason to call this one. */
export function buildTitleInstruction(tool: string): string {
    return `Set the chat title once with ${tool} when the task is clear; rename only if the goal changes substantially.`
}

let hubPreference: boolean | undefined

/** Apply the hub-resolved toggle from session create/get bootstrap. */
export function applyHubAutoTitlePerTurn(enabled: boolean): void {
    hubPreference = enabled
}

/** Test-only: clear hub preference between cases. */
export function resetAutoTitlePerTurnForTests(): void {
    hubPreference = undefined
}

export function isAutoTitlePerTurnEnabled(
    env: NodeJS.ProcessEnv = process.env
): boolean {
    const raw = env.BERRY_AUTO_TITLE_PER_TURN
    if (raw !== undefined && raw !== '') {
        const normalized = raw.trim().toLowerCase()
        return !(normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'no')
    }
    return hubPreference === true
}

/**
 * Per-turn mode steer: agents rewrite the session title at the end of every
 * user turn, even when the focus has shifted only slightly. Single line —
 * flavors interpolate it where their stock pointer sits.
 */
export function buildPerTurnTitleParagraph(changeTitleTool: string): string {
    return `Per-turn title updates are enabled for this hub: before finishing each user turn, call the tool "${changeTitleTool}" with a concise task title (eight words or fewer, in the conversation's language) that reflects the current focus of the conversation. Rewrite the title every turn, even when the focus has shifted only slightly, and do not skip turns. If a call fails, finish the turn normally without retrying more than once.`
}

/** The pointer for the mode this session runs in. */
export function buildTitleSteer(tool: string, env: NodeJS.ProcessEnv = process.env): string {
    return isAutoTitlePerTurnEnabled(env) ? buildPerTurnTitleParagraph(tool) : buildTitleInstruction(tool)
}

/** The `change_title` tool description for the mode this session runs in. */
export function buildChangeTitleToolDescription(env: NodeJS.ProcessEnv = process.env): string {
    return isAutoTitlePerTurnEnabled(env) ? CHANGE_TITLE_TOOL_DESCRIPTION_PER_TURN : CHANGE_TITLE_TOOL_DESCRIPTION
}
