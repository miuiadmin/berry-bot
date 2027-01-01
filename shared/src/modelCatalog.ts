import { z } from 'zod'
import { DshModelEntrySchema } from './agentModelConfig'

/**
 * One model list for every machine.
 *
 * The hub keeps a catalog of gateways ("sources": an address and, per agent,
 * a key) and of the models each offers. Every session is provisioned from it
 * when it starts and when its model is switched: Claude Code through the
 * settings file it is started with, dsh through extra routes in its launch
 * arguments and one environment variable per route. The pickers in the
 * conversation then offer the same list on every machine, with the models a
 * machine cannot reach shown but greyed out.
 *
 * No key is in the catalog and none travels through the hub: a key stays on
 * the machine that owns it, in that machine's runner. A session on another
 * machine reaches such a gateway through the hub's entry with a session token
 * (a `ModelLaunchPlan` carries that token, never a key); the hub hands the
 * call to the machine that holds the key. No schema here carries a key. The
 * one answer that still may is what an older runner gives to
 * `collect-model-setup`: of it the hub keeps only whether there is a key.
 *
 * This module must stay importable from the web app: no Node built-ins here.
 */

export const MODEL_SOURCE_ID_PATTERN = /^src_[a-z0-9]{8}$/
export const MODEL_CATALOG_ID_PATTERN = /^m_[a-z0-9]{8}$/
/** A route of the dsh `llm-pi-ai` plugin that stands for one catalog source. */
export const CATALOG_DSH_ROUTE_PREFIX = 'berry-'
/** The prefix builds before the rename wrote; still parsed, never emitted. */
export const CATALOG_DSH_ROUTE_PATTERN = /^berry-[a-z0-9]{8}$/

/**
 * The address a dsh route to a gateway is written with, and the one the
 * gateway's calls are sent to. The Anthropic SDK asks for `/v1/messages`
 * itself: an address with that version segment on the end — as a tool that
 * configures every protocol alike writes an Anthropic-compatible one
 * (`…/v1`) — would be asked for `/v1/v1/messages`, which such a gateway
 * answers "Invalid URL" to. It is taken off for that protocol; every other
 * address is the one written. A gateway's own record is never changed by it
 * (gateways are told apart by the address as written).
 */
export function dshRouteAddress(baseUrl: string, protocol: string | undefined): string {
    if ((protocol ?? DSH_DEFAULT_PROTOCOL) !== 'anthropic-messages') return baseUrl
    return baseUrl.replace(/\/v1\/*$/i, '')
}
export const CATALOG_DSH_KEY_ENV_PREFIX = 'BERRY_DSH_KEY_'
export const CATALOG_DSH_KEY_ENV_PATTERN = /^BERRY_DSH_KEY_[a-z0-9]{8}$/

export type ModelCatalogAgent = 'claude' | 'dsh' | 'codex'
export const MODEL_CATALOG_AGENTS: readonly ModelCatalogAgent[] = ['claude', 'dsh', 'codex']

/** The wire protocols dsh's `llm-pi-ai` plugin speaks: a route's `api`. */
export const DSH_PROTOCOLS = ['anthropic-messages', 'openai-responses', 'openai-completions', 'google-generative-ai'] as const
export const DshProtocolSchema = z.enum(DSH_PROTOCOLS)
export type DshProtocol = z.infer<typeof DshProtocolSchema>
export const DSH_DEFAULT_PROTOCOL: DshProtocol = 'anthropic-messages'

export const ModelCatalogAgentSchema = z.enum(['claude', 'dsh', 'codex'])

/**
 * What a runner's answer about its machine can hold. A machine record read
 * from an answer of an older shape is read again, once, when a runner that
 * can give the current shape registers.
 */
export const MODEL_CATALOG_READ_VERSION = 3

const SECRET_KEY_PATTERN = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/i
/** A key that only names where a secret lives (`apiKeyEnv`) is not a secret itself. */
const SECRET_REFERENCE_PATTERN = /(ENV|VAR|REF|NAME|PATH|FILE)$/i

export function isSecretValueKey(key: string): boolean {
    return SECRET_KEY_PATTERN.test(key) && !SECRET_REFERENCE_PATTERN.test(key)
}

/**
 * Whether a name looks like it could hold a secret — `…_KEY`, `…TOKEN`, `…AUTH`… — including names
 * that only say where one lives. Used to keep such variables out of a child's environment, where
 * even the name of a key's variable is not the child's business.
 */
export function hasSecretLookingName(key: string): boolean {
    return SECRET_KEY_PATTERN.test(key)
}

/**
 * A configuration entry that could hold a secret: a secret-looking name with
 * a string (or missing) value. A number or a flag under such a name is a
 * setting, not a key — `llm-deepseek`'s `maxTokens` is one.
 */
export function isSecretConfigEntry(key: string, value: unknown): boolean {
    return isSecretValueKey(key) && (value === null || value === undefined || typeof value === 'string')
}

/**
 * A credential written into a plain configuration tree: the path of the first
 * entry whose name looks like a secret and whose value is a string, or `null`
 * when there is none. The runner and the hub both ask this about a machine's
 * dsh routes; a route with one in it is a route neither repeats.
 */
export function findInlineSecret(value: unknown, path: readonly string[] = []): string | null {
    if (Array.isArray(value)) {
        for (const item of value) {
            const found = findInlineSecret(item, path)
            if (found) return found
        }
        return null
    }
    if (value !== null && typeof value === 'object') {
        for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
            if (isSecretConfigEntry(key, inner)) return [...path, key].join('.')
            const found = findInlineSecret(inner, [...path, key])
            if (found) return found
        }
    }
    return null
}

/**
 * What a machine itself holds for an agent, as the runner reports it.
 * `routes`: dsh routes of the machine's own (`llm-pi-ai`) that the hub can repeat as they are.
 */
export const ModelCatalogAgentStatusSchema = z.enum(['managed', 'routes', 'legacy', 'unconfigured', 'unsupported'])
export type ModelCatalogAgentStatus = z.infer<typeof ModelCatalogAgentStatusSchema>

const trimmedString = (maxLength: number) => z.string().trim().min(1).max(maxLength)

const optionalTrimmedString = (maxLength = 256) =>
    z.preprocess(
        (value) => {
            if (typeof value !== 'string') return value
            const trimmed = value.trim()
            return trimmed.length === 0 ? undefined : trimmed
        },
        z.string().min(1).max(maxLength).optional()
    )

/** An http(s) URL without embedded credentials: the root the agent appends `/v1/...` to. */
export const gatewayUrl = z.string().trim().min(1).max(2048).refine((raw) => {
    try {
        const parsed = new URL(raw)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
        if (parsed.username || parsed.password) return false
        return true
    } catch {
        return false
    }
}, 'Must be a valid http(s) URL without embedded credentials')

/** `127.0.0.0/8`, `::1` and `localhost`: an address that is the machine's own. */
export function isLoopbackGatewayUrl(baseUrl: string): boolean {
    let hostname: string
    try {
        hostname = new URL(baseUrl.trim()).hostname.replace(/^\[|\]$/g, '')
    } catch {
        return false
    }
    return hostname === 'localhost' || hostname === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
}

/**
 * One address written the ways people and tools write it, as one string:
 * trimmed, without a trailing slash, the host in lower case, without the
 * default port of its scheme, `localhost` as `127.0.0.1`. The path stays as
 * it is, and `http` stays apart from `https`. What is not an http(s) URL is
 * only trimmed and stripped of its trailing slash. The hub merges gateways
 * by this; a runner compares the addresses of the keys it holds by it too.
 */
export function normalizeGatewayUrl(baseUrl: string): string {
    const trimmed = baseUrl.trim()
    const bare = trimmed.replace(/\/+$/, '')
    let parsed: URL
    try {
        parsed = new URL(trimmed)
    } catch {
        return bare
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return bare
    const host = parsed.hostname.toLowerCase()
    const hostname = host === 'localhost' ? '127.0.0.1' : host
    const port = parsed.port && parsed.port !== (parsed.protocol === 'https:' ? '443' : '80') ? `:${parsed.port}` : ''
    return `${parsed.protocol}//${hostname}${port}${parsed.pathname.replace(/\/+$/, '')}${parsed.search}${parsed.hash}`
}

// ---------------------------------------------------------------------------
// Stored on the hub, under `modelCatalog` in its settings
// ---------------------------------------------------------------------------

/**
 * A gateway. Which machines hold a key for it is not written here: it follows
 * from the machine records — each names the gateway it uses itself for an
 * agent only when its runner read a key for it (see `keyHoldersOf`).
 */
export const ModelCatalogSourceSchema = z.object({
    id: z.string().regex(MODEL_SOURCE_ID_PATTERN),
    name: z.string().trim().min(1).max(64),
    baseUrl: gatewayUrl,
    /**
     * A gateway on a loopback address (`127.0.0.1`, `localhost`, `::1`) is
     * told apart by machine as well as by address: this is the id of the
     * machine that reported it, and two machines with a gateway on the same
     * loopback address have two gateways. Other machines use it through the
     * hub like any gateway whose key is elsewhere — the machine named here
     * makes the call — and only that machine tries it. Absent for every
     * other gateway.
     */
    machineId: z.string().min(1).max(128).optional(),
    /**
     * Pin this gateway's relay to one machine (for a shared engine on that
     * machine's loopback): every caller's calls go through that runner. Unlike
     * `machineId`, the hub relays calls through this machine from every other
     * machine too. Absent means the caller's own machine. Changing it clears
     * the stored key.
     */
    relayMachineId: z.string().min(1).max(128).optional(),
    /**
     * The Agent Runtime whose embedded model gateway serves this channel
     * (`2.2-W1-08` / P10): its routes + key are dispatched there. Absent for
     * sources from older hubs; the hub computes a fallback.
     */
    servingRuntimeId: z.string().min(1).max(128).optional(),
    /** ACP-family platform that collected this channel (`pi`, `opencode`, …), when not claude/codex/dsh. */
    collectedPlatform: optionalTrimmedString(32),
    /**
     * Ids of gateways that were merged into this one when the catalog was
     * read (the same address, spelled another way): their models, sessions
     * and tokens are this gateway's. A session or a token that names one of
     * these means this gateway.
     */
    formerIds: z.array(z.string().regex(MODEL_SOURCE_ID_PATTERN)).max(64).optional(),
    /**
     * Ids of gateways whose Claude Code side was filed under this one when
     * the catalog was read (a machine stopped holding a key of that one for
     * Claude Code, and this gateway at the same address holds one): their
     * Claude Code sessions and tokens are this gateway's. The gateway that
     * had the id may still be there for dsh (`dsh.formerIds`).
     */
    claudeFormerIds: z.array(z.string().regex(MODEL_SOURCE_ID_PATTERN)).max(64).optional(),
    /** Set once a machine was read that holds a Claude Code key for this gateway. */
    claude: z.object({
        /** Which environment variable Claude Code reads the key from on the machines that use this gateway. */
        authEnvName: z.enum(['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']),
        /** The model Claude Code's small background work runs on (its "haiku" seat). */
        fastModel: optionalTrimmedString(256),
        /** Append `[1m]` to the model names Claude Code is started with (Claude Code turns it into the 1M-context request header). */
        context1m: z.boolean(),
    }).optional(),
    /**
     * The route of the machine that filed this gateway, when the machine
     * reaches it through one of its own dsh routes. Several of a machine's
     * routes may name one address with a different key each: they are
     * different gateways to the owner (a different upstream behind the same
     * front), so each route is its own source, keyed here.
     */
    dshRoute: optionalTrimmedString(64),
    /**
     * Ids of gateways whose dsh side was filed under this one when the
     * catalog was read (a machine stopped holding a key of that one for dsh,
     * and this gateway at the same address holds one — a route of the
     * machine's own that was filed under another id before): their dsh
     * sessions and tokens are this gateway's. The gateway that had the id
     * may still be there for Claude Code (`claudeFormerIds`).
     */
    dshFormerIds: z.array(z.string().regex(MODEL_SOURCE_ID_PATTERN)).max(64).optional(),
    /** Set once a machine was read that holds a dsh key for this gateway. */
    dsh: z.object({
        /** The name the machine's route shows (the owner's name for the group). */
        routeName: optionalTrimmedString(64),
        /** The protocol dsh talks to this gateway with; absent means `anthropic-messages`. */
        protocol: DshProtocolSchema.optional(),
        /** What the route that filed this gateway said besides its address, key and models (for example `reasoning`), kept as it was. */
        provider: z.record(z.string(), z.unknown()).optional(),
    }).optional(),
    /** Track 3-A: Codex CLI side of a gateway (Responses wire protocol by default). */
    codex: z.object({
        protocol: z.enum(['openai-responses']).optional(),
    }).optional(),
    discoveredAt: z.number().int().nullable(),
})

export type ModelCatalogSource = z.infer<typeof ModelCatalogSourceSchema>

export const ModelCatalogModelSchema = z.object({
    id: z.string().regex(MODEL_CATALOG_ID_PATTERN),
    sourceId: z.string().regex(MODEL_SOURCE_ID_PATTERN),
    /** The gateway's own model id; dsh is switched to it verbatim. */
    model: trimmedString(256),
    name: optionalTrimmedString(128),
    /** What Claude Code is started with when it differs from `model` (plus the source's `[1m]` rule). */
    claudeModel: optionalTrimmedString(256),
    /** The model as a dsh route of its gateway defines it (limits, efforts, compat…), kept as it was and written as it is. */
    dshModel: z.record(z.string(), z.unknown()).optional(),
    /** Which agents' keys can reach this model on this gateway. */
    agents: z.array(ModelCatalogAgentSchema).min(1).max(3),
    /**
     * Ticked by the owner: appears in the pickers. A model in use on a machine is ticked by
     * the read that first finds it (and, while the owner has not decided about it, by any
     * later read that finds it in use).
     */
    shownInPicker: z.boolean(),
    /**
     * The owner has ticked or unticked this model themselves. From then on the tick is
     * theirs: reading a machine again leaves it as it is.
     */
    tickChosen: z.boolean().optional(),
    /**
     * The gateway no longer lists this model (the owner ticked it, so it was kept
     * rather than dropped). Gone as soon as a gateway lists it again.
     */
    missing: z.boolean().optional(),
    origin: z.enum(['machine', 'discovered', 'manual']),
})

export type ModelCatalogModel = z.infer<typeof ModelCatalogModelSchema>

/** What one machine uses for one agent, as read from the machine. */
export const ModelCatalogMachineAgentSchema = z.object({
    status: ModelCatalogAgentStatusSchema,
    note: optionalTrimmedString(256),
    /**
     * The catalog gateway this machine itself uses for this agent. Named only
     * when the machine's runner read a key for it on the machine — which is
     * what makes this machine one of that gateway's key holders.
     */
    ownSourceId: z.string().regex(MODEL_SOURCE_ID_PATTERN).optional(),
})

export const ModelCatalogMachineSchema = z.object({
    name: z.string().max(128),
    collectedAt: z.number().int(),
    /**
     * What shape of runner's answer this record was read from: `MODEL_CATALOG_READ_VERSION`
     * for a runner that can tell about dsh routes, one less for an older one; absent for a
     * record read before there were routes.
     */
    readWith: z.number().int().optional(),
    /**
     * The last read of this machine that did not succeed: when, and a short
     * code saying why (`timeout`, `runner-not-connected`, `bad-answer`,
     * `runner-error`). Absent once a read succeeded again.
     */
    lastReadError: z.object({ at: z.number().int(), code: z.string().min(1).max(64) }).strict().optional(),
    /**
     * Of the files that hold the machine's setup, as last reported by the runner's
     * heartbeat. Learned from the heartbeat (the collect answer keeps the shape an older
     * hub can read); a later heartbeat with another value has the machine read again.
     */
    setupFingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    claude: ModelCatalogMachineAgentSchema.extend({
        /** The seat values Claude Code resolves on this machine (environment key to model), for naming models of sessions that predate the catalog. */
        seats: z.record(z.string(), z.string()),
    }).optional(),
    dsh: ModelCatalogMachineAgentSchema.extend({
        /** The model a new dsh session on this machine starts with (`null` = dsh's own default). */
        defaultModelId: z.string().max(256).nullable(),
        /**
         * The machine's own `llm-pi-ai` routes as its picker lists them — a name and a list of models each.
         * `sourceId` is the catalog gateway a route was filed under: only a route whose key the runner
         * read, and which does not name this machine itself, is one for others.
         */
        ownRoutes: z.array(z.object({
            routeId: z.string().min(1).max(128),
            displayName: z.string().max(128),
            sourceId: z.string().regex(MODEL_SOURCE_ID_PATTERN).optional(),
            models: z.array(DshModelEntrySchema).max(512),
            /**
             * The route's definition as the machine has it, models included (see the read of shape 3):
             * nothing secret is in it — `apiKeyEnv` names the variable the key lives in. It is what a
             * launch plan repeats when the catalog's routes are written beside the machine's own. Absent
             * for a record read from a runner of an earlier build, or a route that could not be repeated.
             */
            config: z.record(z.string(), z.unknown()).optional(),
        }).strict()).max(64).optional(),
        /** The machine's own `llm-deepseek` configuration as dsh composes it today, without anything secret: repeated when the catalog adds models to that route, since a patch replaces the whole config. */
        ownLlmConfig: z.record(z.string(), z.unknown()).optional(),
        /** The machine's own model entries with everything dsh was told about them. */
        ownModels: z.array(DshModelEntrySchema).max(512).optional(),
    }).optional(),
})

export type ModelCatalogMachine = z.infer<typeof ModelCatalogMachineSchema>

export const ModelCatalogSchema = z.object({
    revision: z.number().int().min(1),
    updatedAt: z.number().int(),
    sources: z.array(ModelCatalogSourceSchema).max(64),
    models: z.array(ModelCatalogModelSchema).max(4000),
    machines: z.record(z.string().min(1).max(128), ModelCatalogMachineSchema),
    /**
     * Machines the owner forgot while they were away: their records are gone,
     * and they are not listed again until the machine is back (it registers,
     * and is read like a machine new to the hub). A machine the hub still
     * knows under another id — the same host and home directory, registered
     * anew — is not listed either, remembered or not.
     */
    forgotten: z.array(z.string().min(1).max(128)).max(64).optional(),
})

export type ModelCatalog = z.infer<typeof ModelCatalogSchema>

// ---------------------------------------------------------------------------
// Hub -> runner: read what a machine uses now. The answer carries SECRETS.
// ---------------------------------------------------------------------------

export const CollectModelSetupRequestSchema = z.object({
    agents: z.array(ModelCatalogAgentSchema).optional(),
    /**
     * `2`: the answer of the shape that carries no key value (`hasKey` says whether there is one).
     * Only a runner with the `model-relay` capability understands it, so the hub asks only such a runner.
     * `3`: the same, with each of the machine's own dsh routes whole (`config`) — asked only of a runner
     * with the `model-catalog-beside-own-routes` capability, the one that can write that row back with
     * the catalog's routes beside the machine's own.
     */
    shape: z.union([z.literal(2), z.literal(3)]).optional(),
}).strict()

export type CollectModelSetupRequest = z.infer<typeof CollectModelSetupRequestSchema>

export const CollectModelSetupResponseSchema = z.object({
    claude: z.object({
        status: ModelCatalogAgentStatusSchema,
        note: optionalTrimmedString(256),
        baseUrl: gatewayUrl.optional(),
        authEnvName: z.enum(['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']).optional(),
        apiKey: z.string().min(1).max(4096).optional(),
        seats: z.record(z.string(), z.string()),
        /** What `claude` lists on this machine right now (value and display name). */
        models: z.array(z.object({ value: z.string().min(1).max(256), displayName: z.string().max(128).optional() }).strict()).max(64).optional(),
    }).strict().optional(),
    dsh: z.object({
        status: ModelCatalogAgentStatusSchema,
        note: optionalTrimmedString(256),
        baseUrl: gatewayUrl.nullable(),
        apiKey: z.string().min(1).max(4096).nullable(),
        defaultModelId: z.string().max(256).nullable(),
        models: z.array(DshModelEntrySchema).max(512),
        /** The `llm-deepseek` configuration as dsh composes it on this machine, without anything secret. */
        ownLlmConfig: z.record(z.string(), z.unknown()).optional(),
        /**
         * The machine's own `llm-pi-ai` routes, when it has any. `providers` is the row as dsh
         * composes it with every secret-looking entry absent (its keys are named, not written);
         * `keys` gives, per route, the value of the key its `apiKeyEnv` names (`null` when the
         * runner could not read it) and whether the route only works on this machine.
         */
        piAi: z.object({
            providers: z.record(z.string(), z.unknown()),
            keys: z.record(z.string(), z.object({
                apiKey: z.string().min(1).max(4096).nullable(),
                machineLocal: z.boolean(),
            }).strict()),
        }).strict().optional(),
    }).strict().optional(),
}).strict()

export type CollectModelSetupResponse = z.infer<typeof CollectModelSetupResponseSchema>

/**
 * The answer of a runner asked with `shape: 2`: the same picture with no key
 * value in it, and the machine's own dsh routes reduced to what the hub may
 * keep — no key, and not even the name of the variable a key lives in.
 */
/** dsh's part of the answer of shape 2: `routes` are the machine's own, reduced to what a hub of either later shape may keep. */
const CollectModelSetupV2DshSchema = z.object({
    status: ModelCatalogAgentStatusSchema,
    note: optionalTrimmedString(256),
    /** The gateway of the fixed route; `null` when that route names no address. */
    baseUrl: gatewayUrl.nullable(),
    /** Whether the runner read the key of the fixed route. */
    hasKey: z.boolean(),
    defaultModelId: z.string().max(256).nullable(),
    models: z.array(DshModelEntrySchema).max(512),
    /** The `llm-deepseek` configuration as dsh composes it on this machine, without anything secret. */
    ownLlmConfig: z.record(z.string(), z.unknown()).optional(),
    /** The machine's own `llm-pi-ai` routes, one entry each. */
    routes: z.array(z.object({
        routeId: z.string().min(1).max(128),
        displayName: z.string().max(64),
        /** The protocol of the route (its `api`); one the catalog does not know stays the machine's own. */
        api: z.string().min(1).max(64),
        baseUrl: gatewayUrl.optional(),
        /** What the route said besides its address, key and models (for example `reasoning`), as it was. */
        provider: z.record(z.string(), z.unknown()).optional(),
        /** The route's model definitions as it has them. */
        models: z.array(z.record(z.string(), z.unknown())).max(512),
        /** Whether the runner read the route's key. */
        hasKey: z.boolean(),
        /** The route names this machine itself: it cannot work from anywhere else. */
        machineLocal: z.boolean(),
    }).strict()).max(64).optional(),
}).strict()

export const CollectModelSetupV2ResponseSchema = z.object({
    claude: z.object({
        status: ModelCatalogAgentStatusSchema,
        note: optionalTrimmedString(256),
        baseUrl: gatewayUrl.optional(),
        authEnvName: z.enum(['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']).optional(),
        /** Whether the runner read a key for that address on its machine. */
        hasKey: z.boolean(),
        seats: z.record(z.string(), z.string()),
        models: z.array(z.object({ value: z.string().min(1).max(256), displayName: z.string().max(128).optional() }).strict()).max(64).optional(),
    }).strict().optional(),
    dsh: CollectModelSetupV2DshSchema.optional(),
}).strict()

export type CollectModelSetupV2Response = z.infer<typeof CollectModelSetupV2ResponseSchema>

/**
 * The answer of a runner asked with `shape: 3`: the picture of shape 2, with
 * each of the machine's own dsh routes whole. `config` is the route's
 * definition as dsh composes it on the machine — its protocol, its address,
 * the name of the variable its key lives in (`apiKeyEnv`), its models as it
 * defines them, and whatever else it says. A name of where a key lives is in
 * it, never a key: a route with a credential written into it makes the
 * machine `legacy`, and is not asked for in this shape.
 */
export const CollectModelSetupV3ResponseSchema = CollectModelSetupV2ResponseSchema.extend({
    dsh: CollectModelSetupV2DshSchema.extend({
        routes: z.array(z.object({
            routeId: z.string().min(1).max(128),
            displayName: z.string().max(64),
            /** The route's definition as dsh composes it on this machine; nothing secret is in it. */
            config: z.record(z.string(), z.unknown()),
            /** Whether the runner read the route's key. */
            hasKey: z.boolean(),
            /** The route names this machine itself: it cannot work from anywhere else. */
            machineLocal: z.boolean(),
        }).strict()).max(64).optional(),
    }),
}).strict()

export type CollectModelSetupV3Response = z.infer<typeof CollectModelSetupV3ResponseSchema>

// ---------------------------------------------------------------------------
// Hub -> runner: try gateways from one machine. The request carries NO KEY: the runner tries, with the key
// it holds on its machine, the gateways it holds one for, and answers `skipped` for the others.
// ---------------------------------------------------------------------------

export const ProbeModelSourceResultSchema = z.object({
    /** `skipped`: this machine holds no key of this agent for the gateway, so there is nothing to try with. */
    state: z.enum(['reachable', 'unauthorized', 'unreachable', 'skipped']),
    /** A short code the page puts into words: `ok`, `no-key`, `http-401`, `http-403`, `http-404`, `network`, `timeout`, `bad-response`. */
    reasonCode: z.string().min(1).max(64),
    httpStatus: z.number().int().optional(),
    latencyMs: z.number().int().optional(),
    /** The gateway's model list, when it gives one. */
    listedModelIds: z.array(trimmedString(256)).max(4000).optional(),
}).strict()

export type ProbeModelSourceResult = z.infer<typeof ProbeModelSourceResultSchema>

export const ProbeModelSourcesRequestSchema = z.object({
    sources: z.array(z.object({
        id: z.string().regex(MODEL_SOURCE_ID_PATTERN),
        baseUrl: gatewayUrl,

        /** The protocol dsh uses with this gateway; it decides how the gateway is asked. Absent means `anthropic-messages`. */
        protocol: DshProtocolSchema.optional(),
        /** A model of this gateway, for the one-token request used when the gateway lists nothing. */
        probeModel: optionalTrimmedString(256),
    }).strict()).max(64),
}).strict()

export type ProbeModelSourcesRequest = z.infer<typeof ProbeModelSourcesRequestSchema>

export const ProbeModelSourcesResponseSchema = z.object({
    results: z.array(z.object({
        id: z.string().regex(MODEL_SOURCE_ID_PATTERN),
        claude: ProbeModelSourceResultSchema,
        dsh: ProbeModelSourceResultSchema,
    }).strict()).max(64),
}).strict()

export type ProbeModelSourcesResponse = z.infer<typeof ProbeModelSourcesResponseSchema>

/** One model listed under a repointed fixed route: the gateway it is on is named with it, since one route now leads to several. */
const FixedRouteModelSchema = z.object({
    sourceId: z.string().regex(MODEL_SOURCE_ID_PATTERN),
    model: DshModelEntrySchema,
}).strict()

// ---------------------------------------------------------------------------
// Hub -> runner: what a session is to be started with. Carries NO KEY. A
// gateway whose key is on this machine is marked `keyHere`, and the runner
// fills the key in from its own memory; every other gateway is reached through
// the hub's entry with the session token in `relay`, which the runner puts
// where that gateway's key would be.
/** The environment keys a launch plan may set for Claude Code (including empty-string blankers for conflicting user settings). */
export const CLAUDE_LAUNCH_ENV_KEYS = [
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_MODEL',
    'ANTHROPIC_SMALL_FAST_MODEL',
    'CLAUDE_CODE_SUBAGENT_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME',
    'ANTHROPIC_DEFAULT_FABLE_MODEL',
    'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
    'CLAUDE_CODE_USE_GATEWAY',
    'CLAUDE_CODE_USE_MANTLE',
    'CLAUDE_CODE_USE_ANTHROPIC_AWS',
    'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
] as const

export type ClaudeLaunchEnvKey = (typeof CLAUDE_LAUNCH_ENV_KEYS)[number]

export const CLAUDE_LAUNCH_ENV_KEY_SET: ReadonlySet<string> = new Set(CLAUDE_LAUNCH_ENV_KEYS)

/** Keys blanked with `""` in `--settings` so conflicting user settings.json env keys do not leak across gateways. */
export const CLAUDE_LAUNCH_BLANK_ENV_KEYS = [
    'ANTHROPIC_SMALL_FAST_MODEL',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
    'CLAUDE_CODE_USE_GATEWAY',
    'CLAUDE_CODE_USE_MANTLE',
    'CLAUDE_CODE_USE_ANTHROPIC_AWS',
    'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
] as const

// ---------------------------------------------------------------------------

/**
 * What a launch plan may carry, and how it relates to what the catalog may
 * hold (64 gateways, 4000 models, 4000 in one model list):
 * - `relaySources` (64) is the catalog's number of gateways: every gateway fits.
 * - `routes` (32) is half of that: a dsh session mounts at most 32 gateways as
 *   routes. The planner puts the machine's own and held gateways first.
 * - `routeModels` (2000) is half of the catalog's models: one route (and the
 *   machine's own) carries at most 2000 models, while one gateway may list
 *   4000. The planner cuts each list: the session's model, then the ticked ones.
 * - `fixedModels` (500) is an eighth: the pointed fixed route carries at most
 *   500 models, while the catalog may hold 4000 dsh models across its
 *   gateways. The planner cuts the same way, then the rest.
 * So what the catalog can hold, a plan either carries or cuts by a known
 * rule — and the hub checks every plan against these before it asks for the
 * session's token; one that does not fit is not handed out.
 */
export const MODEL_LAUNCH_LIMITS = { relaySources: 64, routes: 32, routeModels: 2000, fixedModels: 500 } as const

export const ModelLaunchPlanSchema = z.object({
    catalogRevision: z.number().int().min(1),
    claude: z.object({
        sourceId: z.string().regex(MODEL_SOURCE_ID_PATTERN),
        /** The gateway's address: where the session's proxy talks when the key is on this machine. */
        baseUrl: gatewayUrl,
        /** The models Claude Code is started with. No address and no key: the runner adds both. */
        env: z.record(z.string().min(1).max(128), z.string().max(4096)),
        /** This machine holds a key for the gateway: the session's proxy talks to the gateway itself. */
        keyHere: z.boolean(),
    }).strict().optional(),
    dsh: z.object({
        /** The machine's fixed route, spoken to as the machine itself does; its key stays where the machine keeps it. */
        own: z.object({
            config: z.record(z.string(), z.unknown()),
            models: z.array(DshModelEntrySchema).max(MODEL_LAUNCH_LIMITS.routeModels),
        }).strict().optional(),
        routes: z.array(z.object({
            route: z.string().regex(CATALOG_DSH_ROUTE_PATTERN),
            displayName: z.string().trim().min(1).max(64),
            sourceId: z.string().regex(MODEL_SOURCE_ID_PATTERN),
            baseUrl: gatewayUrl,
            apiKeyEnv: z.string().regex(CATALOG_DSH_KEY_ENV_PATTERN),
            /** The protocol of this route; absent means `anthropic-messages`. */
            api: DshProtocolSchema.optional(),
            /** What the route that filed the gateway said besides these fields (for example `reasoning`), written as it was. */
            provider: z.record(z.string(), z.unknown()).optional(),
            models: z.array(DshModelEntrySchema).max(MODEL_LAUNCH_LIMITS.routeModels),
            /** The definitions of the models as the machine's route has them, by id: written as they are in place of the typed entry. */
            rawModels: z.record(z.string(), z.unknown()).optional(),
            /** This machine holds a key for the gateway. */
            keyHere: z.boolean(),
        }).strict()).max(MODEL_LAUNCH_LIMITS.routes),
        /**
         * A machine whose own dsh routes another tool wrote: that row is left
         * alone, and the fixed route is pointed at the session's proxy with
         * these under it — the models of gateways that are reached through the
         * hub. `original` is the machine's own fixed route as dsh composes it
         * (nothing secret in it): what the route is back to once this is off.
         */
        fixed: z.object({
            models: z.array(FixedRouteModelSchema).max(MODEL_LAUNCH_LIMITS.fixedModels),
            original: z.record(z.string(), z.unknown()),
        }).strict().optional(),
        /**
         * The machine's own `llm-pi-ai` routes, to be written back beside the
         * catalog's `routes` (a patch replaces that row whole, so mounting a
         * route of the catalog on a machine whose own routes another tool wrote
         * means repeating its own). Each as the machine has it, with the models
         * the session lists on it: its own as it defines them, then the ones
         * the catalog adds. Only for a runner that can take it.
         */
        ownRoutes: z.array(z.object({
            /** The machine's own name for the route — never one the hub gives its own, which that route would be written over by. */
            route: z.string().min(1).max(128).refine((route) => !CATALOG_DSH_ROUTE_PATTERN.test(route)),
            /** The route's definition as the machine has it, without its model list. Nothing secret in it. */
            config: z.record(z.string(), z.unknown()),
            models: z.array(z.object({
                model: DshModelEntrySchema,
                /** The model's definition as the machine's route has it, written as it is in place of the typed entry. */
                raw: z.record(z.string(), z.unknown()).optional(),
            }).strict()).max(MODEL_LAUNCH_LIMITS.routeModels),
        }).strict()).max(64).optional(),
    }).strict().optional(),
    /**
     * The session's token for the gateways that are not on this machine: the
     * runner points each of them at the hub's entry and puts the token where
     * the key would be. The hub keeps only its hash; nobody writes it down.
     */
    relay: z.object({
        token: z.string().min(16).max(256),
        /** The gateways the token is good for. */
        sources: z.array(z.string().regex(MODEL_SOURCE_ID_PATTERN)).min(1).max(MODEL_LAUNCH_LIMITS.relaySources),
    }).strict().optional(),
}).strict()

export type ModelLaunchPlan = z.infer<typeof ModelLaunchPlanSchema>

// ---------------------------------------------------------------------------
// Runner -> wrapper process: what the session's proxy is given. The plan is
// handed over on the wrapper's standard input, which the runner ends — not in
// its environment, which stays readable for as long as the process lives and
// so is no place for the session's token the plan carries. The environment
// holds only what is no secret: the mark that says the plan is on standard
// input (without it the wrapper reads none), the hub's entry, and, where the
// runner has more than one, the table of its entries. The one place outside the
// machine's own configuration files where a key value can be is the wrapper's
// memory (this machine's own Claude Code key when the plan asks for it, or
// the keys of a plan from a hub of the previous build), and it is written
// nowhere. A gateway that is not on this machine has the hub's entry for its
// address and the session's token where its key would be, with `framed` set:
// the entry's answer comes in frames. During the upgrade window a wrapper
// that a runner of the previous build started still takes the plan from its
// environment once and drops it from there.
// ---------------------------------------------------------------------------

export const SessionLaunchPlanSchema = z.object({
    catalogRevision: z.number().int().min(1),
    /** Claude Code: goes into the settings file the session is started with. Empty values explicitly blank conflicting keys in ~/.claude/settings.json. */
    claude: z.object({
        sourceId: z.string().regex(MODEL_SOURCE_ID_PATTERN),
        env: z.record(z.string().min(1).max(128), z.string().max(4096)),
        /** The address in `env` is the hub's entry and the key in it a session token: the answer comes in frames. */
        framed: z.literal(true).optional(),
    }).strict().optional(),
    /**
     * dsh: the machine's fixed route gets every model the plan lists for it
     * (its configuration repeated, since a patch replaces it whole), and one
     * extra route per other gateway, whose key is put into the process
     * environment under `apiKeyEnv`.
     */
    dsh: z.object({
        own: z.object({
            config: z.record(z.string(), z.unknown()),
            models: z.array(DshModelEntrySchema).max(2000),
        }).strict().optional(),
        routes: z.array(z.object({
            route: z.string().regex(CATALOG_DSH_ROUTE_PATTERN),
            displayName: z.string().trim().min(1).max(64),
            baseUrl: gatewayUrl,
            apiKeyEnv: z.string().regex(CATALOG_DSH_KEY_ENV_PATTERN),
            apiKey: z.string().min(1).max(4096),
            /** The protocol of this route; absent means `anthropic-messages`. */
            api: DshProtocolSchema.optional(),
            /** What the route said besides these fields (for example `reasoning`), written as it was. */
            provider: z.record(z.string(), z.unknown()).optional(),
            models: z.array(DshModelEntrySchema).max(2000),
            /** The definitions of the models as the machine's route has them, by id: written as they are in place of the typed entry. */
            rawModels: z.record(z.string(), z.unknown()).optional(),
            /** The address is the hub's entry and the key a session token: the answer comes in frames. */
            framed: z.literal(true).optional(),
        }).strict()).max(32),
        /** The fixed route as the wrapper takes it: each model with the hub's entry and the session's token to reach its gateway with. */
        fixed: z.object({
            original: z.record(z.string(), z.unknown()),
            models: z.array(z.object({
                sourceId: z.string().regex(MODEL_SOURCE_ID_PATTERN),
                entry: gatewayUrl,
                apiKey: z.string().min(1).max(4096),
                model: DshModelEntrySchema,
            }).strict()).max(500),
        }).strict().optional(),
        /** The machine's own `llm-pi-ai` routes, written back beside the catalog's `routes` with these models on each. */
        ownRoutes: z.array(z.object({
            route: z.string().min(1).max(128).refine((route) => !CATALOG_DSH_ROUTE_PATTERN.test(route)),
            config: z.record(z.string(), z.unknown()),
            models: z.array(z.object({
                model: DshModelEntrySchema,
                raw: z.record(z.string(), z.unknown()).optional(),
            }).strict()).max(2000),
        }).strict()).max(64).optional(),
    }).strict().optional(),
}).strict()

export type SessionLaunchPlan = z.infer<typeof SessionLaunchPlanSchema>

// ---------------------------------------------------------------------------
// Pickers and the settings page. Never carry a key.
// ---------------------------------------------------------------------------

/** A gateway as the settings page shows it: the stored one, in which nothing is a secret. Which machines hold a key for it is in each machine's status (`holds`). */
export const ModelCatalogSourceViewSchema = ModelCatalogSourceSchema

export type ModelCatalogSourceView = z.infer<typeof ModelCatalogSourceViewSchema>

export const ModelCatalogMachineAgentViewSchema = z.object({
    status: z.enum(['managed', 'routes', 'legacy', 'unconfigured', 'unsupported', 'old-runner', 'not-collected']),
    note: optionalTrimmedString(256),
})

export const ModelCatalogReachabilityViewSchema = z.object({
    claude: ProbeModelSourceResultSchema,
    dsh: ProbeModelSourceResultSchema,
    codex: ProbeModelSourceResultSchema.optional(),
    checkedAt: z.number().int().nullable(),
})

export const ModelCatalogMachineStatusSchema = z.object({
    machineId: z.string(),
    name: z.string().max(128),
    online: z.boolean(),
    /** The runner can read its setup and start sessions from a launch plan. */
    capable: z.boolean(),
    collectedAt: z.number().int().nullable(),
    /** The last read that did not succeed: when, and a code saying why. `null` when the last read succeeded (or none was tried). */
    lastReadError: z.object({ at: z.number().int(), code: z.string().min(1).max(64) }).strict().nullable(),
    /** The hub no longer lists this machine (it registered anew under another id, or was removed): it can be forgotten (`DELETE /api/model-catalog/machines/:id`). */
    gone: z.literal(true).optional(),
    /** The runner's relay socket to the hub is connected just now: it can make calls for the gateways it holds keys for. */
    relayConnected: z.boolean(),
    claude: ModelCatalogMachineAgentViewSchema,
    dsh: ModelCatalogMachineAgentViewSchema,
    /** Codex has no machine-side setup collection yet; absent in older hub answers. */
    codex: ModelCatalogMachineAgentViewSchema.optional(),
    /** Per catalog source, as probed from this machine. Absent = never probed. */
    reachability: z.record(z.string().regex(MODEL_SOURCE_ID_PATTERN), ModelCatalogReachabilityViewSchema),
    /** The gateways this machine holds a key for, as it was read: the one Claude Code uses, and those its dsh routes were filed under. */
    holds: z.object({
        claude: z.string().regex(MODEL_SOURCE_ID_PATTERN).nullable(),
        dsh: z.array(z.string().regex(MODEL_SOURCE_ID_PATTERN)),
    }),
    /**
     * The groups this machine has, as it lists them itself: what it uses for
     * Claude Code (its gateway), then what it uses for dsh — its default
     * route first, then each of its own routes in its order. A gateway that
     * serves both agents on this machine is one group, named for both. A dsh
     * route whose key the runner could not read has no catalog gateway: its
     * models are named as the route lists them, and nothing can be ticked.
     * Absent until the machine was read.
     */
    groups: z.array(z.object({
        /** The catalog gateway; absent for a dsh route with no gateway of the catalog. */
        sourceId: z.string().regex(MODEL_SOURCE_ID_PATTERN).optional(),
        /** What the machine calls it: the dsh route's own name, else the gateway's name. */
        name: z.string().max(128),
        /** The agents this machine uses this group for. */
        agents: z.array(ModelCatalogAgentSchema).min(1).max(3),
        /** How dsh reaches it on this machine: its default route (`fixed`), and the ids of its own routes that lead here (`routes`). */
        dsh: z.object({
            fixed: z.literal(true).optional(),
            routes: z.array(z.string().min(1).max(128)).max(8).optional(),
        }).strict().optional(),
        /** Of a dsh route with no catalog gateway: its models as the route lists them. */
        routeModels: z.array(z.object({ id: z.string().min(1).max(256), name: optionalTrimmedString(256) }).strict()).max(512).optional(),
        /** How many models the catalog holds for this group, for these agents. */
        models: z.number().int(),
    }).strict()).max(128).optional(),
})

export type ModelCatalogMachineStatus = z.infer<typeof ModelCatalogMachineStatusSchema>
/** One group of a machine, as the settings page lists it per machine. */
export type ModelCatalogGroupView = NonNullable<ModelCatalogMachineStatus['groups']>[number]

export const ModelCatalogStatusResponseSchema = z.object({
    /**
     * The owner switched the catalog off. It then stays off: a runner that
     * restarts does not bring it back, and machines answer the model lists
     * themselves again. Only reading a machine from the page switches it on.
     */
    /**
     * The owner switched the catalog off. `null` when the hub cannot say —
     * the catalog is broken and the settings file cannot be read.
     */
    disabled: z.boolean().nullable(),
    /**
     * Why the catalog is not served at all, or `null` when it is. In either
     * case the catalog is neither read, changed, planned nor relayed until
     * the hub is restarted with the cause fixed; every change answers 503
     * `catalog-broken`.
     * `migration-failed`: the hub's start could not take the keys an earlier
     * version stored out of its settings file (tried twice).
     * `unreadable-not-set-aside`: a stored catalog cannot be read and could
     * not be set aside either (the settings file could not be written); the
     * catalog is left whole where it is, and nothing is written over it.
     */
    broken: z.enum(['migration-failed', 'unreadable-not-set-aside']).nullable(),
    /**
     * A catalog stored in the settings file could not be read (a later build
     * changed its shape, or one entry does not fit the contract). It was set
     * aside under `modelCatalogUnreadable` — nothing is written over it — and
     * nothing is written in its place until the owner acknowledges this on the
     * page (`POST /api/model-catalog/unreadable/acknowledge`). While so, the
     * catalog's changes answer 409 `catalog-unreadable`.
     */
    unreadable: z.boolean(),
    /** Absent until the first machine that can be read has been read. */
    catalog: z.object({
        revision: z.number().int(),
        updatedAt: z.number().int(),
        sources: z.array(ModelCatalogSourceViewSchema),
        models: z.array(ModelCatalogModelSchema),
    }).strict().nullable(),
    machines: z.array(ModelCatalogMachineStatusSchema),
})

export type ModelCatalogStatusResponse = z.infer<typeof ModelCatalogStatusResponseSchema>

// ---------------------------------------------------------------------------
// The hub's record of the calls that went through its entry: shown on the
// settings page. Never a key, a token, or anything that was said.
// ---------------------------------------------------------------------------

export const ModelCallAuditRowSchema = z.object({
    at: z.number().int(),
    /** The session that asked; `null` for a call refused before its token said which session it was. */
    sessionId: z.string().max(128).nullable(),
    /** The machine whose session asked. */
    caller: z.string().max(128).nullable(),
    /** The machine that holds the gateway's key and made the call. */
    provider: z.string().max(128).nullable(),
    gateway: z.string().max(128),
    model: z.string().max(256).nullable(),
    end: z.enum(['ok', 'cancelled', 'error', 'refused']),
    /** Why it did not end well, in a few words that name no secret. */
    reason: z.string().max(256).nullable(),
    /**
     * The same as a code, for the settings page to put in its own words: one of
     * `MODEL_CALL_REASON_CODES`, or `gateway-<the status>` when the gateway answered 4xx or 5xx
     * (the hub's sentence is `the gateway answered <the status>`). `null` when the call went well.
     * Absent in rows the hub kept before it had codes.
     */
    reasonCode: z.string().max(64).regex(/^[a-z0-9-]+$/).nullable().optional(),
    /**
     * What the gateway answered, as the holder's head frame said; `null` when nothing was heard
     * from it (the call was refused, or failed on the way). Absent in rows the hub kept before it
     * kept this.
     */
    status: z.number().int().min(100).max(599).nullable().optional(),
    bytesIn: z.number().int(),
    bytesOut: z.number().int(),
    ms: z.number().int(),
    /** Request body wire encoding when compressed on the relay hop (`zstd`); absent when sent uncompressed. */
    reqEncoding: z.enum(['zstd']).optional(),
    /** Wire bytes received for a compressed request body (`bytesIn` records raw uncompressed size); absent when uncompressed. */
    wireBytesIn: z.number().int().min(0).optional(),
    /** Whether any downstream response frames were sent zstd-compressed (`DATA_ZSTD`); absent when uncompressed. */
    downCompressed: z.boolean().optional(),
}).strict()

export type ModelCallAuditRow = z.infer<typeof ModelCallAuditRowSchema>

/**
 * Why a call through the hub's entry ended as it did, for the settings page to put in its own
 * words (`ModelCallAuditRow.reasonCode`; `reason` stays the hub's English sentence). A gateway
 * that answered 4xx or 5xx has a code of its own, `gateway-<the status>`, which is not listed
 * here: a page matches it by its prefix. A refused call was refused before anything was sent to
 * a runner; the others are calls that began.
 */
export const MODEL_CALL_REASON_CODES = [
    // Refused.
    /** No session token came with the call. */
    'no-token',
    /** The token is none any live session was given. */
    'token-unknown',
    /** The session's token was idle for longer than it stays good. */
    'token-expired',
    /** The session was not given that gateway. */
    'gateway-not-given',
    /** The catalog has no such gateway. */
    'gateway-unknown',
    /** The request is larger than `MODEL_RELAY_MAX_BODY_BYTES`. */
    'body-too-large',
    /** No machine holding the gateway's key is online. */
    'holder-offline',
    /** A machine holding the key is online, but its runner's relay socket to the hub is not connected. */
    'holder-relay-disconnected',
    /** No holder is connected, and the hub cannot say whether the machine is online. */
    'holder-not-connected',
    /** More calls from one session than `MODEL_CALL_SESSION_RATE` allows. */
    'rate-limited-session',
    /** More calls from one address than `MODEL_CALL_ADDRESS_RATE` allows. */
    'rate-limited-address',
    // Begun, and ended as an error.
    /** The runner does not know the session's token: its registration never reached it. */
    'runner-not-admitted',
    /** The runner holds no key for the gateway. */
    'runner-no-key',
    /** The runner was told of the call and did not own up to it (`ack`) within `MODEL_RELAY_ACK_TIMEOUT_MS`. */
    'runner-ack-timeout',
    /** The runner could not reach the gateway: nothing answered. */
    'gateway-unreachable',
    /** The runner could not reach the gateway: it timed out. */
    'gateway-unreachable-timeout',
    /** The runner could not reach the gateway: its certificate was not taken. */
    'gateway-unreachable-tls',
    /** The gateway did not begin its answer within `MODEL_RELAY_TTFB_TIMEOUT_MS`. */
    'gateway-first-byte-timeout',
    /** The gateway's answer began, then said nothing for `MODEL_RELAY_DATA_IDLE_TIMEOUT_MS`. */
    'gateway-stream-idle-timeout',
    /** The runner's relay socket closed while the call was under way. */
    'holder-went-away',
    /** A frame to the runner was dropped: too much was waiting on its socket. */
    'holder-frame-dropped',
    /** The call ran past `MODEL_RELAY_MAX_CALL_MS`. */
    'hub-time-limit',
    /** The catalog was switched off while the call was under way. */
    'catalog-switched-off',
    /** The runner reported an error of a kind the hub does not name. */
    'runner-error',
    // Cancelled.
    /** The session gave the call up. */
    'cancelled',
] as const

export type ModelCallReasonCode = (typeof MODEL_CALL_REASON_CODES)[number] | `gateway-${number}`

/** Calls the entry did not keep one by one, only counted: in all since the hub started, and in the last hour. */
export const ModelCallCountersSchema = z.object({
    total: z.number().int(),
    lastHour: z.number().int(),
}).strict()

/** Calls refused for want of a valid session token (no token, or none any live session was given), by reason. */
export const ModelCallRefusedWithoutTokenSchema = ModelCallCountersSchema.extend({
    byReason: z.record(z.string(), z.number().int()),
}).strict()

export type ModelCallRefusedWithoutToken = z.infer<typeof ModelCallRefusedWithoutTokenSchema>

/** Calls answered 429: by whether it was the session's doing or its address's. */
export const ModelCallRateLimitedSchema = ModelCallCountersSchema.extend({
    byScope: z.object({ session: z.number().int(), address: z.number().int() }).strict(),
}).strict()

export type ModelCallRateLimited = z.infer<typeof ModelCallRateLimitedSchema>

/**
 * What the entry takes from one session: 30 calls a second, 60 at once. A session's agent makes a
 * handful of calls a second at the very most; a loop that is stuck makes hundreds, and each one is
 * a request body read in full and handed to a runner.
 */
export const MODEL_CALL_SESSION_RATE = { perSecond: 30, burst: 60 } as const
/**
 * What the entry takes from one address: 100 calls a second, 200 at once. Behind the hub's reverse
 * proxy every caller has that one address (the hub does not read `X-Forwarded-For`), so there all
 * the sessions share a single allowance — which is why it is charged for calls that carry a valid
 * session token only: a flood that has no token must not take the entry away from them. The
 * proxy's own limit, per source, stays the first line.
 */
export const MODEL_CALL_ADDRESS_RATE = { perSecond: 100, burst: 200 } as const
/**
 * What the entry takes from one address in calls that carry no valid session token: 50 a second,
 * 100 at once. This is for the flood itself — no row, no work; over it the answer is 429 — and it
 * is kept apart from `MODEL_CALL_ADDRESS_RATE`, so that it can never crowd out a session.
 */
export const MODEL_CALL_ANONYMOUS_RATE = { perSecond: 50, burst: 100 } as const

export const ModelCallAuditResponseSchema = z.object({
    /** How long the hub keeps these records. */
    retainedDays: z.number().int(),
    calls: z.array(ModelCallAuditRowSchema).max(500),
    /**
     * Calls refused for want of a valid session token: counted since the hub started, not kept
     * one by one (they name no session, and whoever sends them need not be one of the hub's own).
     * Absent in answers of a hub that does not count them yet.
     */
    refusedWithoutToken: ModelCallRefusedWithoutTokenSchema.optional(),
    /** Calls answered 429 by the entry's own rate limit: counted the same way. */
    rateLimited: ModelCallRateLimitedSchema.optional(),
}).strict()

export type ModelCallAuditResponse = z.infer<typeof ModelCallAuditResponseSchema>


export const UpdateModelCatalogSourceRequestSchema = z.object({
    name: optionalTrimmedString(64),
    /**
     * Pin this gateway's relay to one machine; `null` clears the pin (back to
     * the caller's own machine). The hub clears the stored key when it changes.
     */
    relayMachineId: z.preprocess(
        (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
        z.string().trim().min(1).max(128).nullable().optional()
    ),
    /**
     * Rebind the channel's serving runtime (`2.2-W1-08` / P10); `null` or
     * `""` clears the binding.
     */
    servingRuntimeId: z.preprocess(
        (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
        z.string().trim().min(1).max(128).nullable().optional()
    ),
    /**
     * Move the gateway to another address: it keeps its id (sessions name it
     * by that), its models and its ticks. Another gateway must not already
     * have the address (409 `gateway-exists`).
     */
    baseUrl: gatewayUrl.optional(),
    fastModel: z.preprocess(
        (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
        z.string().trim().min(1).max(256).nullable().optional()
    ),
    context1m: z.boolean().optional(),
}).strict()

export type UpdateModelCatalogSourceRequest = z.infer<typeof UpdateModelCatalogSourceRequestSchema>

export const AddModelCatalogModelRequestSchema = z.object({
    sourceId: z.string().regex(MODEL_SOURCE_ID_PATTERN),
    model: trimmedString(256),
    name: optionalTrimmedString(128),
    claudeModel: optionalTrimmedString(256),
}).strict()

export type AddModelCatalogModelRequest = z.infer<typeof AddModelCatalogModelRequestSchema>

export const UpdateModelCatalogModelRequestSchema = z.object({
    name: z.preprocess(
        (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
        z.string().trim().min(1).max(128).nullable().optional()
    ),
    claudeModel: z.preprocess(
        (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
        z.string().trim().min(1).max(256).nullable().optional()
    ),
    shownInPicker: z.boolean().optional(),
}).strict()

export type UpdateModelCatalogModelRequest = z.infer<typeof UpdateModelCatalogModelRequestSchema>

export const SetModelCatalogModelsShownRequestSchema = z.object({
    ids: z.array(z.string().regex(MODEL_CATALOG_ID_PATTERN)).min(1).max(4000),
    shown: z.boolean(),
}).strict()

export type SetModelCatalogModelsShownRequest = z.infer<typeof SetModelCatalogModelsShownRequestSchema>

// ---------------------------------------------------------------------------
// Values the pickers hand back
// ---------------------------------------------------------------------------

/** The dsh route a catalog source is mounted under; a machine's own gateway stays on dsh's fixed `deepseek-official` route. */
export function catalogRouteName(sourceId: string): string {
    return `${CATALOG_DSH_ROUTE_PREFIX}${sourceId.slice('src_'.length)}`
}

export function catalogKeyEnvName(sourceId: string): string {
    return `${CATALOG_DSH_KEY_ENV_PREFIX}${sourceId.slice('src_'.length)}`
}

/** The environment variable dsh reads a catalog source's key from. */
export function sourceIdOfCatalogRoute(route: string): string | null {
    const match = /^berry-([a-z0-9]{8})$/.exec(route)
    return match ? `src_${match[1]}` : null
}

/** dsh names a model by the pair (route, model id), encoded the way its config option is. */
export function dshModelValue(route: string, modelId: string): string {
    return JSON.stringify([route, modelId])
}

export function parseDshModelValue(value: string): { route: string; modelId: string } | null {
    try {
        const parsed: unknown = JSON.parse(value)
        if (!Array.isArray(parsed) || parsed.length !== 2) return null
        const [route, modelId] = parsed
        if (typeof route !== 'string' || route.length === 0 || typeof modelId !== 'string' || modelId.length === 0) return null
        return { route, modelId }
    } catch {
        return null
    }
}

const CLAUDE_CATALOG_VALUE = /^src_[a-z0-9]{8}:/

/**
 * What the Claude picker hands back for a catalog model: the source id, a
 * colon, and the model string Claude Code is started with. A value without
 * the prefix is what `claude` lists itself (an alias or a model id) and goes
 * to the machine as it is.
 */
export function claudeCatalogValue(sourceId: string, claudeModel: string): string {
    return `${sourceId}:${claudeModel}`
}

export function parseClaudeCatalogValue(value: string): { sourceId: string; model: string } | null {
    if (!CLAUDE_CATALOG_VALUE.test(value)) return null
    const index = value.indexOf(':')
    const model = value.slice(index + 1)
    return model ? { sourceId: value.slice(0, index), model } : null
}

/** Claude Code's `[1m]` suffix marks the 1M-context request; the gateway knows the model without it. */
export function stripClaude1mSuffix(model: string): string {
    return model.replace(/\[1m\]$/i, '')
}

/** Normalize a trailing `[1M]` / `[1m]` context suffix to lowercase `[1m]`, which Claude Code expects. */
export function normalizeClaude1mSuffix(model: string): string {
    return model.replace(/\[1m\]$/i, '[1m]')
}

/** The string Claude Code is started with for a catalog model. */
export type ModelCatalogProtocol =
    | 'anthropic-messages'
    | 'openai-responses'
    | 'openai-completions'
    | 'google-generative-ai'

/** The upstream protocol a catalog source speaks (its first configured facet). */
export function modelCatalogSourceProtocol(
    source: Pick<ModelCatalogSource, 'claude' | 'dsh' | 'codex'>
): ModelCatalogProtocol {
    if (source.dsh) return source.dsh.protocol ?? 'anthropic-messages'
    if (source.codex) return 'openai-responses'
    return 'anthropic-messages'
}

/**
 * The Agent Runtime machine a source is served by: its explicit binding,
 * else the legacy pin / loopback machine; `null` when the hub must fall back
 * to the machine holding it.
 */
export function modelCatalogServingRuntimeId(
    source: Pick<ModelCatalogSource, 'servingRuntimeId' | 'relayMachineId' | 'machineId'>
): string | null {
    return source.servingRuntimeId ?? source.relayMachineId ?? source.machineId ?? null
}

export function claudeModelString(source: ModelCatalogSource, model: ModelCatalogModel): string {
    if (model.claudeModel) return normalizeClaude1mSuffix(model.claudeModel)
    const bare = stripClaude1mSuffix(model.model)
    return source.claude?.context1m ? `${bare}[1m]` : model.model
}

// ---------------------------------------------------------------------------
// Calls between runners: frames of the answer a session's proxy gets from the hub's entry.
// The hub's server closes anything that stays silent for 30 s, and a stream that is cut must never
// pass for a finished one — so the answer is framed rather than passed through raw. The runner ↔ hub
// socket carries the same DATA payloads, each binary frame in front of its stream id (4 bytes).
// ---------------------------------------------------------------------------
export const MODEL_RELAY_FRAME = { HEAD: 1, DATA: 2, KEEP_ALIVE: 3, END: 4, ERROR: 5, DATA_ZSTD: 6 } as const
/** Private relay HTTP headers exchanged between SessionProxy and Hub (never forwarded to upstream gateways or local agents). */
export const MODEL_RELAY_BODY_ENCODING_HEADER = 'x-berry-relay-body-encoding'
export const MODEL_RELAY_RAW_BYTES_HEADER = 'x-berry-relay-raw-bytes'
export const MODEL_RELAY_MODEL_HEADER = 'x-berry-relay-model'
export const MODEL_RELAY_CAPS_HEADER = 'x-berry-relay-caps'
export const MODEL_RELAY_ACCEPT_ENCODING_HEADER = 'x-berry-relay-accept-encoding'
/** Relay capability identifiers negotiated between Runner, Hub, and SessionProxy. */
export const MODEL_RELAY_CAP_REQ_ZSTD = 'req-zstd'
export const MODEL_RELAY_CAP_DOWN_ZSTD = 'down-zstd'
/** Bit 31 of the 4-byte binary WS streamId prefix marks a zstd-compressed downstream frame (streamId is always < 2^31). */
export const MODEL_RELAY_WS_ZSTD_BIT = 0x80000000
export const MODEL_RELAY_WS_STREAM_ID_MASK = 0x7fffffff
/** Minimum request body bytes before SessionProxy attempts level-3 zstd compression. */
export const MODEL_RELAY_REQ_ZSTD_MIN_BYTES = 4 * 1024
/** Downstream short-window coalescing delay (ms) after the first chunk is flushed immediately. */
export const MODEL_RELAY_DOWN_COALESCE_MS = 20
/** Downstream coalescing byte threshold before flushing early. */
export const MODEL_RELAY_DOWN_COALESCE_MAX_BYTES = 4 * 1024
/** Minimum coalesced downstream payload bytes before Runner attempts level-1 zstd compression. */
export const MODEL_RELAY_DOWN_ZSTD_MIN_BYTES = 1024

export interface ZstdFrameHeaderInfo {
    /** Whether the bytes begin with a structurally valid RFC 8878 Zstandard frame header. */
    valid: boolean
    /** Declared `Frame_Content_Size` in bytes, `null` if unknown/streamed (or invalid). Exceeding `Number.MAX_SAFE_INTEGER` yields `Infinity`. */
    contentSize: number | null
}

/**
 * Pure RFC 8878 §3.1.1 Zstandard frame header parser for pre-decompression Zip-Bomb rejection.
 * No Node or Bun built-ins so this module stays importable from the web bundle.
 */
export function parseZstdFrameContentSize(bytes: Uint8Array): ZstdFrameHeaderInfo {
    if (bytes.byteLength < 5) return { valid: false, contentSize: null }
    // Zstandard Frame Magic_Number: 0xFD2FB528 little-endian (28 B5 2F FD).
    if (bytes[0] !== 0x28 || bytes[1] !== 0xb5 || bytes[2] !== 0x2f || bytes[3] !== 0xfd) {
        return { valid: false, contentSize: null }
    }
    const fhd = bytes[4]!
    // RFC 8878 §3.1.1.1.1: Reserved bit (bit 3) MUST be zero.
    if ((fhd & 0x08) !== 0) return { valid: false, contentSize: null }
    const fcsFlag = (fhd >>> 6) & 0x03
    const singleSegment = (fhd & 0x20) !== 0
    const dictIdFlag = fhd & 0x03
    const dictIdSize = dictIdFlag === 0 ? 0 : dictIdFlag === 1 ? 1 : dictIdFlag === 2 ? 2 : 4
    const offset = 5 + (singleSegment ? 0 : 1) + dictIdSize
    const fcsSize = fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8
    if (bytes.byteLength < offset + fcsSize) return { valid: false, contentSize: null }
    if (fcsSize === 0) return { valid: true, contentSize: null }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (fcsSize === 1) return { valid: true, contentSize: bytes[offset]! }
    if (fcsSize === 2) return { valid: true, contentSize: view.getUint16(offset, true) + 256 }
    if (fcsSize === 4) return { valid: true, contentSize: view.getUint32(offset, true) }
    const lo = view.getUint32(offset, true)
    const hi = view.getUint32(offset + 4, true)
    // Values above 2^53 - 1 cannot be represented exactly as a JS number and always exceed any finite body limit.
    const contentSize = hi > 0x1fffff ? Number.POSITIVE_INFINITY : hi * 0x100000000 + lo
    return { valid: true, contentSize }
}
/** How often the hub says "still here" on a stream that has nothing to deliver yet. */
export const MODEL_RELAY_KEEP_ALIVE_MS = 10_000
/**
 * How often the hub pings each runner's relay socket: a WebSocket ping, which no client shows to the
 * runner, and a text frame `{"t":"ping","ts":<the hub's clock in ms>}` that the runner answers with
 * `{"t":"pong","ts":<the same number>}`. A runner of a build from before this answered nothing; it is
 * not held to it.
 */
export const MODEL_RELAY_PING_MS = 15_000
/**
 * How long the hub waits for a word of the runner's own (a pong, an ack, a frame of the answer) on a
 * relay socket that has shown it speaks these frames, before closing it as half-open (4008). Two
 * ping intervals: one missed ping is nothing. The runner, on its side, gives up on a hub that has
 * sent its ping and then says nothing for three ping intervals.
 */
export const MODEL_RELAY_PONG_TIMEOUT_MS = 30_000
/**
 * How long the hub waits for the runner to own up to a call (`ack`) before ending it. A runner of a
 * build from before this never says ack: for it the wait ends with a WebSocket ping — asking whether
 * the socket is still there — and the call goes on.
 */
export const MODEL_RELAY_ACK_TIMEOUT_MS = 30_000
/**
 * How long the hub and the runner each wait for the gateway's answer to begin (covers long-thinking
 * model prefill); after it the call is an error, `gateway-first-byte-timeout`.
 */
export const MODEL_RELAY_TTFB_TIMEOUT_MS = 180_000
/**
 * The longest silence allowed inside the gateway's answer once it began; after it the call is an
 * error, `gateway-stream-idle-timeout`. Five minutes — a model may think for minutes between its
 * words, and a gateway that has nothing more to say is still let go of. The hub and the runner each
 * keep this watch, and every byte of the answer starts it again.
 */
export const MODEL_RELAY_DATA_IDLE_TIMEOUT_MS = 300_000
/** The request body goes to the runner in binary frames of this many bytes, each in front of its stream id: no single WebSocket frame is anywhere near a CDN's one-megabyte limit, and a big body never holds up the small frames behind it. */
export const MODEL_RELAY_BODY_CHUNK_BYTES = 64 * 1024
/** Where a runner keeps its relay socket to the hub. */
export const MODEL_RELAY_RUNNER_PATH = '/api/runner-relay'
/** Where a session's calls go: the hub's entry, then the gateway's id, then the gateway's own path. */
export const MODEL_CALL_PREFIX = '/cli/model-call/'
/** How long a call may last in all, whatever went on inside it (the waits above end most calls sooner). */
export const MODEL_RELAY_MAX_CALL_MS = 30 * 60_000
/** A session token nobody has used for this long is dead. */
export const MODEL_RELAY_TOKEN_IDLE_MS = 12 * 60 * 60_000
/** The largest request body the entry takes. */
export const MODEL_RELAY_MAX_BODY_BYTES = 32 * 1024 * 1024
/** How long the hub keeps its record of calls. */
export const MODEL_RELAY_AUDIT_DAYS = 7

/** A dsh model value on the `deepseek-official` route names a model of the machine's own gateway. */
export const DSH_OWN_ROUTE = 'deepseek-official'
