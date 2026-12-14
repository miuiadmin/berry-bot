#!/usr/bin/env bun

import { adoptLegacyEnvironment } from './runtime/compatibility'
import { handleDisclaimExecEntry, takeDisclaimFallbackNote } from './runtime/disclaimExec'

async function main(): Promise<void> {
    // Before the CLI module graph loads: the macOS responsibility re-exec must
    // happen before any module side effects.
    adoptLegacyEnvironment(process.env)
    await handleDisclaimExecEntry()
    const fallbackNote = takeDisclaimFallbackNote()
    // Dependency-free, so `--help` and `--version` work even when BERRY_HOME cannot be created.
    const { captureLauncherPid } = await import('./runtime/launcherPid')
    captureLauncherPid()
    const { runCli } = await import('./commands/runCli')
    if (fallbackNote) {
        try {
            // The logger creates BERRY_HOME; the note is best effort.
            const { logger } = await import('./ui/logger')
            logger.debug(`[WARN] [DISCLAIM] ${fallbackNote}`)
        } catch {
            // The note already went to stderr when the disclaim failed.
        }
    }
    await runCli()
}

void main()
