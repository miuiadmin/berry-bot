/**
 * Maintenance: what is done to the hub's sessions as a whole rather than to
 * one of them ("restart all sessions", 2026-12-10).
 *
 * Owner-only, like the model catalog: a restart ends the processes of a
 * machine's sessions, which is a decision about the hub itself and not about
 * one namespace's work. `restartSessionNow` (the route of a single session)
 * stays where the session is, so nothing here is a second way into it.
 *
 * A restart of many is a run: planned first (which sessions, and why the rest
 * are left alone), then carried out in the hub's own process. `dryRun` answers
 * the plan and starts nothing — the page shows what a button would do before
 * anyone presses it.
 */
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import type { SyncEngine } from '../../sync/syncEngine'
import { SessionRestartRefused } from '../../sync/syncEngine'
import { DEFAULT_RESTART_MAX } from '../../sync/restartPlan'
import type { WebAppEnv } from '../middleware/auth'
import { requireSyncEngine } from './guards'
import {
    DbPruneRunRequestSchema,
    HubUpgradeRequestSchema,
    type HubUpgradeStatus
} from '@berry/protocol/apiTypes'
import type { HubUpgradeService } from '../../hubUpgrade/service'
import type { OnlineMessagePruner, OnlineMessagePrunerOptions } from '../../store/onlineMessagePruner'

const OWNER_ONLY_ERROR = 'Restarting every session is only available to the hub owner'

/** A body past this is not a list of sessions to restart: it is a request to hold the hub's event loop. */
const MAX_RESTART_REQUEST_BYTES = 64 * 1024

/**
 * The body of a restart of many: strict, so a misspelt key is a 400 rather than
 * a quiet default — and bounded, because the parse and the schema both run on the
 * hub's one thread while every session's stream waits behind them (2026-12-11
 * audit: an unbounded array was accepted up to nginx's 100 MB).
 */
const SessionRestartRunRequestSchema = z.object({
    machineIds: z.array(z.string().trim().min(1)).max(64).optional(),
    sessionIds: z.array(z.string().trim().min(1)).max(DEFAULT_RESTART_MAX).optional(),
    includeBusy: z.boolean().optional(),
    dryRun: z.boolean().optional()
}).strict()

/** The hub's engine for an owner of the default namespace; a 403 / 503 response otherwise. */
function maintenance(c: Context<WebAppEnv>, getSyncEngine: () => SyncEngine | null): SyncEngine | Response {
    if (c.get('namespace') !== 'default') {
        return c.json({ error: OWNER_ONLY_ERROR, code: 'namespace_forbidden' }, 403)
    }
    return requireSyncEngine(c, getSyncEngine)
}

export function createMaintenanceRoutes(
    getSyncEngine: () => SyncEngine | null,
    hubUpgrade?: HubUpgradeService,
    onlineMessagePruner?: OnlineMessagePruner | null
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    /**
     * What a restart of the namespace's sessions would do, and — unless this is
     * a `dryRun` — the run that does it. One run at a time: a second is refused
     * with the run already going (409), because what it would end is the
     * process the first one is in the middle of opening again.
     */
    app.post('/sessions/restart-all', async (c) => {
        const engine = maintenance(c, getSyncEngine)
        if (engine instanceof Response) return engine
        c.header('Cache-Control', 'no-store')

        // Read the announced size before the body is: a list of sessions is a few kilobytes, and this is a synchronous
        // parse on the hub's own thread.
        const announced = Number(c.req.header('content-length') ?? '0')
        if (Number.isFinite(announced) && announced > MAX_RESTART_REQUEST_BYTES) {
            return c.json({ error: 'The list of machines or sessions is too long', code: 'body_too_large' }, 413)
        }
        const raw = await c.req.text().catch(() => '')
        if (raw.length > MAX_RESTART_REQUEST_BYTES) {
            return c.json({ error: 'The list of machines or sessions is too long', code: 'body_too_large' }, 413)
        }
        // No body at all is a restart of everything the plan would queue: only a body that says something wrong is a 400.
        const parsed = SessionRestartRunRequestSchema.safeParse(raw.trim() === '' ? {} : (() => { try { return JSON.parse(raw) as unknown } catch { return null } })())
        if (!parsed.success) {
            return c.json({
                error: 'Invalid restart options',
                issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }))
            }, 400)
        }

        const namespace = c.get('namespace')
        try {
            const started = await engine.startSessionRestartRun(namespace, {
                ...(parsed.data.machineIds === undefined ? {} : { machineIds: parsed.data.machineIds }),
                ...(parsed.data.sessionIds === undefined ? {} : { sessionIds: parsed.data.sessionIds }),
                ...(parsed.data.includeBusy === undefined ? {} : { includeBusy: parsed.data.includeBusy }),
                dryRun: parsed.data.dryRun === true
            })
            const counts = started.plan.counts
            if (parsed.data.dryRun === true) {
                return c.json({ plan: started.plan, counts }, 200)
            }
            return c.json({ runId: started.runId, status: started.status, plan: started.plan, counts }, 202)
        } catch (error) {
            if (error instanceof SessionRestartRefused) {
                if (error.code === 'run_in_progress') {
                    const running = engine.currentSessionRestartRun(namespace)
                    return c.json({
                        error: error.message,
                        code: error.code,
                        ...(running === null ? {} : { runId: running.runId })
                    }, 409)
                }
                if (error.code === 'restart_disabled') {
                    return c.json({ error: error.message, code: error.code }, 503)
                }
                return c.json({ error: error.message, code: error.code }, 409)
            }
            throw error
        }
    })

    /** The run of the moment, if one is on its way — what a page opens with. */
    app.get('/sessions/restart-all', async (c) => {
        const engine = maintenance(c, getSyncEngine)
        if (engine instanceof Response) return engine
        c.header('Cache-Control', 'no-store')
        return c.json({ current: engine.currentSessionRestartRun(c.get('namespace')) })
    })

    /** One run by id, running or finished; a run of another namespace is not this namespace's to read. */
    app.get('/sessions/restart-all/:runId', async (c) => {
        const engine = maintenance(c, getSyncEngine)
        if (engine instanceof Response) return engine
        c.header('Cache-Control', 'no-store')
        const run = engine.getSessionRestartRun(c.req.param('runId'), c.get('namespace'))
        if (run === null) return runGone(c, engine)
        return c.json(run)
    })

    /**
     * Stops a run from starting anything more. What is in flight is not
     * interrupted — it is ending a process, and half of that is worse than
     * none — so the answer is "cancelling", not "cancelled".
     */
    app.post('/sessions/restart-all/:runId/cancel', async (c) => {
        const engine = maintenance(c, getSyncEngine)
        if (engine instanceof Response) return engine
        c.header('Cache-Control', 'no-store')
        const namespace = c.get('namespace')
        const runId = c.req.param('runId')
        if (engine.getSessionRestartRun(runId, namespace) === null) {
            // A run this hub dropped is not one that never existed: it ended, and
            // nothing of it is left to stop (2026-12-11 audit, R2-01).
            if (engine.getExpiredSessionRestartRun(runId, namespace) !== null) {
                return c.json({ error: 'Run is not running', code: 'run_not_running' }, 409)
            }
            return c.json({ error: 'Run not found', code: 'run_not_found' }, 404)
        }
        if (!engine.cancelSessionRestartRun(runId, namespace)) {
            return c.json({ error: 'Run is not running', code: 'run_not_running' }, 409)
        }
        return c.json({ cancelling: true })
    })


    /**
     * The Core's own upgrade, in one of two modes. `idle` (the default) stages
     * the swap for the first quiet window; `forced` stops the busy
     * conversations through the same stop a user presses, then swaps at once.
     * Both hand off to a detached executor whose receipt — not this endpoint —
     * is what says the upgrade happened.
     */
    app.post('/hub-upgrade', async (c) => {
        if (!hubUpgrade) return c.json({ error: 'Hub upgrade is not available on this deployment', code: 'upgrade_unavailable' }, 503)
        const engine = maintenance(c, getSyncEngine)
        if (engine instanceof Response) return engine
        c.header('Cache-Control', 'no-store')
        const raw = await c.req.json().catch(() => null)
        const parsed = HubUpgradeRequestSchema.safeParse(raw ?? {})
        if (!parsed.success) {
            return c.json({ error: 'Invalid hub upgrade request', code: 'invalid_request' }, 400)
        }
        if (parsed.data.check) {
            const check = await hubUpgrade.check(parsed.data)
            return c.json(check)
        }
        const result = await hubUpgrade.start(parsed.data)
        if (result.type === 'refused') {
            const status = result.code === 'already_running' ? 409
                : result.code === 'no_target' ? 502
                    : 409
            return c.json({ error: result.message, code: result.code }, status)
        }
        return c.json(result.status, 202)
    })

    /**
     * One upgrade's progress: the live phase while it runs, the executor's
     * status file across the restart, the last receipt after it. The GET
     * failing while the Core is down is itself the "switching" signal.
     */
    app.get('/hub-upgrade', (c) => {
        if (!hubUpgrade) return c.json({ error: 'Hub upgrade is not available on this deployment', code: 'upgrade_unavailable' }, 503)
        const engine = maintenance(c, getSyncEngine)
        if (engine instanceof Response) return engine
        c.header('Cache-Control', 'no-store')
        return c.json(hubUpgrade.status() satisfies HubUpgradeStatus)
    })

    /** Takes back an idle upgrade that is still only waiting; a forced one is past deciding. */
    app.post('/hub-upgrade/cancel', (c) => {
        if (!hubUpgrade) return c.json({ error: 'Hub upgrade is not available on this deployment', code: 'upgrade_unavailable' }, 503)
        const engine = maintenance(c, getSyncEngine)
        if (engine instanceof Response) return engine
        c.header('Cache-Control', 'no-store')
        if (!hubUpgrade.cancel()) {
            return c.json({ error: 'No waiting upgrade to cancel', code: 'not_waiting' }, 409)
        }
        return c.json({ cancelled: true })
    })

    /** Status, policy, database metrics, and last run report for online message pruning. */
    app.get('/db-prune', (c) => {
        if (!onlineMessagePruner) {
            return c.json({ error: 'Database pruning is not available on this deployment', code: 'db_prune_unavailable' }, 503)
        }
        const engine = maintenance(c, getSyncEngine)
        if (engine instanceof Response) return engine
        c.header('Cache-Control', 'no-store')
        return c.json(onlineMessagePruner.getStatus())
    })

    /** Dry-run plan or background micro-batch database pruning pass (owner-only). */
    app.post('/db-prune', async (c) => {
        if (!onlineMessagePruner) {
            return c.json({ error: 'Database pruning is not available on this deployment', code: 'db_prune_unavailable' }, 503)
        }
        const engine = maintenance(c, getSyncEngine)
        if (engine instanceof Response) return engine
        c.header('Cache-Control', 'no-store')

        const raw = await c.req.text().catch(() => '')
        const parsed = DbPruneRunRequestSchema.safeParse(raw.trim() === '' ? {} : (() => { try { return JSON.parse(raw) as unknown } catch { return null } })())
        if (!parsed.success) {
            return c.json({
                error: 'Invalid database prune options',
                issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }))
            }, 400)
        }

        const overrides: Partial<OnlineMessagePrunerOptions> = {
            ...(parsed.data.activeKeepMessages !== undefined ? { activeKeepMessages: parsed.data.activeKeepMessages } : {}),
            ...(parsed.data.archivedKeepMessages !== undefined ? { archivedKeepMessages: parsed.data.archivedKeepMessages } : {}),
            ...(parsed.data.eventsRetentionHours !== undefined ? { eventsRetentionMs: parsed.data.eventsRetentionHours * 60 * 60 * 1000 } : {}),
            ...(parsed.data.protectPinned !== undefined ? { protectPinned: parsed.data.protectPinned } : {})
        }

        if (parsed.data.dryRun === true) {
            return c.json(onlineMessagePruner.dryRun(overrides))
        }

        const started = onlineMessagePruner.startManualRun(overrides)
        if (!started.started) {
            return c.json({ error: 'Database pruning is already running', code: 'already_running', runId: started.runId }, 409)
        }
        return c.json({ started: true, runId: started.runId, status: started.status }, 202)
    })

    /** Cancels an in-flight online database pruning pass between micro-batches. */
    app.post('/db-prune/cancel', (c) => {
        if (!onlineMessagePruner) {
            return c.json({ error: 'Database pruning is not available on this deployment', code: 'db_prune_unavailable' }, 503)
        }
        const engine = maintenance(c, getSyncEngine)
        if (engine instanceof Response) return engine
        c.header('Cache-Control', 'no-store')
        if (!onlineMessagePruner.cancelRun()) {
            return c.json({ error: 'No database pruning run is currently active', code: 'not_running' }, 409)
        }
        return c.json({ cancelled: true })
    })

    return app
}

/**
 * `410 Gone` for a run the hub no longer keeps but remembers the end of, and
 * `404` for one it has never heard of. The two are different answers: a page
 * that reads a 404 as "ask again" retries a run that is over, and one that
 * reads it as "this run never existed" loses the per-session results it was
 * promised. The run itself travels with the 410, so the page can show how it
 * ended (2026-12-11 audit, R2-01).
 */
function runGone(c: Context<WebAppEnv>, engine: SyncEngine): Response {
    const expired = engine.getExpiredSessionRestartRun(c.req.param('runId'), c.get('namespace'))
    if (expired !== null) {
        return c.json({ error: 'Run has ended; this is what came of it', code: 'run_expired', run: expired }, 410)
    }
    return c.json({ error: 'Run not found', code: 'run_not_found' }, 404)
}
