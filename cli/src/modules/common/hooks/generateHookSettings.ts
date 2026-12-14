import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import { getHappyCliCommand } from '@/utils/spawnHappyCLI';
import { shellJoin } from '@/modules/common/shellQuote';
import { LOCAL_PERMISSION_TIMEOUT_SECONDS } from '@/claude/utils/localPermissionProtocol';

type HookCommandConfig = {
    matcher?: string;
    hooks: Array<{
        type: 'command';
        command: string;
        /** Per-command timeout in SECONDS (claude's hook schema). */
        timeout?: number;
    }>;
};

export type HookSettings = {
    hooksConfig?: {
        enabled?: boolean;
    };
    env?: Record<string, string>;
    hooks: {
        SessionStart: HookCommandConfig[];
        PreCompact: HookCommandConfig[];
        UserPromptSubmit?: HookCommandConfig[];
        PreToolUse?: HookCommandConfig[];
        PermissionRequest?: HookCommandConfig[];
        PostModelSwitch?: HookCommandConfig[];
        PostToolUse?: HookCommandConfig[];
        PostToolUseFailure?: HookCommandConfig[];
        Stop?: HookCommandConfig[];
        StopFailure?: HookCommandConfig[];
        SessionEnd?: HookCommandConfig[];
    };
};

export type HookSettingsOptions = {
    filenamePrefix: string;
    logLabel: string;
    hooksEnabled?: boolean;
    /**
     * Also forward UserPromptSubmit and PreToolUse hooks. Unlike SessionStart,
     * their payloads carry `permission_mode`, letting Berry Bot track the mode the
     * user picks inside the interactive TUI (shift+tab). PostModelSwitch
     * tracks /model switches for the local context window. Keep this off for
     * the remote SDK process: these hooks block Claude while the forwarder runs,
     * and remote permission state is owned by the hub/RPC path anyway.
     */
    trackPermissionMode?: boolean;
    /** Mirror main-session permissions without suppressing the native dialog. Local only. */
    includeLocalPermissions?: boolean;
    /** Per-session environment variables (e.g. model catalog gateway + key). Never logged. */
    env?: Record<string, string>;
};

export function buildHookSettings(
    command: string,
    hooksEnabled?: boolean,
    trackPermissionMode?: boolean,
    includeLocalPermissions?: boolean,
    env?: Record<string, string>
): HookSettings {
    const commandHook = {
        hooks: [
            {
                type: 'command' as const,
                command
            }
        ]
    };
    const hooks: HookSettings['hooks'] = {
        SessionStart: [{ matcher: '*', ...commandHook }],
        // One source for automatic starts in both SDK and interactive modes.
        // Manual /compact already announces its start in claudeRemote.
        PreCompact: [{ matcher: 'auto', ...commandHook }]
    };
    if (trackPermissionMode || includeLocalPermissions) {
        hooks.UserPromptSubmit = [commandHook];
        hooks.PreToolUse = [{ matcher: '*', ...commandHook }];
        hooks.PostModelSwitch = [commandHook];
    }

    if (includeLocalPermissions) {
        hooks.PermissionRequest = [{
            matcher: '*',
            hooks: [{ type: 'command', command, timeout: LOCAL_PERMISSION_TIMEOUT_SECONDS }]
        }];
        hooks.PostToolUse = [{ matcher: '*', ...commandHook }];
        hooks.PostToolUseFailure = [{ matcher: '*', ...commandHook }];
        hooks.Stop = [commandHook];
        hooks.StopFailure = [commandHook];
        hooks.SessionEnd = [{ matcher: '*', ...commandHook }];
    }

    const settings: HookSettings = { hooks };
    if (hooksEnabled !== undefined) {
        settings.hooksConfig = {
            enabled: hooksEnabled
        };
    }
    if (env && Object.keys(env).length > 0) {
        settings.env = { ...env };
    }

    return settings;
}

/** Where a session's hook settings files live (one per session wrapper, removed when it closes). */
export function hookSettingsDir(): string {
    return join(configuration.happyHomeDir, 'tmp', 'hooks');
}

export function generateHookSettingsFile(
    port: number,
    token: string,
    options: HookSettingsOptions
): string {
    const hooksDir = hookSettingsDir();
    mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
    try {
        chmodSync(hooksDir, 0o700);
    } catch {
        // Best-effort on filesystems that ignore POSIX modes (e.g. Windows).
    }

    const filename = `${options.filenamePrefix}-${process.pid}.json`;
    const filepath = join(hooksDir, filename);

    const { command, args } = getHappyCliCommand([
        'hook-forwarder',
        '--flavor', 'claude',
        '--port',
        String(port),
        '--token',
        token
    ]);
    const hookCommand = shellJoin([command, ...args]);

    const settings = buildHookSettings(
        hookCommand,
        options.hooksEnabled,
        options.trackPermissionMode,
        options.includeLocalPermissions,
        options.env
    );

    writeFileSync(filepath, JSON.stringify(settings, null, 4), { encoding: 'utf8', mode: 0o600 });
    try {
        chmodSync(filepath, 0o600);
    } catch {
        // Best-effort on filesystems that ignore POSIX modes.
    }
    logger.debug(`[${options.logLabel}] Created hook settings file: ${filepath}`);

    return filepath;
}

/**
 * Atomically replace the `env` block of an existing hook settings file while
 * keeping its hooks and other top-level fields intact. Mode stays 0600 because
 * `env` may carry an API key.
 */
export function rewriteHookSettingsEnv(filepath: string, env: Record<string, string>): void {
    let parsed: Record<string, unknown>;
    try {
        const raw = readFileSync(filepath, 'utf8');
        const value: unknown = JSON.parse(raw);
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
            throw new Error('Invalid hook settings');
        }
        parsed = { ...(value as Record<string, unknown>) };
    } catch {
        throw new Error('Could not read hook settings file');
    }

    if (Object.keys(env).length > 0) {
        parsed.env = { ...env };
    } else {
        delete parsed.env;
    }

    const tmpPath = `${filepath}.tmp-${randomUUID()}`;
    try {
        writeFileSync(tmpPath, JSON.stringify(parsed, null, 4), { encoding: 'utf8', mode: 0o600 });
        try {
            chmodSync(tmpPath, 0o600);
        } catch {
            // Best-effort on filesystems that ignore POSIX modes.
        }
        renameSync(tmpPath, filepath);
    } catch {
        try {
            if (existsSync(tmpPath)) unlinkSync(tmpPath);
        } catch {
            // ignore cleanup errors
        }
        throw new Error('Could not update hook settings file');
    }
}

export function cleanupHookSettingsFile(filepath: string, logLabel: string): void {
    try {
        if (existsSync(filepath)) {
            unlinkSync(filepath);
            logger.debug(`[${logLabel}] Cleaned up hook settings file: ${filepath}`);
        }
    } catch (error) {
        logger.debug(`[${logLabel}] Failed to cleanup hook settings file: ${error}`);
    }
}
