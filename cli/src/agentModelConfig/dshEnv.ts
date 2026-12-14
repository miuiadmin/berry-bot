import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { resolveDshLaunch } from './dshConfig'

/** Where the DSH overlay lives under the runner's state directory. */
export function managedDshOverlayPath(baseDir: string): string {
    return join(baseDir, 'dsh-overlay.yml')
}

function withDshOverlayEnv(
    baseEnv: NodeJS.ProcessEnv,
    overlayPath: string
): NodeJS.ProcessEnv {
    if (!overlayFilePresent(overlayPath)) return baseEnv
    return appendDshPatches(baseEnv, [overlayPath])
}

function overlayFilePresent(overlayPath: string): boolean {
    try {
        return existsSync(overlayPath) && statSync(overlayPath).isFile()
    } catch {
        return false
    }
}

function appendDshPatches(baseEnv: NodeJS.ProcessEnv, overlayPaths: string[]): NodeJS.ProcessEnv {
    const launch = resolveDshLaunch(baseEnv)
    if (!launch.supported) return baseEnv
    const patches = overlayPaths.flatMap((overlayPath) => ['--patch', overlayPath])
    return {
        ...baseEnv,
        BERRY_DSH_ACP_ARGS_JSON: JSON.stringify([...launch.args, ...patches]),
    }
}

/**
 * The environment dsh is started in. When the runner has written a hub
 * overlay, the launch arguments get `--patch <overlay>` appended; everything
 * else is the same. The overlay is looked up on disk at every start, so a
 * session's own process (which inherits the runner's environment, not its
 * memory) sees it too, and a removed overlay stops being used at once.
 *
 * The environment the runner itself runs in is never changed: no
 * `DEEPSEEK_*` variable is added, removed or replaced here.
 */
export function withDshManagedModelConfigEnv(
    baseEnv: NodeJS.ProcessEnv,
    overlayPath: string
): NodeJS.ProcessEnv {
    return withDshOverlayEnv(baseEnv, overlayPath)
}

/**
 * The environment for a dsh that also mounts the model catalog's routes.
 * dsh applies `--patch` files in order and each one replaces whole plugin
 * rows, so the two overlays are appended one after the other: the machine's
 * own (`dsh-overlay.yml`: `llm-deepseek`, `acp`, `agent-default-model`) as
 * {@link withDshManagedModelConfigEnv} would add it, then the catalog's.
 * The catalog's holds the `llm-pi-ai` row (never on a machine whose own
 * routes another tool wrote), and the `llm` row when it repeats the
 * machine's own fixed route with more models, or points that route at the
 * session's proxy: the catalog's row is then the last word on it. A file
 * that does not exist is left out.
 */
export function withCatalogDshOverlayEnv(
    baseEnv: NodeJS.ProcessEnv,
    catalogOverlayPath: string,
    machineOverlayPath?: string
): NodeJS.ProcessEnv {
    const present = [machineOverlayPath, catalogOverlayPath].filter(
        (overlayPath): overlayPath is string => typeof overlayPath === 'string' && overlayFilePresent(overlayPath)
    )
    if (present.length === 0) return baseEnv
    return appendDshPatches(baseEnv, present)
}
