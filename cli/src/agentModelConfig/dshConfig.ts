/**
 * DSH half of the hub-centralized model configuration.
 *
 * dsh composes its configuration in layers, each a patch list keyed by plugin
 * id, and a later layer replaces a plugin's whole `config`:
 *
 *   bundled plugin layers → <profile>/cordis.patch.yml → $DSH_HOME/cordis.patch.yml → `--patch` files
 *
 * So the runner never edits what the machine has: it writes one extra patch
 * file of its own (`dsh-overlay.yml`) and the launch arguments get `--patch
 * <that file>` appended (see dshEnv.ts). Because `config` is replaced whole,
 * the overlay repeats the machine's own config for the three plugins that
 * decide the models and only changes what the hub sets:
 *
 *   llm-deepseek         baseURL, models[]
 *   acp                  model (the default)
 *   agent-default-model  model
 *
 * The machine's own values are read from dsh itself (`dsh <args> --dump-config`,
 * about two seconds, nothing is mounted and no session is opened), so every
 * layer is accounted for. A candidate overlay is composed the same way and
 * checked before it replaces the previous one; if the check fails the previous
 * overlay stays and the result says why.
 *
 * Nothing here needs the API key: dsh reads it from the environment itself.
 * The `--dump-config` child is even started without any secret-looking
 * variable.
 */
import { spawn } from 'node:child_process'
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { isAlias, isMap, isSeq, parseDocument, stringify, type Node } from 'yaml'
import { CATALOG_DSH_ROUTE_PATTERN } from '@berry/protocol/modelCatalog'
import type {
    AgentModelFlavorApplyResult,
    DshModelConfig,
    DshModelEntry,
    InspectedDshModelConfig,
    InspectedDshModelEntry,
    MachineAgentModelConfigFlavorReport,
} from '@berry/protocol/agentModelConfig'
import { DSH_DEFAULT_ACP_COMMAND, resolveDshAcpCommand } from '@/dsh/utils/dshBackend'
import { sha256Hex } from './atomicFile'

import { findInlineSecret, hasSecretLookingName, isSecretConfigEntry } from '@berry/protocol/modelCatalog'
// The same predicates for the modules that have always taken them from here.
export { findInlineSecret, hasSecretLookingName, isSecretConfigEntry, isSecretValueKey } from '@berry/protocol/modelCatalog'

export const DSH_PLUGIN_IDS = {
    llm: 'llm-deepseek',
    acp: 'acp',
    defaultModel: 'agent-default-model',
    piAi: 'llm-pi-ai',
} as const

export const DSH_DEFAULT_BASE_URL = 'https://api.deepseek.com/anthropic'
export const DSH_DEFAULT_API_KEY_ENV = 'DEEPSEEK_API_KEY'
/** The model rows a stock dsh 0.2.2-rc.5 shows for `acp` and `agent-default-model` (measured 2026-12-04); anything else was configured on the machine. */
export const DSH_STOCK_ACP_MODEL = 'deepseek-v4-flash'
export const DSH_STOCK_AGENT_DEFAULT_MODEL = 'deepseek-flash'

const DUMP_CONFIG_TIMEOUT_MS = 20_000
const STANDARD_TAGS = new Set([
    'tag:yaml.org,2002:map',
    'tag:yaml.org,2002:seq',
    'tag:yaml.org,2002:str',
    'tag:yaml.org,2002:int',
    'tag:yaml.org,2002:float',
    'tag:yaml.org,2002:bool',
    'tag:yaml.org,2002:null',
])
const MODEL_ENTRY_FIELDS = ['id', 'name', 'description', 'contextWindow', 'maxTokens', 'imagePixelBudget', 'imageMaxBytes', 'systemPromptUpdate', 'toolUpdate'] as const

export type DshLaunch = {
    command: string
    /** Launch arguments without the hub overlay. */
    args: string[]
    /** False when this is not the official CLI booted from a profile, which is where `--patch` means something. */
    supported: boolean
    reason?: string
    profile: string
}

/** `config` of each of the three plugins in a composed tree; null when the plugin is not in it. */
export type DshModelPlugins = {
    llm: Record<string, unknown> | null
    acp: Record<string, unknown> | null
    defaultModel: Record<string, unknown> | null
}

export type DshRunResult = {
    code: number
    stdout: string
    stderr: string
}

export type RunDsh = (command: string, args: string[], env: NodeJS.ProcessEnv) => Promise<DshRunResult>

/** dsh cannot be started on this machine (usually: it is not installed). Nothing can be applied for it here, and asking again will not change that. */
export class DshUnavailableError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'DshUnavailableError'
    }
}

function isDshMissing(error: unknown): boolean {
    return error instanceof DshUnavailableError
        || (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT')
}

/** Kept in the runner's state file: what was applied and what the machine's own values were then. */
export type DshAppliedState = {
    overlayPath: string
    /** SHA-256 of the overlay text; '' when there is no overlay. */
    fileHash: string
    /** JSON of `{ command, args, profile }` the overlay was built for. */
    launch: string
    /** Files whose change can alter the machine's own values. */
    watchFiles: string[]
    /** The machine's own config of the three plugins when the overlay was built. */
    source: DshModelPlugins
    /** Stamps of the overlay and of `watchFiles` right after the overlay was written (null: the file did not exist). */
    overlayStamp: Stamp | null
    watchStamps: (Stamp | null)[]
    /** The endpoint the hub set, or null when it left it to the machine. */
    hubBaseUrl: string | null
}

function profileFromArgs(args: string[]): string | null {
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i]
        if (arg === '--profile' && i + 1 < args.length) return args[i + 1]
        if (arg.startsWith('--profile=')) return arg.slice('--profile='.length)
    }
    return null
}

/**
 * How dsh is launched on this machine and whether the hub overlay can be
 * appended. A custom server (`BERRY_DSH_ACP_COMMAND` with its own `--config`
 * or bare arguments) is left alone.
 */
export function resolveDshLaunch(env: NodeJS.ProcessEnv = process.env): DshLaunch {
    const override = env.BERRY_DSH_ACP_COMMAND?.trim()
    const argsJson = env.BERRY_DSH_ACP_ARGS_JSON?.trim()
    const config = env.BERRY_DSH_ACP_CONFIG?.trim()
    const unsupported = (reason: string): DshLaunch => ({
        command: override || DSH_DEFAULT_ACP_COMMAND,
        args: [],
        supported: false,
        reason,
        profile: '',
    })
    if (override && !argsJson && !config) {
        return unsupported('BERRY_DSH_ACP_COMMAND names a custom DSH server without profile arguments, so there is no --patch to append to')
    }
    if (override && config && !argsJson) {
        return unsupported('BERRY_DSH_ACP_COMMAND with BERRY_DSH_ACP_CONFIG is a legacy --config server, which has no --patch')
    }
    try {
        const resolved = resolveDshAcpCommand(env)
        return {
            command: resolved.command,
            args: resolved.args,
            supported: true,
            profile: profileFromArgs(resolved.args) ?? 'web',
        }
    } catch (error) {
        return unsupported(error instanceof Error ? error.message : 'BERRY_DSH_ACP_ARGS_JSON is not usable')
    }
}

export function resolveDshHome(env: NodeJS.ProcessEnv = process.env): string {
    const home = env.DSH_HOME?.trim()
    if (!home) return join(homedir(), '.dsh')
    return home.startsWith('~/') ? join(homedir(), home.slice(2)) : home
}

/** The two patch files of the machine that can change the three plugins' config. */
export function dshPatchFiles(env: NodeJS.ProcessEnv, launch: DshLaunch): string[] {
    const home = resolveDshHome(env)
    return [
        join(home, 'profiles', launch.profile, 'cordis.patch.yml'),
        join(home, 'cordis.patch.yml'),
    ]
}

/** The environment for the `--dump-config` child: dsh needs paths, never a credential. */
export function envWithoutSecrets(env: NodeJS.ProcessEnv): Record<string, string> {
    return Object.fromEntries(
        Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && !hasSecretLookingName(entry[0]))
    )
}

export const runDshCommand: RunDsh = (command, args, env) => new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: envWithoutSecrets(env), stdio: ['ignore', 'pipe', 'pipe'], shell: false })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn()
    }
    const timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish(() => reject(new Error(`dsh ${args.join(' ')} did not answer within ${DUMP_CONFIG_TIMEOUT_MS / 1000}s`)))
    }, DUMP_CONFIG_TIMEOUT_MS)
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString() })
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString() })
    child.on('error', (error) => {
        finish(() => reject(new DshUnavailableError(`Could not start ${command}: ${error.message}`)))
    })
    child.on('close', (code) => {
        finish(() => resolve({ code: code ?? -1, stdout, stderr }))
    })
})

function collectNonStandardTags(node: Node | undefined, out: Set<string>): void {
    if (!node) return
    if (node.tag && !STANDARD_TAGS.has(node.tag)) out.add(node.tag)
    if (isMap(node)) {
        for (const pair of node.items) {
            collectNonStandardTags(pair.key as Node, out)
            collectNonStandardTags(pair.value as Node | undefined, out)
        }
    } else if (isSeq(node)) {
        for (const item of node.items) collectNonStandardTags(item as Node, out)
    }
}

function isPlainJson(value: unknown): boolean {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
    if (typeof value === 'number') return Number.isFinite(value)
    if (Array.isArray(value)) return value.every(isPlainJson)
    if (typeof value === 'object') {
        const proto = Object.getPrototypeOf(value)
        if (proto !== Object.prototype && proto !== null) return false
        return Object.values(value as Record<string, unknown>).every(isPlainJson)
    }
    return false
}

function carriesAnchorOrAlias(node: Node | undefined): boolean {
    if (!node) return false
    if (node.anchor) return true
    if (isAlias(node)) return true
    if (isMap(node)) {
        return node.items.some((pair) => carriesAnchorOrAlias(pair.key as Node) || carriesAnchorOrAlias(pair.value as Node | undefined))
    }
    if (isSeq(node)) {
        return node.items.some((item) => carriesAnchorOrAlias(item as Node))
    }
    return false
}


const MAX_PIAI_CONFIG_BYTES = 512 * 1024

export type DshPiAiExtraction =
    | { present: false }
    | { present: true; repeatable: false; reason: string }
    | { present: true; repeatable: true; config: Record<string, unknown>; providers: Record<string, Record<string, unknown>> }

/**
 * The machine's `llm-pi-ai` row out of a `--dump-config` print, for the hub to
 * repeat in every launch plan it hands this machine (adding a route replaces
 * the whole row, so the machine's own routes have to be in it).
 *
 * `repeatable` is false for anything the hub could not carry as it is: a YAML
 * tag or an anchor (an expression, a shared node), a credential written into
 * the row, a value that is not plain JSON, or a shape other than a map of
 * routes. Such a machine is one whose dsh the hub leaves alone.
 */
export function extractDshPiAiConfig(dumpText: string): DshPiAiExtraction {
    const notRepeatable = (reason: string): DshPiAiExtraction => ({ present: true, repeatable: false, reason })
    let doc: ReturnType<typeof parseDocument>
    try {
        doc = parseDocument(dumpText, { strict: false })
    } catch {
        return notRepeatable('the configuration does not parse')
    }
    if (doc.errors.length > 0 || !isSeq(doc.contents)) return notRepeatable('the configuration does not parse')
    for (const item of doc.contents.items) {
        if (!isMap(item)) continue
        if (item.get('id') !== DSH_PLUGIN_IDS.piAi) continue
        const configNode = item.get('config', true) as Node | undefined
        if (configNode === undefined) return { present: false }
        const config = configNode.toJSON()
        // No configuration at all (absent, empty or explicitly null) means there are no routes.
        if (config === null || config === undefined || config === '') return { present: false }
        if (!isPlainObject(config)) return notRepeatable('the configuration is not a mapping')
        // The dormant form `{ providers: {} }` (or anything that names no route) is "no routes".
        if (!isPlainObject(config.providers) || Object.keys(config.providers).length === 0) return { present: false }
        const tags = new Set<string>()
        collectNonStandardTags(configNode, tags)
        if (tags.size > 0) return notRepeatable(`the routes carry what cannot be repeated (${[...tags].join(', ')})`)
        if (carriesAnchorOrAlias(configNode)) return notRepeatable('the routes carry a YAML anchor or alias')
        if (!isPlainJson(config)) return notRepeatable('the routes carry a value that is not plain data')
        const inlineSecret = findInlineSecret(config)
        if (inlineSecret) return notRepeatable(`the routes carry a credential written into them (${inlineSecret})`)
        if (JSON.stringify(config).length > MAX_PIAI_CONFIG_BYTES) return notRepeatable('the routes are too large to repeat')
        const providers: Record<string, Record<string, unknown>> = {}
        for (const [routeId, provider] of Object.entries(config.providers as Record<string, unknown>)) {
            if (!isPlainObject(provider)) return notRepeatable(`route ${routeId} is not a mapping`)
            if (CATALOG_DSH_ROUTE_PATTERN.test(routeId)) return notRepeatable(`route ${routeId} uses a name the hub gives its own routes`)
            providers[routeId] = provider
        }
        if (Object.keys(providers).length > MAX_PIAI_ROUTES) return notRepeatable('the machine has more routes than the hub repeats')
        return { present: true, repeatable: true, config: config as Record<string, unknown>, providers }
    }
    return { present: false }
}

/** Most routes of one machine the hub repeats (the launch plan has room for 32 of the hub's own beside them). */
export const MAX_PIAI_ROUTES = 64

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readConfigOf(doc: ReturnType<typeof parseDocument>, id: string): { config: Record<string, unknown> | null; problem: string | null } {
    const root = doc.contents
    if (!isSeq(root)) throw new Error('dsh --dump-config did not print an entry list')
    for (const item of root.items) {
        if (!isMap(item) || item.get('id') !== id) continue
        const configNode = item.get('config', true) as Node | undefined
        if (configNode === undefined || configNode === null) return { config: {}, problem: null }
        if (!isMap(configNode)) return { config: null, problem: `${id}.config is not a mapping` }
        const odd = new Set<string>()
        collectNonStandardTags(configNode, odd)
        if (odd.size > 0) {
            return { config: null, problem: `${id}.config holds an expression (${[...odd].join(', ')}), which the hub overlay cannot carry` }
        }
        const value = configNode.toJS(doc) as unknown
        if (!isPlainJson(value)) return { config: null, problem: `${id}.config holds a value the hub overlay cannot carry` }
        return { config: value as Record<string, unknown>, problem: null }
    }
    return { config: null, problem: null }
}

/**
 * The three plugins' config out of a `--dump-config` print. A plugin the
 * profile does not have is null. One whose config cannot be repeated in the
 * overlay (an expression, a non-JSON value) is null and listed in `problems`.
 */
export function extractModelPlugins(dumpText: string): { plugins: DshModelPlugins; problems: string[] } {
    const doc = parseDocument(dumpText, { strict: false })
    if (doc.errors.length > 0) {
        throw new Error(`dsh --dump-config did not print a configuration: ${doc.errors[0].message.split('\n')[0]}`)
    }
    const problems: string[] = []
    const read = (id: string): Record<string, unknown> | null => {
        const { config, problem } = readConfigOf(doc, id)
        if (problem) problems.push(problem)
        return config
    }
    return {
        plugins: {
            llm: read(DSH_PLUGIN_IDS.llm),
            acp: read(DSH_PLUGIN_IDS.acp),
            defaultModel: read(DSH_PLUGIN_IDS.defaultModel),
        },
        problems,
    }
}

function withoutSecretLookingKeys(config: Record<string, unknown>): { kept: Record<string, unknown>; dropped: string[] } {
    const kept: Record<string, unknown> = {}
    const dropped: string[] = []
    for (const [key, value] of Object.entries(config)) {
        if (isSecretConfigEntry(key, value)) dropped.push(key)
        else kept[key] = value
    }
    return { kept, dropped }
}

function asModelEntries(value: unknown): DshModelEntry[] | null {
    if (!Array.isArray(value)) return null
    const entries: DshModelEntry[] = []
    for (const raw of value) {
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
        const record = raw as Record<string, unknown>
        const id = record.id
        if (typeof id !== 'string' || id.length === 0) return null
        const entry: Record<string, unknown> = { id }
        for (const field of MODEL_ENTRY_FIELDS) {
            if (field === 'id') continue
            if (record[field] !== undefined && record[field] !== null) entry[field] = record[field]
        }
        if (Array.isArray(record.inputModalities)) entry.inputModalities = record.inputModalities
        entries.push(entry as DshModelEntry)
    }
    return entries
}

export type DshOverlayEntry = { id: string; config: Record<string, unknown> }

export type BuiltDshOverlay = {
    entries: DshOverlayEntry[]
    /** `<plugin>.<key>` of what the hub sets, compared with the machine's own values. */
    changedKeys: string[]
    /** Hub settings that could not be applied because the plugin is not in this profile. */
    skipped: string[]
}

/** The overlay for a hub configuration on top of the machine's own values. Pure. */
export function buildDshOverlay(own: DshModelPlugins, config: DshModelConfig | undefined): BuiltDshOverlay {
    const changedKeys: string[] = []
    const skipped: string[] = []
    const entries: DshOverlayEntry[] = []
    const empty = !config || (!config.baseUrl && !config.defaultModel && !(config.models && config.models.length > 0))

    if (own.llm) {
        const { kept, dropped } = withoutSecretLookingKeys(own.llm)
        if (dropped.length > 0) skipped.push(`${DSH_PLUGIN_IDS.llm}: ${dropped.join(', ')} left to the machine`)
        const next: Record<string, unknown> = { ...kept }
        if (config?.baseUrl && next.baseURL !== config.baseUrl) {
            changedKeys.push(`${DSH_PLUGIN_IDS.llm}.baseURL`)
        }
        if (config?.baseUrl) next.baseURL = config.baseUrl
        if (config?.models && config.models.length > 0) {
            const models = config.models.map((entry) => {
                const copy: Record<string, unknown> = { id: entry.id }
                for (const field of MODEL_ENTRY_FIELDS) {
                    if (field !== 'id' && entry[field] !== undefined) copy[field] = entry[field]
                }
                if (entry.inputModalities && entry.inputModalities.length > 0) copy.inputModalities = entry.inputModalities
                return copy
            })
            if (JSON.stringify(next.models) !== JSON.stringify(models)) changedKeys.push(`${DSH_PLUGIN_IDS.llm}.models`)
            next.models = models
        }
        entries.push({ id: DSH_PLUGIN_IDS.llm, config: next })
    } else if (config?.baseUrl || (config?.models && config.models.length > 0)) {
        skipped.push(`${DSH_PLUGIN_IDS.llm} is not in this DSH profile, so the model list and base URL were not applied`)
    }

    for (const [slot, id] of [[own.acp, DSH_PLUGIN_IDS.acp], [own.defaultModel, DSH_PLUGIN_IDS.defaultModel]] as const) {
        if (slot) {
            const { kept } = withoutSecretLookingKeys(slot)
            const next: Record<string, unknown> = { ...kept }
            if (config?.defaultModel) {
                if (next.model !== config.defaultModel) changedKeys.push(`${id}.model`)
                next.model = config.defaultModel
            }
            entries.push({ id, config: next })
        }
    }
    if (config?.defaultModel && !own.acp && !own.defaultModel) {
        skipped.push(`neither ${DSH_PLUGIN_IDS.acp} nor ${DSH_PLUGIN_IDS.defaultModel} is in this DSH profile, so the default model was not applied`)
    }

    if (empty) {
        return { entries: [], changedKeys: [], skipped }
    }
    return { entries, changedKeys, skipped }
}

export function serializeDshOverlay(entries: DshOverlayEntry[]): string {
    return stringify(entries.map((entry) => ({ id: entry.id, config: entry.config })), { lineWidth: 0 })
}

function modelsOf(plugins: DshModelPlugins): DshModelEntry[] | null {
    return plugins.llm ? asModelEntries(plugins.llm.models) : null
}

/** What in the candidate differs from what is in effect now. `<plugin>.<key>`. */
export function diffManagedKeys(candidate: DshModelPlugins, inEffect: DshModelPlugins): string[] {
    const changed: string[] = []
    const llmNow = inEffect.llm
    const llmNext = candidate.llm
    if (llmNext && llmNow) {
        if (llmNow.baseURL !== llmNext.baseURL) changed.push(`${DSH_PLUGIN_IDS.llm}.baseURL`)
        if (JSON.stringify(asModelEntries(llmNow.models) ?? llmNow.models) !== JSON.stringify(asModelEntries(llmNext.models) ?? llmNext.models)) {
            changed.push(`${DSH_PLUGIN_IDS.llm}.models`)
        }
    }
    for (const [slot, id] of [[inEffect.acp, DSH_PLUGIN_IDS.acp], [inEffect.defaultModel, DSH_PLUGIN_IDS.defaultModel]] as const) {
        const next = id === DSH_PLUGIN_IDS.acp ? candidate.acp : candidate.defaultModel
        if (slot && next && slot.model !== next.model) changed.push(`${id}.model`)
    }
    return changed
}

function pluginDiffKeys(own: DshModelPlugins, snapshot: DshModelPlugins): string[] {
    const keys: string[] = []
    const compare = (id: string, now: Record<string, unknown> | null, then: Record<string, unknown> | null) => {
        if ((now === null) !== (then === null)) {
            keys.push(id)
            return
        }
        if (!now || !then) return
        for (const key of new Set([...Object.keys(now), ...Object.keys(then)])) {
            if (JSON.stringify(now[key]) !== JSON.stringify(then[key])) keys.push(`${id}.${key}`)
        }
    }
    compare(DSH_PLUGIN_IDS.llm, own.llm, snapshot.llm)
    compare(DSH_PLUGIN_IDS.acp, own.acp, snapshot.acp)
    compare(DSH_PLUGIN_IDS.defaultModel, own.defaultModel, snapshot.defaultModel)
    return keys
}

async function readOverlayText(overlayPath: string): Promise<string | null> {
    try {
        return await readFile(overlayPath, 'utf8')
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
        throw error
    }
}

async function compose(
    runDsh: RunDsh,
    launch: DshLaunch,
    env: NodeJS.ProcessEnv,
    extraArgs: string[]
): Promise<DshModelPlugins> {
    const run = await runDsh(launch.command, [...launch.args, ...extraArgs, '--dump-config'], env)
    if (run.code !== 0) {
        throw new Error(`dsh --dump-config failed (${run.code}): ${run.stderr.trim().split('\n').slice(-3).join(' ').slice(0, 300) || 'no output'}`)
    }
    const { plugins, problems } = extractModelPlugins(run.stdout)
    // A plugin the hub cannot carry is left exactly as the machine has it.
    if (problems.length > 0) {
        if (problems.some((problem) => problem.startsWith(DSH_PLUGIN_IDS.llm))) plugins.llm = null
        if (problems.some((problem) => problem.startsWith(`${DSH_PLUGIN_IDS.acp}.`))) plugins.acp = null
        if (problems.some((problem) => problem.startsWith(`${DSH_PLUGIN_IDS.defaultModel}.`))) plugins.defaultModel = null
    }
    return plugins
}

/** File stamps right after an overlay was written; see {@link DshAppliedState}. */
export async function stampsFor(overlayPath: string, watchFiles: string[]): Promise<{ overlayStamp: Stamp | null; watchStamps: (Stamp | null)[] }> {
    const overlayStamp = await stampOf(overlayPath)
    const watchStamps = await Promise.all(watchFiles.map((filePath) => stampOf(filePath)))
    return { overlayStamp, watchStamps }
}

export type DshApplyDeps = {
    config: DshModelConfig | undefined
    env: NodeJS.ProcessEnv
    runDsh: RunDsh
    overlayPath: string
    dryRun: boolean
    /** The overlay the candidate is compared with; read from disk when omitted. */
    previous?: DshAppliedState | null
}

export type DshApplyOutcome = {
    result: AgentModelFlavorApplyResult
    /** Null means: no overlay, nothing to remember. */
    state: DshAppliedState | null
}

function unsupportedResult(launch: DshLaunch): DshApplyOutcome {
    return {
        result: {
            flavor: 'dsh',
            state: 'unsupported',
            changedKeys: [],
            files: [],
            note: launch.reason,
        },
        state: null,
    }
}

/**
 * Bring the overlay in line with the hub configuration. Throws when dsh
 * cannot be asked; every other outcome is reported in the result.
 */
export async function applyDshModelConfig(deps: DshApplyDeps): Promise<DshApplyOutcome> {
    const launch = resolveDshLaunch(deps.env)
    if (!launch.supported) return unsupportedResult(launch)

    let own: DshModelPlugins
    try {
        own = await compose(deps.runDsh, launch, deps.env, [])
    } catch (error) {
        // Not a failure of the push: this machine simply has no dsh to configure. Saying so
        // keeps the other flavors' result from being thrown away and the hub from retrying.
        if (isDshMissing(error)) {
            return {
                result: {
                    flavor: 'dsh',
                    state: 'unsupported',
                    changedKeys: [],
                    files: [],
                    note: `${error instanceof Error ? error.message : 'dsh could not be started'}, so nothing was applied for DSH on this machine`,
                },
                state: null,
            }
        }
        throw error
    }
    const built = buildDshOverlay(own, deps.config)
    const currentText = await readOverlayText(deps.overlayPath)
    const hadOverlay = currentText !== null

    if (built.entries.length === 0) {
        // The hub sets nothing for DSH: whatever was applied before is taken back.
        if (!hadOverlay) {
            return {
                result: { flavor: 'dsh', state: 'synced', changedKeys: [], files: [] },
                state: null,
            }
        }
        if (deps.dryRun) {
            return {
                result: { flavor: 'dsh', state: 'synced', changedKeys: ['overlay'], files: [deps.overlayPath] },
                state: null,
            }
        }
        await unlink(deps.overlayPath).catch((error) => {
            if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
        })
        return {
            result: { flavor: 'dsh', state: 'synced', changedKeys: ['overlay'], files: [deps.overlayPath] },
            state: null,
        }
    }

    const nextText = serializeDshOverlay(built.entries) + '\n'
    // What dsh offers right now. An overlay on disk that dsh cannot read any more
    // (edited by something else) must not stop this apply from replacing it, so a
    // failure here only means "compare with the machine's own values".
    const inEffect = hadOverlay
        ? await compose(deps.runDsh, launch, deps.env, ['--patch', deps.overlayPath]).catch(() => own)
        : own
    const withCandidate: DshModelPlugins = {
        llm: built.entries.find((entry) => entry.id === DSH_PLUGIN_IDS.llm)?.config ?? own.llm,
        acp: built.entries.find((entry) => entry.id === DSH_PLUGIN_IDS.acp)?.config ?? own.acp,
        defaultModel: built.entries.find((entry) => entry.id === DSH_PLUGIN_IDS.defaultModel)?.config ?? own.defaultModel,
    }
    const changedKeys = diffManagedKeys(withCandidate, inEffect)
    const notes = [...built.skipped]
    if (deps.config?.defaultModel) {
        const ids = (modelsOf(withCandidate) ?? []).map((entry) => entry.id)
        if (ids.length > 0 && !ids.includes(deps.config.defaultModel)) {
            throw new Error(`The default model "${deps.config.defaultModel}" is not in the model list dsh would offer`)
        }
    }
    const unchanged = hadOverlay && currentText === nextText
    const writtenState = async (): Promise<DshAppliedState> => {
        const watchFiles = dshPatchFiles(deps.env, launch)
        const { overlayStamp, watchStamps } = await stampsFor(deps.overlayPath, watchFiles)
        return {
            overlayPath: deps.overlayPath,
            fileHash: sha256Hex(nextText),
            launch: JSON.stringify({ command: launch.command, args: launch.args, profile: launch.profile }),
            watchFiles,
            source: own,
            overlayStamp,
            watchStamps,
            hubBaseUrl: deps.config?.baseUrl ?? null,
        }
    }

    if (deps.dryRun || unchanged) {
        return {
            result: {
                flavor: 'dsh',
                state: 'synced',
                changedKeys: unchanged ? [] : changedKeys,
                files: hadOverlay ? [deps.overlayPath] : [],
                ...(notes.length > 0 ? { note: notes.join('; ').slice(0, 500) } : {}),
            },
            state: deps.dryRun ? null : unchanged && deps.previous ? deps.previous : await writtenState(),
        }
    }

    // Compose with the candidate before it replaces the previous overlay.
    await mkdir(dirname(deps.overlayPath), { recursive: true, mode: 0o700 })
    const candidatePath = join(dirname(deps.overlayPath), `.${basename(deps.overlayPath)}.candidate-${Date.now()}`)
    try {
        await writeFile(candidatePath, nextText, { encoding: 'utf8', mode: 0o600 })
        const composed = await compose(deps.runDsh, launch, deps.env, ['--patch', candidatePath])
        const problems: string[] = []
        if (deps.config?.baseUrl && composed.llm?.baseURL !== deps.config.baseUrl) problems.push(`${DSH_PLUGIN_IDS.llm}.baseURL`)
        if (deps.config?.defaultModel) {
            if (composed.acp && composed.acp.model !== deps.config.defaultModel) problems.push(`${DSH_PLUGIN_IDS.acp}.model`)
            if (composed.defaultModel && composed.defaultModel.model !== deps.config.defaultModel) problems.push(`${DSH_PLUGIN_IDS.defaultModel}.model`)
        }
        if (deps.config?.models && deps.config.models.length > 0) {
            const ids = (modelsOf(composed) ?? []).map((entry) => entry.id)
            if (ids.join('\n') !== deps.config.models.map((entry) => entry.id).join('\n')) problems.push(`${DSH_PLUGIN_IDS.llm}.models`)
        }
        if (own.acp?.provider !== undefined && composed.acp?.provider !== own.acp.provider) problems.push(`${DSH_PLUGIN_IDS.acp}.provider`)
        if (problems.length > 0) {
            throw new Error(`dsh would not take the overlay as intended (${problems.join(', ')}); the previous state was left in place`)
        }
        await chmod(candidatePath, 0o600)
        await rename(candidatePath, deps.overlayPath)
    } catch (error) {
        await unlink(candidatePath).catch(() => undefined)
        throw error
    }

    return {
        result: {
            flavor: 'dsh',
            state: 'synced',
            changedKeys,
            files: [deps.overlayPath],
            ...(notes.length > 0 ? { note: notes.join('; ').slice(0, 500) } : {}),
        },
        state: await writtenState(),
    }
}

/** File stamps as the runner last saw them; equal stamps mean "nothing to look at". */
export type Stamp = { mtimeMs: number; size: number; ctimeMs: number }

async function stampOf(filePath: string): Promise<Stamp | null> {
    try {
        const st = await stat(filePath)
        return { mtimeMs: st.mtimeMs, size: st.size, ctimeMs: st.ctimeMs }
    } catch {
        return null
    }
}

function sameStamp(a: Stamp | null, b: Stamp | null): boolean {
    if (a === null || b === null) return a === b
    return a.mtimeMs === b.mtimeMs && a.size === b.size && a.ctimeMs === b.ctimeMs
}

function sameStamps(a: (Stamp | null)[], b: (Stamp | null)[]): boolean {
    return a.length === b.length && a.every((stamp, index) => sameStamp(stamp, b[index]))
}

export type DshDriftDeps = {
    state: DshAppliedState
    env: NodeJS.ProcessEnv
    runDsh: RunDsh
}

/** The last answer together with the stamps it was given for. */
export type DshDriftCache = {
    overlay: Stamp | null
    stamps: (Stamp | null)[]
    report: MachineAgentModelConfigFlavorReport
}

/**
 * Drift for DSH, which is about files: the overlay itself (edited or removed)
 * and the machine's own patches (changed since the overlay was built, so the
 * values carried over from them may be stale, and whatever they now set for the
 * managed keys is shadowed). dsh is asked only when one of those files changed
 * since the last answer; the stamps taken when the overlay was written are the
 * first "last answer", so a runner that restarts on an unchanged machine starts
 * no dsh.
 */
export async function checkDshDrift(
    deps: DshDriftDeps,
    cache: DshDriftCache | null
): Promise<{ report: MachineAgentModelConfigFlavorReport; cache: DshDriftCache | null }> {
    const launch = resolveDshLaunch(deps.env)
    const launchNow = JSON.stringify({ command: launch.command, args: launch.args, profile: launch.profile })
    if (!launch.supported || launchNow !== deps.state.launch) {
        return {
            report: {
                state: 'drifted',
                driftedKeys: ['launch'],
                note: launch.supported
                    ? 'dsh is started differently now, so the hub values are not in effect'
                    : `dsh is now started by a custom server, so the hub values are not in effect: ${launch.reason}`,
            },
            cache: null,
        }
    }

    const overlayStamp = await stampOf(deps.state.overlayPath)
    const watchStamps = await Promise.all(deps.state.watchFiles.map((filePath) => stampOf(filePath)))
    const known: DshDriftCache = cache ?? { overlay: deps.state.overlayStamp, stamps: deps.state.watchStamps, report: { state: 'synced' } }
    if (sameStamp(known.overlay, overlayStamp) && sameStamps(known.stamps, watchStamps)) {
        return { report: known.report, cache: known }
    }

    const remember = (report: MachineAgentModelConfigFlavorReport): { report: MachineAgentModelConfigFlavorReport; cache: DshDriftCache } => ({
        report,
        cache: { overlay: overlayStamp, stamps: watchStamps, report },
    })

    const overlayText = await readOverlayText(deps.state.overlayPath)
    if (overlayText === null || sha256Hex(overlayText) !== deps.state.fileHash) {
        return remember({
            state: 'drifted',
            driftedKeys: ['overlay'],
            note: overlayText === null
                ? "The overlay file is gone, so dsh runs on the machine's own configuration"
                : 'The overlay file was changed by something else',
        })
    }

    try {
        const own = await compose(deps.runDsh, launch, deps.env, [])
        const changed = pluginDiffKeys(own, deps.state.source)
        return remember(changed.length === 0
            ? { state: 'synced' }
            : {
                state: 'drifted',
                driftedKeys: changed.slice(0, 32),
                note: "The machine's own DSH configuration changed after the hub values were applied. The hub values are still the ones in effect; reapply to carry the new values over.",
            })
    } catch (error) {
        return remember({
            state: 'error',
            error: error instanceof Error ? error.message.slice(0, 500) : 'Could not read the DSH configuration',
        })
    }
}

function toInspectedEntry(entry: Record<string, unknown>): InspectedDshModelEntry {
    const known = new Set<string>([...MODEL_ENTRY_FIELDS, 'inputModalities'])
    const out: Record<string, unknown> = {}
    for (const field of MODEL_ENTRY_FIELDS) {
        const value = entry[field]
        if (typeof value === 'string' || typeof value === 'number') out[field] = value
    }
    if (Array.isArray(entry.inputModalities)) {
        out.inputModalities = entry.inputModalities.filter((value): value is string => typeof value === 'string')
    }
    const unknown: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(entry)) {
        if (!known.has(key) && isPlainJson(value)) unknown[key] = value
    }
    if (Object.keys(unknown).length > 0) out.unknown = unknown
    return out as InspectedDshModelEntry
}

function describePlugins(plugins: DshModelPlugins) {
    const models = Array.isArray(plugins.llm?.models)
        ? (plugins.llm!.models as unknown[]).map((entry) => (typeof entry === 'object' && entry !== null ? toInspectedEntry(entry as Record<string, unknown>) : { id: String(entry) }))
        : []
    const text = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null)
    return {
        provider: text(plugins.acp?.provider),
        model: text(plugins.acp?.model),
        models,
        baseURL: text(plugins.llm?.baseURL),
    }
}

export type DshCollectDetails = {
    piAiConfigured: boolean
    llmSecretKeys: string[]
    apiKeyEnv: string | null
    acpProvider: string | null
    acpModel: string | null
    defaultModelProvider: string | null
    defaultModel: string | null
}

/**
 * Inspect extra plugin rows out of a `--dump-config` print for model-catalog
 * collection without exposing any secret values.
 */
export function extractDshCollectDetails(dumpText: string): DshCollectDetails {
    const doc = parseDocument(dumpText, { strict: false })
    if (doc.errors.length > 0) {
        throw new Error('Could not parse DSH configuration')
    }
    const root = doc.contents
    if (!isSeq(root)) {
        throw new Error('Could not parse DSH configuration')
    }

    let piAiConfigured = false
    const llmSecretKeys: string[] = []
    let apiKeyEnv: string | null = null
    let acpProvider: string | null = null
    let acpModel: string | null = null
    let defaultModelProvider: string | null = null
    let defaultModel: string | null = null

    const nonEmptyString = (value: unknown): string | null =>
        typeof value === 'string' && value.trim().length > 0 ? value.trim() : null

    for (const item of root.items) {
        if (!isMap(item)) continue
        const id: unknown = item.get('id')
        const configNode = item.get('config', true) as Node | undefined

        if (id === DSH_PLUGIN_IDS.piAi) {
            if (configNode !== undefined && configNode !== null) {
                if (!isMap(configNode)) {
                    piAiConfigured = true
                } else if (configNode.items.length > 0) {
                    // Empty `{ providers: {} }` still means dormant; anything else counts as user config.
                    const onlyEmptyProviders = configNode.items.length === 1
                        && (() => {
                            const pair = configNode.items[0]
                            const key = (pair.key as { value?: unknown } | null)?.value
                            const val = pair.value as Node | undefined
                            return key === 'providers' && (val === undefined || val === null || (isMap(val) && val.items.length === 0))
                        })()
                    if (!onlyEmptyProviders) {
                        piAiConfigured = true
                    }
                }
            }
            continue
        }

        if (id === DSH_PLUGIN_IDS.llm && configNode && isMap(configNode)) {
            for (const pair of configNode.items) {
                const rawKey = (pair.key as { value?: unknown } | null)?.value
                if (typeof rawKey !== 'string') continue
                const rawValue = (pair.value as { value?: unknown } | null)?.value
                if (isSecretConfigEntry(rawKey, rawValue)) {
                    llmSecretKeys.push(rawKey)
                }
                if (rawKey === 'apiKeyEnv') {
                    const rawVal = (pair.value as { value?: unknown } | null)?.value
                    apiKeyEnv = nonEmptyString(rawVal)
                }
            }
            continue
        }

        if (id === DSH_PLUGIN_IDS.acp && configNode && isMap(configNode)) {
            acpProvider = nonEmptyString(configNode.get('provider'))
            acpModel = nonEmptyString(configNode.get('model'))
            continue
        }

        if (id === DSH_PLUGIN_IDS.defaultModel && configNode && isMap(configNode)) {
            defaultModelProvider = nonEmptyString(configNode.get('provider'))
            defaultModel = nonEmptyString(configNode.get('model'))
        }
    }

    return {
        piAiConfigured,
        llmSecretKeys,
        apiKeyEnv,
        acpProvider,
        acpModel,
        defaultModelProvider,
        defaultModel,
    }
}

export type InspectDshDeps = {
    env: NodeJS.ProcessEnv
    runDsh: RunDsh
    overlayPath?: string
}

/** The endpoint named in the environment, which dsh falls back to when no config sets one. */
function readEnvBaseUrl(env: NodeJS.ProcessEnv): string | null {
    const raw = env.DEEPSEEK_BASE_URL
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null
}

/** What dsh offers on this machine now, and the same without any hub overlay. */
export async function inspectDshModelConfig(deps: InspectDshDeps): Promise<InspectedDshModelConfig> {
    const launch = resolveDshLaunch(deps.env)
    const empty = { provider: null, model: null, models: [], baseURL: null }
    if (!launch.supported) {
        return {
            supported: false,
            note: launch.reason,
            command: launch.command,
            args: [],
            profile: launch.profile,
            overlayActive: false,
            ...empty,
            envBaseUrl: readEnvBaseUrl(deps.env),
            ownProvider: null,
            ownModel: null,
            ownModels: [],
            ownBaseURL: null,
            uncarriableKeys: [],
        }
    }
    const commandLine = `${launch.command} ${launch.args.join(' ')}`
    const failure = (what: string, run: DshRunResult): string =>
        `${what} (${run.code}): ${run.stderr.trim().split('\n').slice(-3).join(' ').slice(0, 300) || 'no output'}`
    const envBaseUrl = readEnvBaseUrl(deps.env)
    const base: InspectedDshModelConfig = {
        supported: true,
        command: launch.command,
        args: launch.args,
        profile: launch.profile,
        overlayActive: false,
        provider: null,
        model: null,
        models: [],
        baseURL: null,
        envBaseUrl: envBaseUrl,
        ownProvider: null,
        ownModel: null,
        ownModels: [],
        ownBaseURL: null,
        uncarriableKeys: [],
    }

    const ownRun = await deps.runDsh(launch.command, [...launch.args, '--dump-config'], deps.env)
    if (ownRun.code !== 0) {
        return { ...base, error: failure(`Could not read the DSH configuration: ${commandLine} --dump-config`, ownRun) }
    }
    let own: DshModelPlugins
    let problems: string[]
    try {
        ;({ plugins: own, problems } = extractModelPlugins(ownRun.stdout))
    } catch (error) {
        return { ...base, error: error instanceof Error ? error.message.slice(0, 500) : 'Could not read the DSH configuration' }
    }
    const ownView = describePlugins(own)
    const ownPart = {
        ownProvider: ownView.provider,
        ownModel: ownView.model,
        ownModels: ownView.models,
        ownBaseURL: ownView.baseURL,
        uncarriableKeys: problems.slice(0, 32),
    }

    const overlayActive = Boolean(deps.overlayPath) && (await readOverlayText(deps.overlayPath!)) !== null
    if (!overlayActive) {
        return { ...base, ...ownPart, ...ownView }
    }
    const withRun = await deps.runDsh(launch.command, [...launch.args, '--patch', deps.overlayPath!, '--dump-config'], deps.env)
    if (withRun.code !== 0) {
        return {
            ...base,
            ...ownPart,
            overlayActive: true,
            error: failure(`dsh does not start with the hub overlay: ${commandLine} --patch <overlay>`, withRun),
        }
    }
    try {
        return { ...base, ...ownPart, overlayActive: true, ...describePlugins(extractModelPlugins(withRun.stdout).plugins) }
    } catch (error) {
        return {
            ...base,
            ...ownPart,
            overlayActive: true,
            error: error instanceof Error ? error.message.slice(0, 500) : 'Could not read the DSH configuration',
        }
    }
}
