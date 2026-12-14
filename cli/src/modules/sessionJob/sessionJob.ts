/**
 * Register / update / clear session-attached jobs (tiann/hapi#1404).
 * Same hub JWT flow as ping-peer — works while the agent session is idle.
 */

import axios, { type AxiosInstance } from 'axios'
import type { AttachedJob, AttachedJobPatch, AttachedJobUpsert } from '@berry/protocol'
import { getAuthToken } from '@/api/auth'
import { getActiveHubBaseUrl } from '@/api/hubEntryManager'
import { buildHubRequestHeaders } from '@/api/hubExtraHeaders'

export type SessionJobErrorCode =
    | 'bad_args'
    | 'auth_failed'
    | 'not_found'
    | 'ambiguous'
    | 'run_mismatch'
    /** The meter is still reporting: the hub refuses to erase live work (`409 attached_job_running`). */
    | 'attached_job_live'
    | 'request_failed'

export class SessionJobError extends Error {
    readonly code: SessionJobErrorCode
    /** Present when the failure came from an HTTP response (for outage classification). */
    readonly httpStatus?: number

    constructor(code: SessionJobErrorCode, message: string, httpStatus?: number) {
        super(message)
        this.name = 'SessionJobError'
        this.code = code
        if (httpStatus !== undefined) this.httpStatus = httpStatus
    }
}

/** When a session job may be attached. Shared by the MCP tool description and `berry-bot job --help`. */
export const SESSION_JOB_GATE =
    'Default is NOT to attach a job. Only for a process that must keep running after this agent goes idle'
    + ' and that the operator would reopen the chat to ask about (hours-long batch, nohup script, daemon you own).'
    + ' Never for anything that finishes within this turn: tests, builds, installs, typechecks, git, short scripts.'
    + ' If unsure, do not attach. Do not pass --wake-on-terminal unless the operator asked to be woken.'

/** Exact Shell recipe agents should run instead of MCP set or update-before-create. */
export const SESSION_JOB_RUN_RECIPE =
    'berry-bot job run <session-id> <job-key> --label "<label>" --progress unknown|fraction|until … -- <cmd>…'
    + ' (required --progress: unknown=stripes; fraction=remaining+total|done+total;'
    + ' until=--until <iso> with auto remaining on heartbeats).'
    + ' Fraction without a continuous updater freezes — keep updating done/remaining.'
    + ' (use "$BERRY_SESSION_ID" only when it matches the operator /sessions/<id> chat row;'
    + ' remote Cursor: pass the URL uuid explicitly)'

/**
 * What a live refusal means for the operator (`berry-bot job clear`, exit 7): the
 * hub guards live meters because their owner cannot tell its row is gone — it
 * keeps PATCHing a 404, and the terminal state / `wakeOnTerminal` are swallowed
 * with the record. Erasing one anyway is the CLI's explicit `--force`, and even
 * then the process keeps running, unwatched.
 */
export function formatSessionJobLiveHint(jobKey: string): string {
    return [
        `job '${jobKey}' is still reporting — the hub refuses to drop a live meter`,
        '(its supervisor would keep PATCHing a 404, and its terminal state / wake would be lost).',
        'Stop the job first, or re-run with --force to erase the record anyway',
        '(the process keeps running, unwatched).'
    ].join(' ')
}

/**
 * What a live refusal on a *write* means for the operator (`berry-bot job update`,
 * `berry-bot job set`, exit 7): the hub keeps the row of work in progress from being
 * ended by a caller that does not own the run. A terminal status here is not a
 * harmless label — it fires the job's `--wake-on-terminal` (the hub resumes the
 * session and posts a prompt into the running work) and is then contradicted by
 * the supervisor's next heartbeat.
 */
export function formatSessionJobLiveWriteHint(jobKey: string, action: 'update' | 'set'): string {
    return [
        `job '${jobKey}' is still reporting — the hub refuses to change a live meter`,
        '(its supervisor is writing the same row: a status written here would fire the job wake'
        + ' into running work, and the next heartbeat would write over it).',
        `Stop the job first, or re-run \`berry-bot job ${action}\` with --force to write it anyway.`
    ].join(' ')
}

export function formatSessionJobNotFoundHint(action: 'update' | 'clear'): string {
    return [
        `job not found on this session (${action} requires an existing meter).`,
        'Create one with Shell (MCP action=set is refused):',
        SESSION_JOB_RUN_RECIPE,
        'Wrap the real long-running command — not a sleep stub while work runs elsewhere.',
    ].join(' ')
}

/** True when hub/CLI reports a missing session job (incl. duplicate-class instanceof misses). */
export function isSessionJobNotFoundError(error: unknown): boolean {
    if (error instanceof SessionJobError && error.code === 'not_found') {
        return true
    }
    if (typeof error === 'object' && error !== null) {
        const candidate = error as { name?: string; code?: string }
        if (candidate.code === 'not_found' && candidate.name === 'SessionJobError') {
            return true
        }
    }
    // MCP server bundles can load two SessionJobError identities; message still matches.
    if (error instanceof Error && /\bjob not found\b/i.test(error.message)) {
        return true
    }
    return false
}

/** Shown after update when progress reads done but status is still running. */
export const SESSION_JOB_REMAINING_ZERO_HINT =
    'remaining is 0 but status is still running — pass --status completed when work is finished, or berry-bot job clear to drop the meter.'

const AUTH_RECOVERY_HINT =
    'On a remote runner, set BERRY_API_URL to the runner hub, and set CLI_API_TOKEN ' +
    'or run `berry-bot auth login`. Prefer `berry-bot job` over raw JWT+curl.'

function resolveApiUrl(apiUrl?: string): string {
    const raw = getActiveHubBaseUrl(apiUrl)
    if (!raw) {
        throw new SessionJobError('bad_args', `Berry Bot API URL is empty. ${AUTH_RECOVERY_HINT}`)
    }
    return raw
}

function resolveAccessToken(accessToken?: string): string {
    let token = ''
    try {
        token = (accessToken ?? getAuthToken()).trim()
    } catch {
        token = (accessToken ?? '').trim()
    }
    if (!token) {
        throw new SessionJobError(
            'bad_args',
            `CLI_API_TOKEN is required (run \`berry-bot auth login\`). ${AUTH_RECOVERY_HINT}`
        )
    }
    return token
}

async function exchangeJwt(
    apiUrl: string,
    accessToken: string,
    http: AxiosInstance
): Promise<string> {
    try {
        const response = await http.post(
            `${apiUrl}/api/auth`,
            { accessToken },
            {
                headers: buildHubRequestHeaders({ 'Content-Type': 'application/json' }),
                timeout: 10_000,
                validateStatus: () => true
            }
        )
        const token = typeof response.data?.token === 'string' ? response.data.token : ''
        if (response.status < 200 || response.status >= 300 || !token) {
            const detail = typeof response.data?.error === 'string'
                ? response.data.error
                : `HTTP ${response.status}`
            throw new SessionJobError(
                'auth_failed',
                `failed to exchange access token for JWT (${detail}). Hub URL: ${apiUrl}. ${AUTH_RECOVERY_HINT}`
            )
        }
        return token
    } catch (error) {
        if (error instanceof SessionJobError) throw error
        throw new SessionJobError(
            'auth_failed',
            `failed to exchange access token for JWT (${error instanceof Error ? error.message : String(error)}). Hub URL: ${apiUrl}. ${AUTH_RECOVERY_HINT}`
        )
    }
}

function authHeaders(jwt: string): Record<string, string> {
    return buildHubRequestHeaders({
        Authorization: `Bearer ${jwt}`,
        'Content-Type': 'application/json'
    })
}

type SessionListItem = { id: string }

export function resolveSessionByPrefix(sessions: SessionListItem[], prefix: string): SessionListItem {
    const trimmed = prefix.trim()
    if (!trimmed) {
        throw new SessionJobError('bad_args', 'session id prefix is required')
    }
    const exact = sessions.filter((session) => session.id === trimmed)
    if (exact.length === 1) return exact[0]!
    const matches = sessions.filter((session) => session.id.startsWith(trimmed))
    if (matches.length === 0) {
        throw new SessionJobError('not_found', `no session matching prefix '${trimmed}'`)
    }
    if (matches.length > 1) {
        const sample = matches.slice(0, 5).map((session) => session.id.slice(0, 8)).join(', ')
        throw new SessionJobError(
            'ambiguous',
            `prefix '${trimmed}' matches ${matches.length} sessions (${sample}${matches.length > 5 ? ', ...' : ''}); use a longer prefix`
        )
    }
    return matches[0]!
}

const FULL_SESSION_UUID =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Resolve a session id for job CLI calls. Prefer list match; if the prefix is
 * a full UUID missing from the list (deleted merge source), pass it through so
 * hub job routes can follow jobsAcceptedFromSessionIds.
 */
export function resolveSessionIdForJobCli(
    sessions: SessionListItem[],
    sessionIdPrefix: string
): string {
    try {
        return resolveSessionByPrefix(sessions, sessionIdPrefix).id
    } catch (error) {
        if (
            error instanceof SessionJobError
            && error.code === 'not_found'
            && FULL_SESSION_UUID.test(sessionIdPrefix.trim())
        ) {
            return sessionIdPrefix.trim()
        }
        throw error
    }
}

/**
 * An instant the hub named in its answer, or `null` for a hub that named none.
 * A clock is a positive finite epoch; anything else is silence, and a caller
 * falls back for itself (`jobListNowMs`).
 */
function hubInstant(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

/**
 * The session list answers `{sessions, serverTime}` — the id we came for *and*
 * the hub's own clock at the same moment (`GET /api/sessions` has carried
 * `serverTime` since long before the job routes). Both are kept: the id resolves
 * the command, the clock is the only hub clock a `PUT`/`PATCH`/`DELETE` answer
 * ever has (they carry none), so it is what `job set`/`update` measure a
 * heartbeat age against instead of the laptop (2026-12-11 audit, C).
 */
async function resolveSessionId(
    apiUrl: string,
    jwt: string,
    http: AxiosInstance,
    sessionIdPrefix: string
): Promise<{ sessionId: string; serverTime: number | null }> {
    const response = await http.get(`${apiUrl}/api/sessions`, {
        headers: authHeaders(jwt),
        params: { limit: 500, order: 'updatedAt' },
        timeout: 15_000,
        validateStatus: () => true
    })
    if (response.status < 200 || response.status >= 300) {
        throw new SessionJobError('request_failed', `list sessions failed: HTTP ${response.status}`)
    }
    const sessions = Array.isArray(response.data?.sessions)
        ? (response.data.sessions as SessionListItem[])
        : []
    return {
        sessionId: resolveSessionIdForJobCli(sessions, sessionIdPrefix),
        serverTime: hubInstant(response.data?.serverTime)
    }
}

/**
 * Mutable client handle for supervised runs.
 * Cache `sessionId` for the life of the process (list is expensive); refresh
 * `jwt` proactively before hub's 4h expiry and on 401.
 */
export type SessionJobResolvedClient = {
    apiUrl: string
    jwt: string
    sessionId: string
    jwtIssuedAtMs: number
    /**
     * The hub's own clock when it listed the sessions this handle resolved
     * through (`GET /api/sessions`'s `serverTime`), or `null` on a hub that
     * named none.
     *
     * It is carried here because the write routes answer no clock at all: a
     * `PUT`/`PATCH`/`DELETE` reply is the row, or `{ok: true}`. Everything this
     * process prints about the age of a row — `job set`, `job update`, and
     * `job list` on a hub whose `/jobs` names no clock — is measured against
     * this reading, never against the machine's own clock, which can be minutes
     * off and turn "just written" into "20m ago" (2026-12-11 audit, C).
     */
    serverTime: number | null
}

export type SessionJobClientOptions = {
    sessionIdPrefix: string
    apiUrl?: string
    accessToken?: string
    http?: AxiosInstance
    /**
     * When set (e.g. after {@link resolveSessionJobClient}), skip session-list
     * resolve. JWT is still refreshed in-place for days-long `job run`.
     */
    resolved?: SessionJobResolvedClient
}

/** Hub JWT expires at 4h — refresh a bit early so heartbeats never 401. */
export const SESSION_JOB_JWT_REFRESH_AFTER_MS = 3 * 60 * 60 * 1000

/** Resolve session id once; JWT may be refreshed later via the same object. */
export async function resolveSessionJobClient(
    options: SessionJobClientOptions
): Promise<SessionJobResolvedClient> {
    if (options.resolved) {
        return options.resolved
    }
    const http = options.http ?? axios
    const apiUrl = resolveApiUrl(options.apiUrl)
    const accessToken = resolveAccessToken(options.accessToken)
    const jwt = await exchangeJwt(apiUrl, accessToken, http)
    const { sessionId, serverTime } = await resolveSessionId(apiUrl, jwt, http, options.sessionIdPrefix)
    return { apiUrl, jwt, sessionId, jwtIssuedAtMs: Date.now(), serverTime }
}

async function refreshSessionJobJwt(
    resolved: SessionJobResolvedClient,
    options: SessionJobClientOptions
): Promise<void> {
    const http = options.http ?? axios
    const accessToken = resolveAccessToken(options.accessToken)
    resolved.jwt = await exchangeJwt(resolved.apiUrl, accessToken, http)
    resolved.jwtIssuedAtMs = Date.now()
}

async function ensureFreshJwt(
    resolved: SessionJobResolvedClient,
    options: SessionJobClientOptions,
    force = false
): Promise<void> {
    const age = Date.now() - resolved.jwtIssuedAtMs
    if (force || age >= SESSION_JOB_JWT_REFRESH_AFTER_MS) {
        await refreshSessionJobJwt(resolved, options)
    }
}

type AuthedResponse = { status: number; data?: unknown }

function httpStatusError(
    action: string,
    response: AuthedResponse,
    errorDetail?: string
): SessionJobError {
    const detail = typeof errorDetail === 'string' && errorDetail.length > 0
        ? errorDetail
        : `HTTP ${response.status}`
    if (response.status === 401) {
        return new SessionJobError('auth_failed', `${action} failed: ${detail}`, response.status)
    }
    return new SessionJobError('request_failed', `${action} failed: ${detail}`, response.status)
}

/**
 * Run an authed request; on 401 re-exchange JWT (keep cached sessionId) and retry once.
 *
 * `handle` also gets the hub's clock the call resolved through (see
 * [SessionJobResolvedClient.serverTime]) — the only clock the write routes'
 * answers come with, and the one every printed age is measured against.
 */
async function withAuthedRequest<T>(
    options: SessionJobClientOptions,
    request: (ctx: { apiUrl: string; jwt: string; sessionId: string; http: AxiosInstance }) => Promise<AuthedResponse>,
    handle: (response: AuthedResponse, sessionId: string, hubServerTime: number | null) => T
): Promise<T> {
    const http = options.http ?? axios
    const resolved = await resolveSessionJobClient(options)
    await ensureFreshJwt(resolved, options)

    const run = async () => request({
        apiUrl: resolved.apiUrl,
        jwt: resolved.jwt,
        sessionId: resolved.sessionId,
        http
    })

    let response = await run()
    if (response.status === 401) {
        await ensureFreshJwt(resolved, options, true)
        response = await run()
    }
    return handle(response, resolved.sessionId, resolved.serverTime)
}

export type SessionJobList = {
    sessionId: string
    jobs: AttachedJob[]
    primary: AttachedJob | null
    /**
     * The hub's own clock when it answered, or null when no hub clock is known
     * at all. `GET /sessions/:id/jobs` names one (`serverTime`) and that answer
     * is preferred; a hub of an earlier build names none there but still names
     * one on the session list this call resolved through, so the resolve clock
     * answers instead. Only when both are silent does the caller fall back to
     * the machine's clock — a few minutes of drift turned a dead row's heartbeat
     * into "0s ago" and a live one into "25m ago" (2026-12-11 audit, C).
     */
    serverTime: number | null
}

export async function listSessionJobs(
    options: SessionJobClientOptions
): Promise<SessionJobList> {
    return withAuthedRequest(
        options,
        ({ apiUrl, jwt, sessionId, http }) => http.get(`${apiUrl}/api/sessions/${sessionId}/jobs`, {
            headers: authHeaders(jwt),
            timeout: 15_000,
            validateStatus: () => true
        }),
        (response, sessionId, hubServerTime) => {
            if (response.status < 200 || response.status >= 300) {
                throw httpStatusError('list jobs', response)
            }
            const data = response.data as {
                jobs?: AttachedJob[]
                primary?: AttachedJob | null
                serverTime?: unknown
            } | undefined
            return {
                sessionId,
                jobs: Array.isArray(data?.jobs) ? data.jobs : [],
                primary: data?.primary ?? null,
                // The freshest hub clock available: this answer's own, else the
                // session list this call resolved through, else nothing.
                serverTime: hubInstant(data?.serverTime) ?? hubServerTime
            }
        }
    )
}

/**
 * What a write answer carries: the row the hub now holds, and the hub's clock
 * this call resolved through (see [SessionJobResolvedClient.serverTime]) —
 * the write routes themselves answer no clock at all.
 */
export type SessionJobWriteResult = {
    sessionId: string
    job: AttachedJob
    serverTime: number | null
}

/** What an erase answer carries: the session, and the hub's clock this call resolved through. */
export type SessionJobClearResult = {
    sessionId: string
    serverTime: number | null
}

/**
 * `PUT /sessions/:id/jobs/:key` — create a meter, or write over one.
 *
 * The upsert is guarded by the same liveness rule as the `PATCH` (`hub/src/store/sessionJobs.ts`):
 * a *terminal* status written over a row that is still reporting is refused with
 * `409 attached_job_running` unless the caller names the run generation (a
 * supervisor's own `runId`) or confirms the act ([confirmLive] →
 * `?confirm=live`, i.e. `berry-bot job set --force`). Creating a row, keeping it
 * `running`, and a new generation taking the key over are all unaffected.
 */
export async function setSessionJob(
    options: SessionJobClientOptions & { jobKey: string; body: AttachedJobUpsert; confirmLive?: boolean }
): Promise<SessionJobWriteResult> {
    return withAuthedRequest(
        options,
        ({ apiUrl, jwt, sessionId, http }) => http.put(
            `${apiUrl}/api/sessions/${sessionId}/jobs/${encodeURIComponent(options.jobKey)}${liveConfirmation(options.confirmLive)}`,
            options.body,
            {
                headers: authHeaders(jwt),
                timeout: 15_000,
                validateStatus: () => true
            }
        ),
        (response, sessionId, hubServerTime) => {
            if (response.status === 404) {
                throw new SessionJobError('not_found', 'session or job not found')
            }
            if (isLiveAttachedJobRefusal(response.status, response.data)) {
                throw liveWriteRefusal(options.jobKey, response)
            }
            const data = response.data as { job?: AttachedJob; error?: string } | undefined
            if (response.status < 200 || response.status >= 300 || !data?.job) {
                throw httpStatusError('set job', response, data?.error)
            }
            return { sessionId, job: data.job, serverTime: hubServerTime }
        }
    )
}

/**
 * `PATCH /sessions/:id/jobs/:key` — heartbeat, progress, terminal status.
 *
 * A live meter (a heartbeat inside 15m) answers `409 attached_job_running` to a
 * *status* write, because its supervisor is still writing the same row; the
 * supervisor itself passes by naming its generation (`expectedRunId`), and the
 * operator passes with `--force` ([confirmLive] → `?confirm=live`). Anything
 * else about 409 is the generation fence (`run_mismatch`) — the two must not be
 * reported as one thing, or a script takes the wrong branch.
 */
export async function updateSessionJob(
    options: SessionJobClientOptions & { jobKey: string; body: AttachedJobPatch; confirmLive?: boolean }
): Promise<SessionJobWriteResult> {
    return withAuthedRequest(
        options,
        ({ apiUrl, jwt, sessionId, http }) => http.patch(
            `${apiUrl}/api/sessions/${sessionId}/jobs/${encodeURIComponent(options.jobKey)}${liveConfirmation(options.confirmLive)}`,
            options.body,
            {
                headers: authHeaders(jwt),
                timeout: 15_000,
                validateStatus: () => true
            }
        ),
        (response, sessionId, hubServerTime) => {
            if (response.status === 404) {
                throw new SessionJobError('not_found', 'job not found')
            }
            if (isLiveAttachedJobRefusal(response.status, response.data)) {
                throw liveWriteRefusal(options.jobKey, response)
            }
            if (response.status === 409) {
                const data = response.data as { error?: string } | undefined
                throw new SessionJobError(
                    'run_mismatch',
                    data?.error
                        ?? 'job run mismatch (expectedRunId); another run reused this key'
                )
            }
            const data = response.data as { job?: AttachedJob; error?: string } | undefined
            if (response.status < 200 || response.status >= 300 || !data?.job) {
                throw httpStatusError('update job', response, data?.error)
            }
            return { sessionId, job: data.job, serverTime: hubServerTime }
        }
    )
}

/**
 * The hub's codes for "this meter is live work" on the job routes: the
 * endpoint that refuses it (`attached_job_running`, `hub/src/web/routes/sessions.ts`)
 * and the same refusal under the name the live-guard write-up uses
 * (`attached_job_live`). Whichever arrives, the CLI must not call it a
 * generation mismatch: one is a record left behind, the other is a job that is
 * still running.
 */
const LIVE_ATTACHED_JOB_CODES = new Set(['attached_job_running', 'attached_job_live'])

/** The hub sentence a live refusal carries, for hubs that omit `code`. */
const LIVE_ATTACHED_JOB_PHRASE = /still running|still reporting|attached job is live|confirm with confirm=live/i

function isLiveAttachedJobRefusal(status: number, data: unknown): boolean {
    if (status !== 409) return false
    const body = (data ?? {}) as { code?: string; error?: string }
    if (typeof body.code === 'string' && LIVE_ATTACHED_JOB_CODES.has(body.code)) return true
    return typeof body.error === 'string' && LIVE_ATTACHED_JOB_PHRASE.test(body.error)
}

/** `?confirm=live`, and only when the operator said so (`--force`). */
function liveConfirmation(confirmLive: boolean | undefined): string {
    return confirmLive === true ? '?confirm=live' : ''
}

/** The hub's 409 for a live meter on a write, carried as its own error code (exit 7). */
function liveWriteRefusal(jobKey: string, response: AuthedResponse): SessionJobError {
    const detail = (response.data as { error?: string } | undefined)?.error
    return new SessionJobError(
        'attached_job_live',
        detail ?? `job ${jobKey} is still running; the hub refuses to change a live meter`,
        response.status
    )
}

/**
 * `DELETE /sessions/:id/jobs/:key` — drop a job's meter.
 *
 * The endpoint has a liveness guard: a row whose supervisor still reports is
 * refused with `409` (`attached_job_running`), because the owner cannot tell
 * its record is gone (it keeps PATCHing a 404) and its terminal state and
 * `wakeOnTerminal` would be swallowed. That 409 is a *refusal*, not a
 * mismatch: it is reported as [SessionJobError] `attached_job_live` (exit 7)
 * with the hub's own sentence, and erasing it anyway takes the explicit
 * [force] — the only time the client adds the confirmation the hub asks for
 * (`confirm=live`). `expectedRunId` stays the separate fence against a key
 * reused by a newer run (`run_mismatch`).
 */
export async function clearSessionJob(
    options: SessionJobClientOptions & { jobKey: string; expectedRunId?: string; force?: boolean }
): Promise<SessionJobClearResult> {
    return withAuthedRequest(
        options,
        ({ apiUrl, jwt, sessionId, http }) => {
            const params = new URLSearchParams()
            if (options.expectedRunId) params.set('expectedRunId', options.expectedRunId)
            // Only an explicit `--force` names the live record: never on the
            // ordinary path, or the guard would be pointless.
            if (options.force) params.set('confirm', 'live')
            const qs = params.toString()
            return http.delete(
                `${apiUrl}/api/sessions/${sessionId}/jobs/${encodeURIComponent(options.jobKey)}${qs ? `?${qs}` : ''}`,
                {
                    headers: authHeaders(jwt),
                    timeout: 15_000,
                    validateStatus: () => true
                }
            )
        },
        (response, sessionId, hubServerTime) => {
            if (response.status === 404) {
                throw new SessionJobError('not_found', 'job not found')
            }
            if (isLiveAttachedJobRefusal(response.status, response.data)) {
                const detail = (response.data as { error?: string } | undefined)?.error
                throw new SessionJobError(
                    'attached_job_live',
                    detail ?? `job ${options.jobKey} is still running on ${sessionId}`,
                    response.status
                )
            }
            if (response.status === 409) {
                const detail = (response.data as { error?: string } | undefined)?.error
                throw new SessionJobError(
                    'run_mismatch',
                    detail
                        ?? 'job run mismatch (expectedRunId); another run reused this key',
                    response.status
                )
            }
            if (response.status < 200 || response.status >= 300) {
                throw httpStatusError('clear job', response)
            }
            return { sessionId, serverTime: hubServerTime }
        }
    )
}

export function exitCodeForSessionJobError(error: SessionJobError): number {
    switch (error.code) {
        case 'bad_args':
            return 2
        case 'auth_failed':
            return 3
        case 'not_found':
            return 4
        case 'ambiguous':
            return 5
        case 'run_mismatch':
            return 6
        case 'attached_job_live':
            return 7
        default:
            return 1
    }
}
