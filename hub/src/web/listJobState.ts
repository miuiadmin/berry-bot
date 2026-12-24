import { attachedJobStateProjection } from '@berry/protocol'
import type { AttachedJob, AttachedJobPrimaryState } from '@berry/protocol'
import type { Context } from 'hono'
import type { WebAppEnv } from './middleware/auth'

/**
 * The opt-in that puts the hub's job verdict on a *list* row.
 *
 * Until v29.256 the verdict (`attachedJobPrimaryState`: `live` / `stale` /
 * `none`) only reached `GET /sessions/:id/jobs`, so every list surface — iOS,
 * Android, web — re-derived "is this session busy?" from the raw projection,
 * each with its own staleness window and its own clock (2026-12-11 audit, A).
 *
 * The list cannot simply grow the field: `attachedJob` is parsed strictly, and
 * an unknown key inside it (or at the top level of a `session-updated` patch)
 * makes a shipped client return `null` for the whole object and *stop updating
 * that row's meter* — silently. So the verdict is a second pair of keys beside
 * `attachedJob`, behind a
 * query switch, and a request without the switch gets byte-for-byte what it got
 * before.
 *
 * Delete the switch once every client in the field sends it; the contract doc
 * (`docs/api/client-contract/rest.md`) says when and how.
 *
 * **Two surfaces, not three.** `GET /api/sessions` and `GET /api/bootstrap` (the
 * cold-start seed of the same rows — web's `App.tsx` reads it) take the switch.
 * `GET`/`POST /api/sessions/content-search` took it too until 2026-12-12 and no
 * client ever sent it: web's content-search calls carry `query`/`limit`/
 * `sessionIds` only, iOS has no content search, Android asks
 * `GET /sessions/:id/jobs` for the word. An opt-in with no reader is a contract
 * surface nobody exercises — its `serverTime` was not read even by the client
 * that could have — so that branch was deleted rather than kept warm, and a
 * search-result row is answered by `attachedJobPrimaryState` like any row
 * without a verdict.
 */
export const JOB_STATES_QUERY_PARAM = 'jobStates'

/** Whether this request asked for the verdict. */
export function wantsJobStates(c: Context<WebAppEnv>): boolean {
    return c.req.query(JOB_STATES_QUERY_PARAM) === 'true'
}

export type JobStateFields = {
    attachedJobState: AttachedJobPrimaryState
    /**
     * Hub-clock ms after which a `live` verdict is no longer true
     * (`attachedJobLiveUntil`), `null` for `stale`/`none`. A cached row ages the
     * answer by comparing this to `serverTime`-corrected now — it never needs
     * the window, a heartbeat instant, or its own clock.
     */
    attachedJobLiveUntil: number | null
}

/**
 * The two keys `?jobStates=true` adds to a row, or `{}` for everyone else — an
 * empty spread leaves the row's bytes untouched.
 *
 * Beside `attachedJob`, never inside it (the strict-parse rule above).
 *
 * Cheap by construction: the verdict is computed from the row's own
 * `attachedJob`, which the route already read in one batched query. Nothing
 * here touches the store, so the list keeps its per-request cost gate — one
 * job query for all sessions, never one per session.
 */
export function jobStateFields(job: AttachedJob | null, now: number): JobStateFields {
    const projection = attachedJobStateProjection(job, now)
    return { attachedJobState: projection.state, attachedJobLiveUntil: projection.liveUntil }
}

/**
 * The response header that carries the hub clock of *this* answer, on every
 * answer (`200` and `304` alike).
 *
 * `serverTime` in the body is deliberately **outside** the ETag source: it
 * changes on every request, so a validator that included it could never match
 * and the list would pay a full body on every poll. But the verdicts in the
 * body are measured on that clock, so a caller that gets a `304` still needs a
 * fresh clock sample — otherwise its only sample is the one from the last
 * `200`, and a `live` verdict whose deadline has since passed keeps reading
 * `live` for as long as the hub keeps answering `304`. The body is empty on a
 * `304`; this header is where the clock comes from. Exposed over CORS
 * (`hub/src/web/server.ts`, `exposeHeaders`).
 */
export const HUB_CLOCK_HEADER = 'X-Berry-Server-Time'

/**
 * `HUB_CLOCK_HEADER` for the instant `now` (hub epoch ms).
 *
 * Every surface whose answer is **conditional** names the instant it was
 * measured on, because the `304` that follows cannot carry `serverTime`: the
 * list reads (`GET /sessions`, `GET /bootstrap`, `GET|POST /sessions/
 * content-search`). One `now` per answer: the header and the body field are the
 * same number, never two reads that a millisecond can put on two sides of
 * `ATTACHED_JOB_STALE_MS` (2026-12-12 audit, C).
 *
 * `GET /sessions/:id/jobs` is deliberately **not** on that list (2026-12-12
 * audit, B): it answers no validator, so it has no `304` to support, and the
 * header it used to send had no reader — the body always carries `serverTime`.
 * A header without a `304` behind it is a second spelling of one instant that
 * only a later change can make wrong, so the route sends `Cache-Control:
 * no-store` and its clock in the body alone.
 */
export function hubClockHeaders(now: number): Record<string, string> {
    return { [HUB_CLOCK_HEADER]: String(now) }
}

/**
 * The row keys a conditional request is allowed to ignore — the complete list,
 * and the reason this is a function instead of a destructure at each route.
 *
 * Both move without moving a single byte a reader renders:
 *
 * - `attachedJobUpdatedAt` is the monotonic watermark SSE patches are ordered
 *   by. It is bumped by every job write — heartbeats included — while the
 *   bytes the row *shows* are `attachedJob` and the verdict beside it.
 * - `activeAt` is transport keep-alive, not activity: it is the runner's
 *   poll timestamp, documented as such in the REST contract.
 *
 * Every other key stays in the source, and three of them are the point:
 *
 * - `attachedJobState` / `attachedJobLiveUntil` are the `?jobStates=true`
 *   verdict. The state flips `live→stale` **with no other byte of the row
 *   moving** (the hub clock simply passes the deadline), so a source without
 *   it would answer `304` to a client that must be told the verdict changed.
 * - The deadline only ever moves with a heartbeat, and a heartbeat that
 *   extends it must reach the client: it is the *only* thing that tells the
 *   client the job is still alive past the deadline it holds. `attachedJob`
 *   (and with it `heartbeatAt` / `latestRunningHeartbeatAt`) is therefore in
 *   the source too — a source that ignored the projection and kept only the
 *   derived deadline would be one refactor away from 304-ing a moved deadline.
 *
 * Removing a key from this ignore-list is safe; adding one is a decision about
 * what a caller is allowed not to see, and it needs the same argument the two
 * above have.
 */
export function listRowEtagSource(row: Record<string, unknown>): Record<string, unknown> {
    if (!('attachedJobUpdatedAt' in row) && !('activeAt' in row)) {
        return row
    }
    const {
        attachedJobUpdatedAt: _volatileWatermark,
        activeAt: _transportKeepAlive,
        ...stable
    } = row
    return stable
}

/**
 * The ETag source of a response that carries session list rows — the one
 * definition, used by all three surfaces that seed them (`GET /sessions`,
 * `GET /bootstrap`, both `content-search` shapes). They must not drift: a
 * `304` is a promise about the row bytes, and two promises with different
 * meanings on the same hub is a client bug waiting for a poll.
 *
 * It is the payload minus the clock it was measured on (`serverTime`, see
 * `HUB_CLOCK_HEADER`), with every row passed through `listRowEtagSource`.
 * Rows may arrive as `sessions: [...]` or as `results: [{session, match}]`.
 */
export function sessionListEtagSource(payload: Record<string, unknown>): Record<string, unknown> {
    const { serverTime: _clock, sessions, results, ...rest } = payload
    const source: Record<string, unknown> = { ...rest }
    if (Array.isArray(sessions)) {
        source.sessions = sessions.map((row) => listRowEtagSource(row as Record<string, unknown>))
    }
    if (Array.isArray(results)) {
        source.results = results.map((entry) => {
            const record = entry as Record<string, unknown>
            const session = record.session
            if (session === null || typeof session !== 'object' || Array.isArray(session)) {
                return record
            }
            return { ...record, session: listRowEtagSource(session as Record<string, unknown>) }
        })
    }
    return source
}
