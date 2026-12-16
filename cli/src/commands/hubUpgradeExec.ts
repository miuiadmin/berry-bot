import type { CommandDefinition, CommandContext } from './types'

/**
 * `berry-bot hub-upgrade-exec <plan.json>` — the detached swap executor.
 *
 * Called by the hub's upgrade service through systemd-run (or a detached
 * spawn), never by hand: the plan is written by a hub that verified the
 * target, and the executor exists so the swap survives the hub it replaces.
 * Everything it does — gate, backup, stop, replace, start, verify, ungate —
 * and the receipt it leaves, live in `hub/src/hubUpgrade/executor.ts`.
 */
export const hubUpgradeExecCommand: CommandDefinition = {
    name: 'hub-upgrade-exec',
    requiresRuntimeAssets: false,
    hidden: true,
    run: async ({ commandArgs }: CommandContext) => {
        const { runHubUpgradeExec } = await import('berry-hub/hubUpgrade/executor')
        const code = await runHubUpgradeExec(commandArgs)
        process.exit(code)
    },
}
