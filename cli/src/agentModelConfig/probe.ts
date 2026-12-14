import {
    DSH_DEFAULT_PROTOCOL,
    ProbeModelSourcesRequestSchema,
    type DshProtocol,
    type ProbeModelSourceResult,
    type ProbeModelSourcesRequest,
    type ProbeModelSourcesResponse,
} from '@berry/protocol/modelCatalog'
import { MachineKeyStore, keyFor } from '@/modelRelay/machineKeys'

const DEFAULT_TIMEOUT_MS = 8_000
const DEFAULT_CONCURRENCY = 4
const MAX_LISTED_MODELS = 4000
const MAX_MODEL_ID_LENGTH = 256
const PROBE_USER_AGENT = 'berry-bot-model-probe'

/**
 * Compatibility path suffixes common on Anthropic-style proxy gateways (e.g.
 * DeepSeek `https://api.deepseek.com/anthropic`, DashScope `/apps/anthropic`).
 * When `{baseUrl}/v1/models` and `{baseUrl}/models` return 404, stripping one
 * of these suffixes lets `/v1/models` resolve on the gateway root.
 */
const COMPAT_PATH_SUFFIXES = [
    '/api/anthropic',
    '/apps/anthropic',
    '/anthropic',
    '/claudecode',
    '/coding',
] as const

/** new-api endpoint types that are never chat/messages models and should not pollute the picker. */
const NON_CHAT_ENDPOINT_TYPES: ReadonlySet<string> = new Set([
    'image-generation',
    'openai-video',
    'embeddings',
    'jina-rerank',
    'audio-speech',
    'audio-transcription',
])

export type ProbeModelSourcesDeps = {
    fetch?: typeof globalThis.fetch
    timeoutMs?: number
    concurrency?: number
    /** This machine's keys, as its runner holds them; read from the machine when not given. */
    keys?: MachineKeyStore
}

function normalizeBaseUrl(baseUrl: string): string {
    return baseUrl.trim().replace(/\/+$/, '')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonChatOnlyModel(entry: Record<string, unknown>): boolean {
    const types = entry.supported_endpoint_types
    if (!Array.isArray(types) || types.length === 0) return false
    const stringTypes = types.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    if (stringTypes.length === 0) return false
    return stringTypes.every((item) => NON_CHAT_ENDPOINT_TYPES.has(item.trim().toLowerCase()))
}

function pushUniqueId(raw: unknown, seen: Set<string>, out: string[]): void {
    if (typeof raw !== 'string') return
    const trimmed = raw.trim()
    if (trimmed.length === 0 || trimmed.length > MAX_MODEL_ID_LENGTH) return
    if (seen.has(trimmed)) return
    seen.add(trimmed)
    out.push(trimmed)
}

function extractModelIds(parsed: unknown): string[] | null {
    if (!isPlainObject(parsed)) return null
    const seen = new Set<string>()
    const out: string[] = []
    if (Array.isArray(parsed.data)) {
        for (const entry of parsed.data) {
            if (isPlainObject(entry) && !isNonChatOnlyModel(entry)) {
                pushUniqueId(entry.id, seen, out)
            }
            if (out.length >= MAX_LISTED_MODELS) break
        }
        return out
    }
    if (Array.isArray(parsed.models)) {
        for (const entry of parsed.models) {
            if (isPlainObject(entry) && !isNonChatOnlyModel(entry)) {
                const raw = entry.id ?? entry.name
                // Gemini-style listings name a model "models/<id>".
                pushUniqueId(typeof raw === 'string' && raw.startsWith('models/') ? raw.slice('models/'.length) : raw, seen, out)
            }
            if (out.length >= MAX_LISTED_MODELS) break
        }
        return out
    }
    return null
}

/**
 * Candidate model-list URLs for a gateway root, ordered from most direct to
 * suffix-stripped fallbacks. A Gemini-native route's root ends in `/v1beta`
 * and lists at `/models`; the others list at `/v1/models` or `/models`.
 */
function buildModelsCandidateUrls(root: string, protocol: DshProtocol = DSH_DEFAULT_PROTOCOL): string[] {
    const urls: string[] = []
    const add = (url: string) => {
        if (!urls.includes(url)) urls.push(url)
    }
    if (protocol === 'google-generative-ai') {
        add(`${root}/models`)
        add(`${root}/v1beta/models`)
    } else if (/\/v\d+[a-z]*$/i.test(root)) {
        // A root that already ends in a version segment (a dsh route's usually does: `…/v1`) lists at its own `/models`.
        add(`${root}/models`)
    }
    add(`${root}/v1/models`)
    add(`${root}/models`)
    const lower = root.toLowerCase()
    for (const suffix of COMPAT_PATH_SUFFIXES) {
        if (lower.endsWith(suffix) && root.length > suffix.length) {
            const stripped = root.slice(0, root.length - suffix.length).replace(/\/+$/, '')
            if (stripped) {
                if (suffix === '/apps/anthropic') {
                    add(`${stripped}/compatible-mode/v1/models`)
                }
                add(`${stripped}/v1/models`)
                add(`${stripped}/models`)
            }
            break
        }
    }
    return urls
}

type FetchOutcome =
    | { ok: true; response: Response }
    | { ok: false; reasonCode: 'timeout' | 'network' }

async function fetchWithTimeout(
    fetchImpl: typeof globalThis.fetch,
    url: string,
    init: RequestInit,
    timeoutMs: number
): Promise<FetchOutcome> {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
    }, timeoutMs)
    try {
        const response = await fetchImpl(url, { ...init, signal: controller.signal })
        return { ok: true, response }
    } catch {
        return { ok: false, reasonCode: timedOut ? 'timeout' : 'network' }
    } finally {
        clearTimeout(timer)
    }
}

async function readJsonBody(response: Response): Promise<{ ok: true; value: unknown } | { ok: false }> {
    try {
        const text = await response.text()
        return { ok: true, value: JSON.parse(text) }
    } catch {
        return { ok: false }
    }
}

async function discardBody(response: Response): Promise<void> {
    try {
        await response.body?.cancel()
    } catch {
        // ignore cancel errors on already-closed streams
    }
}

/**
 * How a protocol's key travels: dsh sends an anthropic-messages key in
 * `x-api-key`, an OpenAI-protocol key as a bearer token, and a
 * google-generative-ai key in `x-goog-api-key` (measured against dsh
 * 0.2.2-rc.5). Both forms the protocol could take are offered, so gateways
 * that accept either answer.
 */
function buildAuthHeaders(apiKey: string, protocol: DshProtocol = DSH_DEFAULT_PROTOCOL, extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { 'User-Agent': PROBE_USER_AGENT }
    if (protocol === 'google-generative-ai') {
        headers['x-goog-api-key'] = apiKey
        headers.Authorization = `Bearer ${apiKey}`
    } else if (protocol === 'openai-responses' || protocol === 'openai-completions') {
        headers.Authorization = `Bearer ${apiKey}`
    } else {
        headers.Authorization = `Bearer ${apiKey}`
        headers['x-api-key'] = apiKey
    }
    return { ...headers, ...extra }
}

/** The one-token request a gateway gets when it lists nothing: one turn on `probeModel`, in the route's protocol. */
function oneTokenRequest(root: string, protocol: DshProtocol, probeModel: string): { url: string; headers: Record<string, string>; body: string } {
    if (protocol === 'google-generative-ai') {
        return {
            url: `${root}/models/${encodeURIComponent(probeModel)}:generateContent`,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 1 } }),
        }
    }
    if (protocol === 'openai-responses') {
        return {
            url: `${root}/responses`,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: probeModel, input: 'hi', max_output_tokens: 1 }),
        }
    }
    if (protocol === 'openai-completions') {
        return {
            url: `${root}/chat/completions`,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: probeModel, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 }),
        }
    }
    return {
        url: `${root}/v1/messages`,
        headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: probeModel, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
    }
}

async function probeSingleKey(
    baseUrl: string,
    apiKey: string | undefined,
    probeModel: string | undefined,
    fetchImpl: typeof globalThis.fetch,
    timeoutMs: number,
    protocol: DshProtocol = DSH_DEFAULT_PROTOCOL
): Promise<ProbeModelSourceResult> {
    if (!apiKey) {
        return { state: 'skipped', reasonCode: 'no-key' }
    }

    const root = normalizeBaseUrl(baseUrl)
    const startedAt = Date.now()
    const elapsed = () => Math.max(0, Math.round(Date.now() - startedAt))

    const tryModelsEndpoint = async (url: string): Promise<
        | { done: true; result: ProbeModelSourceResult }
        | { done: false; status: number }
    > => {
        const outcome = await fetchWithTimeout(
            fetchImpl,
            url,
            { method: 'GET', headers: buildAuthHeaders(apiKey, protocol) },
            timeoutMs
        )
        if (!outcome.ok) {
            return {
                done: true,
                result: { state: 'unreachable', reasonCode: outcome.reasonCode, latencyMs: elapsed() },
            }
        }
        const { response } = outcome
        const status = response.status
        if (status === 401 || status === 403) {
            await discardBody(response)
            return {
                done: true,
                result: { state: 'unauthorized', reasonCode: `http-${status}`, httpStatus: status, latencyMs: elapsed() },
            }
        }
        if (status >= 200 && status < 300) {
            const json = await readJsonBody(response)
            if (!json.ok) {
                return {
                    done: true,
                    result: { state: 'reachable', reasonCode: 'bad-response', httpStatus: status, latencyMs: elapsed() },
                }
            }
            const listedModelIds = extractModelIds(json.value)
            if (listedModelIds !== null) {
                return {
                    done: true,
                    result: {
                        state: 'reachable',
                        reasonCode: 'ok',
                        httpStatus: status,
                        latencyMs: elapsed(),
                        listedModelIds,
                    },
                }
            }
            return {
                done: true,
                result: { state: 'reachable', reasonCode: 'bad-response', httpStatus: status, latencyMs: elapsed() },
            }
        }
        await discardBody(response)
        if (status === 404 || status === 405) {
            return { done: false, status }
        }
        return {
            done: true,
            result: { state: 'reachable', reasonCode: `http-${status}`, httpStatus: status, latencyMs: elapsed() },
        }
    }

    // 1. Try GET model-list endpoints ({root}/v1/models, {root}/models, and compat-suffix-stripped roots).
    let lastMissStatus = 404
    for (const candidateUrl of buildModelsCandidateUrls(root, protocol)) {
        const attempt = await tryModelsEndpoint(candidateUrl)
        if (attempt.done) return attempt.result
        lastMissStatus = attempt.status
    }

    // 2. Still could not list models -> POST {baseUrl}/v1/messages when we have a model to name.
    if (!probeModel) {
        return {
            state: 'reachable',
            reasonCode: `http-${lastMissStatus}`,
            httpStatus: lastMissStatus,
            latencyMs: elapsed(),
        }
    }

    const one = oneTokenRequest(root, protocol, probeModel)
    const postOutcome = await fetchWithTimeout(
        fetchImpl,
        one.url,
        {
            method: 'POST',
            headers: buildAuthHeaders(apiKey, protocol, one.headers),
            body: one.body,
        },
        timeoutMs
    )
    if (!postOutcome.ok) {
        return { state: 'unreachable', reasonCode: postOutcome.reasonCode, latencyMs: elapsed() }
    }
    const postRes = postOutcome.response
    const postStatus = postRes.status
    if (postStatus === 401 || postStatus === 403) {
        await discardBody(postRes)
        return { state: 'unauthorized', reasonCode: `http-${postStatus}`, httpStatus: postStatus, latencyMs: elapsed() }
    }
    if (postStatus >= 200 && postStatus < 300) {
        const json = await readJsonBody(postRes)
        if (!json.ok) {
            return { state: 'reachable', reasonCode: 'bad-response', httpStatus: postStatus, latencyMs: elapsed() }
        }
        return { state: 'reachable', reasonCode: 'ok', httpStatus: postStatus, latencyMs: elapsed() }
    }
    await discardBody(postRes)
    return { state: 'reachable', reasonCode: `http-${postStatus}`, httpStatus: postStatus, latencyMs: elapsed() }
}

async function runWithConcurrency<T>(tasks: ReadonlyArray<() => Promise<T>>, concurrency: number): Promise<T[]> {
    const limit = Math.max(1, Math.floor(concurrency))
    const results: T[] = new Array(tasks.length)
    let nextIndex = 0

    const worker = async () => {
        while (nextIndex < tasks.length) {
            const index = nextIndex
            nextIndex += 1
            results[index] = await tasks[index]()
        }
    }

    const workerCount = Math.min(limit, tasks.length)
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    return results
}

/**
 * Try gateways from this machine — with this machine's own keys, which the
 * request does not carry — and return reachability + discovered model ids. A
 * gateway this machine holds no key for is `skipped`. Never returns response
 * bodies or keys.
 */
export async function probeModelSources(
    request: ProbeModelSourcesRequest | unknown,
    deps: ProbeModelSourcesDeps = {}
): Promise<ProbeModelSourcesResponse> {
    const parsed = ProbeModelSourcesRequestSchema.safeParse(request)
    if (!parsed.success) {
        // Never include the request payload in the error: it carries API keys.
        throw new Error('Invalid probe-model-sources request')
    }

    const fetchImpl = deps.fetch ?? globalThis.fetch
    const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const concurrency = deps.concurrency ?? DEFAULT_CONCURRENCY
    const held = await (deps.keys ?? new MachineKeyStore()).held()

    type Slot = { sourceIndex: number; agent: 'claude' | 'dsh' }
    const slots: Slot[] = []
    const tasks: Array<() => Promise<ProbeModelSourceResult>> = []

    for (let i = 0; i < parsed.data.sources.length; i += 1) {
        const source = parsed.data.sources[i]
        const claudeKey = keyFor(held, 'claude', 'anthropic-messages', source.baseUrl)?.value
        const dshKey = keyFor(held, 'dsh', source.protocol ?? DSH_DEFAULT_PROTOCOL, source.baseUrl)?.value
        slots.push({ sourceIndex: i, agent: 'claude' })
        tasks.push(() => probeSingleKey(source.baseUrl, claudeKey, source.probeModel, fetchImpl, timeoutMs))

        slots.push({ sourceIndex: i, agent: 'dsh' })
        tasks.push(() => probeSingleKey(source.baseUrl, dshKey, source.probeModel, fetchImpl, timeoutMs, source.protocol))
    }

    const flatResults = await runWithConcurrency(tasks, concurrency)
    const results: ProbeModelSourcesResponse['results'] = parsed.data.sources.map((source) => ({
        id: source.id,
        claude: { state: 'skipped', reasonCode: 'no-key' },
        dsh: { state: 'skipped', reasonCode: 'no-key' },
    }))
    for (let i = 0; i < slots.length; i += 1) {
        const slot = slots[i]
        results[slot.sourceIndex][slot.agent] = flatResults[i]
    }
    return { results }
}
