import chalk from 'chalk'
import { initializeToken } from '@/ui/tokenInit'
import { maybeAutoStartServer } from '@/utils/autoStartServer'
import { authAndSetupMachineIfNeeded } from '@/ui/auth'
import { getPermissionModesForFlavor } from '@berry/protocol/modes'
import type { Flavors, PermissionModeOf } from '@berry/protocol/types'
import { parseRemoteAgentCommandOptions } from './agentCommandOptions'
import type { CommandDefinition } from './types'

export function parseHermesCommandOptions(commandArgs: string[]) {
    const options = parseRemoteAgentCommandOptions(commandArgs, getPermissionModesForFlavor('hermes') as readonly PermissionModeOf<typeof Flavors.hermes>[], ['remote'])
    if (options.effort || options.modelReasoningEffort) {
        throw new Error('Hermes effort is configured by the Hermes agent')
    }
    return { ...options, startingMode: 'remote' as const }
}

export const hermesCommand: CommandDefinition = {
    name: 'hermes',
    requiresRuntimeAssets: true,
    run: async ({ commandArgs }) => {
        try {
            const options = parseHermesCommandOptions(commandArgs)
            await initializeToken()
            await maybeAutoStartServer()
            await authAndSetupMachineIfNeeded()

            const { runHermes } = await import('@/hermes/runHermes')
            await runHermes(options)
        } catch (error) {
            console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
            if (process.env.DEBUG) console.error(error)
            process.exit(1)
        }
    }
}
