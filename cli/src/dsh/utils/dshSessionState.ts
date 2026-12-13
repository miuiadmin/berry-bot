import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveDshHome } from './dshSessionLog'

/** The provider and the model a dsh session was last run on, as dsh keeps them. */
export type DshLastUsedModel = { provider: string; model: string }

/** The sessions's own record of where it resumes: the selection it has not run on yet (`pending`), if any, then the one it last ran (`lastUsed`). */
export type DshModelSelection = { pending: DshLastUsedModel | null; lastUsed: DshLastUsedModel | null }

/**
 * Read dsh's own record of what a session last ran on. Its project cache
 * (`storages/session_projcache/sessions/<id>.json`) keeps
 * `modelSelection.lastUsed` (`{ provider, model }`), and `session/resume`
 * opens the session on that provider, by name: one the route table does not
 * define, and the session does not open at all ("no adapter registered for
 * provider …" — 2026-12-09, live; and 2026-12-10 for two sessions the hub
 * had just opened again). dsh's files are read here, never written; one that
 * is not there, or not as expected, says nothing.
 */
export async function readDshLastUsedModel(
    dshSessionId: string,
    env: NodeJS.ProcessEnv = process.env,
    home?: string
): Promise<DshLastUsedModel | null> {
    return (await readDshModelSelection(dshSessionId, env, home)).lastUsed
}

/**
 * What dsh keeps of where a session resumes. It opens the session on `pending ?? lastUsed`: `pending` is a
 * selection made and not run on yet (the model kept what was picked for it), and it outranks `lastUsed` until
 * a request header matches it. Both names are wanted — one of them may be one the route table no longer has.
 */
export async function readDshModelSelection(
    dshSessionId: string,
    env: NodeJS.ProcessEnv = process.env,
    home?: string
): Promise<DshModelSelection> {
    const nothing: DshModelSelection = { pending: null, lastUsed: null }
    if (!/^[A-Za-z0-9_-]+$/.test(dshSessionId)) return nothing
    const path = join(resolveDshHome(env, home), 'storages', 'session_projcache', 'sessions', `${dshSessionId}.json`)
    let value: unknown
    try {
        const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
        value = (parsed as { record?: { rows?: { modelSelection?: { val?: unknown } } } } | null)?.record?.rows?.modelSelection?.val
    } catch {
        return nothing
    }
    if (typeof value !== 'object' || value === null) return nothing
    const pick = (candidate: unknown): DshLastUsedModel | null => {
        if (typeof candidate !== 'object' || candidate === null) return null
        const { provider, model } = candidate as { provider?: unknown; model?: unknown }
        if (typeof provider !== 'string' || provider.length === 0 || typeof model !== 'string' || model.length === 0) return null
        return { provider, model }
    }
    const { pending, lastUsed } = value as { pending?: unknown; lastUsed?: unknown }
    return { pending: pick(pending), lastUsed: pick(lastUsed) }
}
