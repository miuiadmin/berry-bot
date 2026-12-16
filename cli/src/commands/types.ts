export type CommandContext = {
    args: string[]
    subcommand?: string
    commandArgs: string[]
}

export type CommandDefinition = {
    name: string
    requiresRuntimeAssets: boolean
    /** Internal commands (spawned by the hub, not typed by a person) stay out of help output. */
    hidden?: boolean
    run: (context: CommandContext) => Promise<void>
}
