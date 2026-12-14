import chalk from 'chalk'
import type { CommandDefinition } from './types'

export const notifyCommand: CommandDefinition = {
    name: 'notify',
    requiresRuntimeAssets: true,
    run: async () => {
        console.error(chalk.red('The `berry-bot notify` command is not available in direct-connect mode.'))
        console.error(chalk.gray('Use Telegram notifications from berry-hub instead.'))
        process.exit(1)
    }
}
