import { randomUUID } from 'node:crypto'
import { writeSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Readable } from 'node:stream'
import {
    CLAUDE_LAUNCH_ENV_KEY_SET,
    DSH_DEFAULT_PROTOCOL,
    DSH_PROTOCOLS,
    dshRouteAddress,
    findInlineSecret,
    type SessionLaunchPlan,
} from '@berry/protocol/modelCatalog'
import { configuration } from '@/configuration'
import { logger } from '@/ui/logger'
import type { DshModelEntry } from '@berry/protocol/agentModelConfig'
import { DSH_PLUGIN_IDS, serializeDshOverlay } from './dshConfig'
import { resolveLaunchForThisWrapper } from './launchResolution'

/**
 * Where a runner of the previous build put the hub's plan. The operating
 * system keeps a process's initial environment for as long as the process
 * lives, and any process of the same user can read it, so no runner writes it
 * any more: the plan goes in over the wrapper's standard input
 * (`launchHandover`). It is read back here, during the upgrade window only,
 * for a wrapper that such a runner started. To be removed once no runner of
 * that build is left.
 */
export const BERRY_MODEL_LAUNCH_ENV = 'BERRY_MODEL_LAUNCH'

/**
 * How the runner says that the plan is on the wrapper's standard input: it
 * sets this when it starts the wrapper with a pipe there and writes the plan
 * into it. The wrapper reads its standard input only when this is set:
 * started any other way (from a terminal, by a test, by anything that does
 * not end what it pipes there), standard input is nobody's to read, and
 * reading it would wait for an end that never comes.
 *
 * No secret, but it must not outlive the reading: it is dropped from the
 * wrapper's environment as soon as the plan is read, because everything the
 * wrapper starts inherits that environment — the agent, its Bash tool, and
 * any `berry-bot` the agent runs there, which would take the mark for its own and
 * read its own standard input, a pipe nobody ends.
 */
export const BERRY_MODEL_LAUNCH_VIA_STDIN_ENV = 'BERRY_MODEL_LAUNCH_VIA_STDIN'

/**
 * What the wrapper writes on its standard error once it has read its plan
 * from standard input, followed by how many bytes came (or "could not be
 * read"). The runner collects that standard error and goes by it: on Bun
 * (1.3.14, measured) a write into a pipe whose reader went away half-way is
 * reported as finished, with no error, so the stream alone cannot tell the
 * runner whether the plan arrived — only the wrapper can.
 */
export const LAUNCH_PLAN_READ_PREFIX = '[model-launch] launch plan read from standard input'

/** Whether the standard error stream's errors are already swallowed in this process (done once). */
let stderrErrorsSwallowed = false

function tellTheRunnerThePlanIsRead(status: string): void {
    // Written to the descriptor synchronously, inside the try: when the runner went before this was
    // read — a small plan sits in the pipe's buffer at once, and the runner may stop, hand over or
    // crash in the seconds the wrapper takes to load — the pipe is broken, and a synchronous write
    // throws here, where it is caught. The stream's write would have come back as an uncaught EPIPE
    // event, before any crash handler of the session's is registered, and taken the session down.
    // The stream's own errors are swallowed for good too, once, in case anything else writes to it.
    if (!stderrErrorsSwallowed) {
        stderrErrorsSwallowed = true
        process.stderr.on('error', () => undefined)
    }
    try {
        writeSync(2, `${LAUNCH_PLAN_READ_PREFIX}: ${status}\n`)
    } catch {
        // Nobody is listening (started by hand, or the runner went): nothing depends on it here.
    }
}

/** The most that is read from a wrapper's standard input as a plan. */
export const SESSION_LAUNCH_MAX_BYTES = 64 * 1024 * 1024

export type CatalogDshRoute = NonNullable<SessionLaunchPlan['dsh']>['routes'][number]

export const BERRY_HUB_ENTRY_ENV = 'BERRY_HUB_ENTRY'

/** Where a wrapper process is told to look for the hub's plan. */
export interface SessionLaunchSource {
    /** The runner's pipe: `process.stdin`, unless a test hands in another stream. */
    input?: Readable
    /**
     * Told, once standard input has been read, how many bytes of the plan
     * came (null: it could not be read). By default the runner is told, on
     * this process's standard error (`LAUNCH_PLAN_READ_PREFIX`).
     */
    planRead?: (bytes: number | null) => void
    env?: NodeJS.ProcessEnv
}

/**
 * Read a plan from the runner's pipe, to its end: what was read; `''` when
 * the pipe closed empty; `null` when it could not be read (the pipe broke)
 * or is more than `maxBytes`. A failure is said in one line that quotes
 * nothing — whether nothing coming is a failure is for the caller to say.
 */
export async function readPlanFromInput(input: Readable, maxBytes: number = SESSION_LAUNCH_MAX_BYTES): Promise<string | null> {
    const chunks: Buffer[] = []
    let total = 0
    try {
        for await (const chunk of input) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            total += buf.length
            if (total > maxBytes) {
                input.destroy?.()
                logger.warn(`[model-launch] Starting without the hub's launch plan: it is larger than ${maxBytes} bytes`)
                return null
            }
            chunks.push(buf)
        }
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code
        logger.warn(`[model-launch] Starting without the hub's launch plan: it could not be read${typeof code === 'string' ? ` (${code})` : ''}`)
        return null
    }
    return total > 0 ? Buffer.concat(chunks, total).toString('utf8') : ''
}

/**
 * Read the hub's session launch plan where the runner put it: on this
 * process's standard input, to its end — and only when the runner said so
 * (`BERRY_MODEL_LAUNCH_VIA_STDIN`); otherwise not one byte of standard input
 * is read. What was read is in this process's memory only and is written
 * nowhere.
 *
 * The hub's plan carries no key. What it needs of this machine — Claude Code's
 * key, when the session is to use a gateway this machine holds the key for —
 * is read here, into this process's memory. A plan that cannot be started on
 * this machine as asked, or that is not a plan, means no plan: the session
 * then runs on what the machine has.
 */
export async function readSessionLaunch(source: SessionLaunchSource = {}): Promise<SessionLaunchPlan | null> {
    const env = source.env ?? process.env
    let raw: unknown = null
    if (env[BERRY_MODEL_LAUNCH_VIA_STDIN_ENV] === '1') {
        try {
            const input = source.input ?? process.stdin
            // A keyboard is never read, whatever the environment says.
            if (!(input as { isTTY?: boolean }).isTTY) {
                raw = await readPlanFromInput(input)
                ;(source.planRead ?? ((bytes: number | null) => tellTheRunnerThePlanIsRead(bytes === null ? 'could not be read' : `${bytes} bytes`)))(
                    typeof raw === 'string' ? Buffer.byteLength(raw) : null
                )
                if (raw === '') {
                    // The runner said the plan would be here and nothing came (it went before the write, or the write broke): said, not passed over in silence.
                    logger.warn('[model-launch] Starting without the hub\'s launch plan: the runner said it would be on standard input, but nothing came')
                }
            }
        } finally {
            // The mark is for this process alone: nothing it starts may take it for its own.
            delete env[BERRY_MODEL_LAUNCH_VIA_STDIN_ENV]
        }
    }
    if (typeof raw !== 'string' || raw.length === 0) {
        // The upgrade window: a runner of the previous build started this wrapper and put the plan in its environment.
        raw = env[BERRY_MODEL_LAUNCH_ENV]
    }
    delete env[BERRY_MODEL_LAUNCH_ENV]
    if (typeof raw !== 'string' || raw.trim().length === 0) {
        return null
    }
    let parsedJson: unknown
    try {
        parsedJson = JSON.parse(raw)
    } catch {
        logger.warn('[model-launch] Starting without the hub\'s launch plan: it could not be read')
        return null
    }
    try {
        return await resolveLaunchForThisWrapper(parsedJson, env)
    } catch (error) {
        logger.warn(`[model-launch] Starting without the hub\'s launch plan: ${error instanceof Error ? error.message : String(error)}`)
        return null
    }
}

/**
 * Keep only whitelisted Claude launch environment keys from a launch plan so
 * an unexpected key can never overwrite unrelated wrapper/agent settings.
 * Empty strings are kept intentionally: they blank conflicting keys from
 * `~/.claude/settings.json` when merged via `--settings`.
 */
export function filterClaudeLaunchEnv(env: Record<string, string>): Record<string, string> {
    const filtered: Record<string, string> = {}
    for (const [key, value] of Object.entries(env)) {
        if (CLAUDE_LAUNCH_ENV_KEY_SET.has(key) && typeof value === 'string') {
            filtered[key] = value
        }
    }
    return filtered
}

/** What the hub says the machine's own dsh route lists: its configuration as the machine has it, with every model of the catalog. */
export type CatalogDshOwn = NonNullable<SessionLaunchPlan['dsh']>['own']
/** One of the machine's own `llm-pi-ai` routes as the wrapper writes it back: its definition as the machine has it, and the models the session lists on it. */
export type CatalogDshOwnRoute = NonNullable<NonNullable<SessionLaunchPlan['dsh']>['ownRoutes']>[number]
/** The machine's fixed dsh route as the hub has it pointed at the session's proxy (a machine whose own routes another tool wrote). */
export type CatalogDshFixed = NonNullable<SessionLaunchPlan['dsh']>['fixed']
/** A provider to define besides the routes, under a name the session was last run on (see `buildCatalogDshOverlayYaml`). */
export type DshProviderAlias = { provider: string; modelId: string }
/** The environment variable the pointed fixed route reads its key from: this session's proxy token, as for a route of the catalog. */
export const CATALOG_FIXED_ROUTE_KEY_ENV = 'BERRY_DSH_KEY_FIXED'
/** Fields of the fixed route that pointing it elsewhere replaces; everything else the route said stays as the machine has it. */
const FIXED_ROUTE_FIELDS_REPLACED: ReadonlySet<string> = new Set(['baseURL', 'apiKeyEnv', 'models', 'model'])

/** Where the record of the fixed route is kept between sessions (the machine's own route as dsh composes it, and how to put it back). */
export function fixedRouteRecordPath(baseDir: string = join(configuration.happyHomeDir, 'agent-model-config')): string {
    return join(baseDir, 'fixed-route-record.json')
}

/** Where the shared model catalog DSH route overlay lives under the runner state dir. */
export function catalogDshOverlayPath(baseDir: string = join(configuration.happyHomeDir, 'agent-model-config')): string {
    return join(baseDir, 'catalog-dsh-overlay.yml')
}

/** Where the per-session DSH route tables live (one per session wrapper, removed when it closes). */
export function catalogDshOverlaysDir(homeDir: string = configuration.happyHomeDir): string {
    return join(homeDir, 'tmp', 'dsh-overlays')
}

/** Per-session private 0600 DSH overlay path (deleted on wrapper exit so concurrent sessions never collide). */
export function perSessionCatalogDshOverlayPath(
    tmpBaseDir: string = catalogDshOverlaysDir()
): string {
    return join(tmpBaseDir, `dsh-catalog-${process.pid}-${randomUUID().slice(0, 8)}.yml`)
}

/** Best-effort removal of a per-session catalog DSH overlay file on wrapper exit. */
export async function cleanupCatalogDshOverlay(overlayPath: string | null | undefined): Promise<void> {
    if (!overlayPath) return
    await unlink(overlayPath).catch(() => undefined)
}

/** Modalities accepted by DSH's `llm-pi-ai` plugin (passing e.g. `pdf` invalidates the entire block). */
const DSH_PI_AI_INPUT_MODALITIES: ReadonlySet<string> = new Set(['text', 'image'])

/**
 * dsh sends its adapter-wide default output limit when a model entry carries no
 * `maxTokens`, and gateways reject that value as out of range (observed: 1210,
 * limit [1,131072]). Every model row this file writes into a catalog overlay
 * therefore carries an output cap: its own when it has one, else this fallback
 * — never above a smaller `contextWindow` the same row declares.
 */
const DSH_FALLBACK_MAX_TOKENS = 131072

/** A model row as it will be written: unchanged when it already caps its output, else with the fallback cap. */
function withOutputCap(row: Record<string, unknown>): Record<string, unknown> {
    if (typeof row.maxTokens === 'number' && row.maxTokens > 0) return row
    const contextWindow = typeof row.contextWindow === 'number' && row.contextWindow > 0 ? row.contextWindow : undefined
    return { ...row, maxTokens: Math.min(DSH_FALLBACK_MAX_TOKENS, contextWindow ?? DSH_FALLBACK_MAX_TOKENS) }
}

function dshOwnEntryOf(entry: DshModelEntry): Record<string, unknown> {
    const copy: Record<string, unknown> = { id: entry.id }
    if (entry.name !== undefined) copy.name = entry.name
    if (entry.description !== undefined) copy.description = entry.description
    if (entry.contextWindow !== undefined) copy.contextWindow = entry.contextWindow
    if (entry.maxTokens !== undefined) copy.maxTokens = entry.maxTokens
    if (entry.imagePixelBudget !== undefined) copy.imagePixelBudget = entry.imagePixelBudget
    if (entry.imageMaxBytes !== undefined) copy.imageMaxBytes = entry.imageMaxBytes
    if (entry.systemPromptUpdate !== undefined) copy.systemPromptUpdate = entry.systemPromptUpdate
    if (entry.toolUpdate !== undefined) copy.toolUpdate = entry.toolUpdate
    if (entry.inputModalities && entry.inputModalities.length > 0) {
        copy.inputModalities = entry.inputModalities
    }
    return withOutputCap(copy)
}

function dshPiAiEntryOf(entry: DshModelEntry): Record<string, unknown> {
    const copy: Record<string, unknown> = { id: entry.id }
    if (entry.name !== undefined) copy.name = entry.name
    if (entry.contextWindow !== undefined) copy.contextWindow = entry.contextWindow
    if (entry.maxTokens !== undefined) copy.maxTokens = entry.maxTokens
    if (entry.inputModalities && entry.inputModalities.length > 0) {
        const sanitized = entry.inputModalities.filter(
            (modality): modality is string => typeof modality === 'string' && DSH_PI_AI_INPUT_MODALITIES.has(modality)
        )
        if (sanitized.length > 0) {
            copy.input = sanitized
        }
    }
    return withOutputCap(copy)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** An error that names what was wrong with a route table, never anything in it. */
class RouteTableRefusedError extends Error {}

/** A catalog route says something besides its address, key and models (or a model's definition does) that could be a credential: it is not written anywhere. */
function refuseSecrets(where: 'provider' | 'models' | 'fixedRoute' | 'ownRoute', value: unknown): void {
    const secret = findInlineSecret(value)
    if (secret) throw new RouteTableRefusedError(`A dsh route of the launch plan carries a credential (${where}.${secret}); the plan is not used`)
}

/**
 * One catalog route as the `llm-pi-ai` plugin takes it: spoken to the way the
 * machine whose route filed the gateway speaks to it, with what that route
 * said besides, and each model as that route defined it (the list's own
 * entry, with just the id, when the model was read from a gateway's list).
 * A row that defines no output cap gets the fallback one, so the request is
 * never sent with dsh's adapter-wide default.
 */
function dshProviderOfRoute(route: CatalogDshRoute, onlyModelId?: string): Record<string, unknown> {
    refuseSecrets('provider', route.provider ?? {})
    const models = route.models
        .filter((entry) => onlyModelId === undefined || entry.id === onlyModelId)
        .map((entry) => {
            const defined = route.rawModels?.[entry.id]
            if (!isPlainRecord(defined) || defined.id !== entry.id) return dshPiAiEntryOf(entry)
            refuseSecrets('models', defined)
            return withOutputCap(defined)
        })
    return {
        ...route.provider,
        displayName: route.displayName,
        api: route.api ?? 'anthropic-messages',
        baseURL: route.baseUrl,
        apiKeyEnv: route.apiKeyEnv,
        models,
    }
}

/**
 * Serialize the catalog's DSH overlay.
 *   · The `llm-pi-ai` row holds the catalog's routes (and says `providers: {}`
 *     when there are none) — written for a machine whose own `llm-pi-ai` is
 *     empty, one berry-bot manages the dsh of. On a machine whose routes another tool
 *     wrote it is written only with `ownRoutes`, the machine's own routes
 *     repeated: each as the machine has it, with the models the plan lists on
 *     it (its own as it defines them, then the catalog's), beside the catalog's.
 *     A patch replaces the row whole, so that is the only way a route of the
 *     catalog is in such a session with the machine's own routes still in it.
 *     Without `ownRoutes` such a machine gets no row at all.
 *   · The fixed route: with `own` (a machine berry-bot manages), the machine's own
 *     configuration repeated with every model of the catalog; with `fixed` (a
 *     machine whose own routes another tool wrote), the route pointed at the
 *     session's proxy — its address replaced, its key read from a variable that
 *     holds the proxy's token, and the models of the gateways reached through
 *     the hub under it. A patch replaces a row whole.
 * Every model row the file writes carries an output cap: the row's own
 * `maxTokens`, else the fallback (see `withOutputCap`), so a session never
 * asks for dsh's adapter-wide default output limit.
 * Only environment variable names (`apiKeyEnv`) appear in the file: secret key
 * values are never written to disk, and a plan that carries one is refused
 * before anything is written.
 */
export function buildCatalogDshOverlayYaml(
    routes: readonly CatalogDshRoute[],
    own?: CatalogDshOwn,
    fixed?: { original: Record<string, unknown>; baseURL?: string; models: DshModelEntry[] },
    ownRoutes?: readonly CatalogDshOwnRoute[],
    alsoKnownAs?: readonly DshProviderAlias[],
): string {
    const providers: Record<string, Record<string, unknown>> = {}
    // The machine's own routes first, each as the machine has it with the models the plan lists on it.
    for (const route of ownRoutes ?? []) {
        refuseSecrets('ownRoute', route.config)
        const { models: _replaced, ...definition } = route.config
        providers[route.route] = {
            ...definition,
            models: route.models.map(({ model, raw }) => {
                if (!isPlainRecord(raw) || raw.id !== model.id) return dshPiAiEntryOf(model)
                refuseSecrets('models', raw)
                return withOutputCap(raw)
            }),
        }
    }
    for (const route of routes) {
        providers[route.route] = dshProviderOfRoute(route)
    }
    // A provider the session was last run on, by a name this table does not have — a gateway's name from
    // before, one the catalog does not hold for this machine now. dsh opens the session on that name or not
    // at all, so it is defined here, for the one model the session last ran: as the route that has that
    // model, else as the first of the catalog's, else as the pointed fixed route. The wrapper moves the
    // session to the model the hub has for it as soon as it is open; this is for opening it.
    for (const alias of alsoKnownAs ?? []) {
        if (alias.provider.length === 0 || Object.hasOwn(providers, alias.provider)) continue
        const like = routes.find((route) => route.models.some((entry) => entry.id === alias.modelId))
        if (like) {
            // That route under the other name, for that one model — the same definition, field for field. dsh
            // checks the route when it opens the session: a provider's own settings (`reasoning` among them)
            // and the model's raw definition say which efforts the model has. Written from the list's entry
            // alone, the effort a session was saved with was refused as one the model does not support, and
            // no process could open that session again (2026-12-25: sessions saved on the gateway's name
            // from before a rename).
            providers[alias.provider] = dshProviderOfRoute(like, alias.modelId)
        } else if (routes[0]) {
            const first = routes[0]
            providers[alias.provider] = {
                api: first.api ?? 'anthropic-messages',
                baseURL: first.baseUrl,
                apiKeyEnv: first.apiKeyEnv,
                models: [withOutputCap({ id: alias.modelId })],
            }
        } else if (fixed?.baseURL) {
            // The pointed fixed route is the machine's own route: it speaks whatever protocol that route speaks (every
            // gateway under it is of that protocol too), and its address is the one that protocol asks for.
            const fixedApi = typeof fixed.original.api === 'string' && (DSH_PROTOCOLS as readonly string[]).includes(fixed.original.api)
                ? fixed.original.api
                : DSH_DEFAULT_PROTOCOL
            providers[alias.provider] = {
                api: fixedApi,
                baseURL: dshRouteAddress(fixed.baseURL, fixedApi),
                apiKeyEnv: CATALOG_FIXED_ROUTE_KEY_ENV,
                models: [withOutputCap({ id: alias.modelId }) as Record<string, unknown>],
            }
        } else if (own) {
            // The machine's own route, which the plan carries anyway: the session opens on the name it has, and the wrapper
            // moves it to the model the hub has for it as soon as it is open.
            const { models: _ownModels, model: _ownModel, ...definition } = own.config
            providers[alias.provider] = { ...definition, models: [withOutputCap({ id: alias.modelId })] }
        }
    }
    const entries: Parameters<typeof serializeDshOverlay>[0] = []
    if (own) {
        // The machine's own route first: the machine's overlays are applied before this file, so
        // this row is the last word on the machine's own route.
        entries.push({ id: DSH_PLUGIN_IDS.llm, config: { ...own.config, models: own.models.map(dshOwnEntryOf) } })
    }
    if (fixed) {
        refuseSecrets('fixedRoute', fixed.original)
        // With nowhere to point it at, the route is left out of the file: the session runs on the machine's own.
        if (fixed.baseURL) {
            const config: Record<string, unknown> = {}
            for (const [key, value] of Object.entries(fixed.original)) {
                if (!FIXED_ROUTE_FIELDS_REPLACED.has(key)) config[key] = value
            }
            entries.push({ id: DSH_PLUGIN_IDS.llm, config: { ...config, baseURL: fixed.baseURL, apiKeyEnv: CATALOG_FIXED_ROUTE_KEY_ENV, models: fixed.models.map(dshOwnEntryOf) } })
        }
    }
    // The `llm-pi-ai` row: with the catalog's routes, or empty on a machine whose dsh the hub
    // fills (`own`, or nothing of its own). On a machine whose own routes another tool wrote
    // (`fixed`) only together with `ownRoutes`, the machine's own repeated: a patch replaces the
    // row whole, so writing it without them would take the machine's own routes out of the session.
    if (routes.length > 0 || (!own && !fixed) || (ownRoutes?.length ?? 0) > 0 || (alsoKnownAs?.length ?? 0) > 0) {
        entries.push({ id: DSH_PLUGIN_IDS.piAi, config: { providers } })
    }
    return serializeDshOverlay(entries) + '\n'
}

/**
 * Put on the machine what was about to be changed, and how to put it back —
 * before it is changed. berry-bot never writes the machine's own dsh files: the
 * pointed route lives only in the session's overlay. So this is the machine's
 * own fixed route as dsh composes it (nothing secret in it), what the session's
 * route looks like instead, and the way back. Written atomically, for the
 * machine's owner only, and only when it changed.
 */
export async function recordFixedRoute(
    record: { sessionId: string; original: Record<string, unknown>; models: Array<{ sourceId: string; modelId: string }> },
    options: { recordPath?: string; baseDir?: string } = {},
): Promise<{ path: string; changed: boolean }> {
    const targetPath = options.recordPath ?? fixedRouteRecordPath(options.baseDir)
    const next: Record<string, unknown> = {
        version: 1,
        sessionId: record.sessionId,
        /** The machine's own fixed route, as dsh composes it without any patch of berry-bot's. */
        original: record.original,
        /** What a session of berry-bot's has instead: the models of the gateways reached through the hub, each with its gateway. */
        pointedAt: { apiKeyEnv: CATALOG_FIXED_ROUTE_KEY_ENV, models: record.models },
        rollback: [
            'Nothing on this machine was changed: berry-bot does not write the machine\'s own dsh files. The pointed route lives only in the patch file of a session berry-bot started.',
            'A dsh started outside berry-bot, or a session started after the hub\'s model catalog was switched off, runs on the machine\'s own route again.',
            'To check: `dsh --profile acp --dump-config` shows the machine\'s own route (its address and models as recorded under "original").',
        ],
    }
    const nextText = JSON.stringify(next, null, 2) + '\n'
    try {
        const existingText = await readFile(targetPath, 'utf8')
        // The session id differs from session to session; the rest is what matters.
        if (JSON.stringify({ ...next, sessionId: '' }) === JSON.stringify({ ...JSON.parse(existingText), sessionId: '' })) return { path: targetPath, changed: false }
    } catch {
        // No record yet (or none that can be read): written below.
    }
    const dir = dirname(targetPath)
    const tmpPath = `${targetPath}.tmp-${randomUUID()}`
    try {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await writeFile(tmpPath, nextText, { encoding: 'utf8', mode: 0o600 })
        await chmod(tmpPath, 0o600)
        await rename(tmpPath, targetPath)
    } catch (error) {
        await unlink(tmpPath).catch(() => undefined)
        throw overlayWriteError('write', error)
    }
    return { path: targetPath, changed: true }
}

/** An error that names only the operation and the OS error code, never file contents. */
function overlayWriteError(what: 'read' | 'write', error: unknown): Error {
    const code = (error as NodeJS.ErrnoException | null)?.code
    return new Error(`Could not ${what} DSH catalog overlay${typeof code === 'string' ? ` (${code})` : ''}`)
}

/**
 * Atomically write the non-secret DSH catalog route overlay (0600, skipping
 * the write when the content is already identical).
 */
export async function writeCatalogDshOverlay(
    routes: readonly CatalogDshRoute[],
    options: { overlayPath?: string; baseDir?: string; own?: CatalogDshOwn; fixed?: CatalogDshFixed; fixedRouteBaseUrl?: string; ownRoutes?: readonly CatalogDshOwnRoute[]; alsoKnownAs?: readonly DshProviderAlias[] } = {},
): Promise<{ path: string; changed: boolean }> {
    const targetPath = options.overlayPath ?? catalogDshOverlayPath(options.baseDir)
    const nextText = buildCatalogDshOverlayYaml(
        routes,
        options.own,
        options.fixed ? { original: options.fixed.original, baseURL: options.fixedRouteBaseUrl, models: options.fixed.models.map((entry) => entry.model) } : undefined,
        options.ownRoutes,
        options.alsoKnownAs,
    )

    try {
        const existingText = await readFile(targetPath, 'utf8')
        if (existingText === nextText) {
            return { path: targetPath, changed: false }
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            throw overlayWriteError('read', error)
        }
    }

    const dir = dirname(targetPath)
    const tmpPath = `${targetPath}.tmp-${randomUUID()}`
    try {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await writeFile(tmpPath, nextText, { encoding: 'utf8', mode: 0o600 })
        await chmod(tmpPath, 0o600)
        await rename(tmpPath, targetPath)
    } catch (error) {
        await unlink(tmpPath).catch(() => undefined)
        throw overlayWriteError('write', error)
    }

    return { path: targetPath, changed: true }
}

/** Populate each catalog DSH route's dedicated key environment variable (and legacy alias for pre-rename overlays). */
export function applyCatalogRouteKeysToEnv(
    routes: readonly CatalogDshRoute[],
    env: NodeJS.ProcessEnv = process.env
): void {
    for (const route of routes) {
        env[route.apiKeyEnv] = route.apiKey

    }
}

/** The pointed fixed route reads its key from its own variable: this session's proxy token. */
export function applyFixedRouteKeyToEnv(token: string, env: NodeJS.ProcessEnv = process.env): void {
    env[CATALOG_FIXED_ROUTE_KEY_ENV] = token
    // An overlay written by an older build still names the legacy variable.
}
