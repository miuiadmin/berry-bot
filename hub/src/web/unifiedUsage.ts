import { readHubEnv } from '../config/environment'
import type { Context, MiddlewareHandler } from 'hono'
import type { WebAppEnv } from './middleware/auth'

const commands = 'POST /api/sessions/:id/commands'
const kinds = new Set(['send', 'model', 'cancel', 'steer', 'retry', 'deliver-now'])
const templates = [
    'GET /api/sessions/:id/messages',
    'GET /api/sessions/:id/messages/:messageId',
    'GET /api/sessions/:id/messages/:messageId/context',
    'POST /api/sessions/:id/messages/queued-state',
    'POST /api/sessions/:id/timeline/query',
    'POST /api/sessions/previews',
    'POST /api/sync/check',
    'POST /api/sessions/:id/messages',
    'DELETE /api/sessions/:id/messages/:messageId',
    ...['delete', 'steer', 'retry', 'deliver-now'].map(action => `POST /api/sessions/:id/messages/:messageId/${action}`),
    'POST /api/sessions/:id/model',
    commands,
    'GET /api/sessions/:id/commands/:commandId',
    'GET /api/sessions/:id/agent-profile',
    'GET /api/sessions/:id/agent-directory',
    'GET /api/machines/:id/agent-directory',
    ...['codex', 'opencode', 'grok', 'dsh', 'hermes', 'zcode', 'copilot', 'kimi', 'cursor', 'pi']
        .map(flavor => `GET /api/sessions/:id/${flavor}-models`),
    ...['opencode', 'grok', 'copilot', 'kimi'].map(flavor => `GET /api/sessions/:id/${flavor}-reasoning-effort-options`),
    ...['agy', 'dsh', 'pi', 'claude', 'codex', 'opencode', 'grok', 'kimi', 'copilot', 'cursor']
        .map(flavor => `GET /api/machines/:id/${flavor}-models`),
    'GET /api/machines/:id/opencode-model-variants'
].map(route => ({ route, pattern: new RegExp(`^${route.replace(/:\w+/g, '[^/]+')}$`) }))

// Routes signal only validated enum values / explicit capability withdrawal. Never
// read or clone bodies (a command can be 68 MiB), nor retain a request after next().
type WebContext = Context<WebAppEnv>
type Marks = { kind?: string; withdrawn?: boolean }
const active = new WeakMap<WebContext, Marks>()

export function markCommandKind(c: WebContext, kind: string): void {
    const marks = active.get(c)
    if (marks && kinds.has(kind)) marks.kind = kind
}

export function markWithdrawal(c: WebContext): void {
    const marks = active.get(c)
    if (marks) marks.withdrawn = true
}

const minuteMs = 60_000
const windowMinutes = 15
// Log histogram, millisecond upper bounds from 1 ms to ~17 minutes (saturated).
const binCount = 21
function counters() {
    return { requests: 0, failures: 0, conflicts: 0, withdrawals: 0, bins: new Float64Array(binCount) }
}
type Counters = ReturnType<typeof counters>
type History = { total: Counters; minutes: { minute: number; counts: Counters }[] }

function summarize({ bins, ...counts }: Counters) {
    function percentile(p: number) {
        if (!counts.requests) return null
        let rank = Math.ceil(counts.requests * p / 100)
        for (let i = 0; i < bins.length; i++) {
            rank -= bins[i]
            if (rank <= 0) return 2 ** i
        }
        return null
    }
    return { ...counts, p50Ms: percentile(50), p95Ms: percentile(95), p99Ms: percentile(99) }
}

function recent(history: History, now: number) {
    const result = counters()
    for (const bucket of history.minutes) {
        if (!bucket || bucket.minute > now || bucket.minute <= now - windowMinutes) continue
        const { counts } = bucket
        result.requests += counts.requests
        result.failures += counts.failures
        result.conflicts += counts.conflicts
        result.withdrawals += counts.withdrawals
        for (let i = 0; i < binCount; i++) result.bins[i] += counts.bins[i]
    }
    return summarize(result)
}

// Adoption is a ratio of comparable HTTP requests, not users, bytes, or logical
// commands. Exclude receipt reads, profile reads and endpoints with no replacement.
function adoption(routes: { route: string; recent: { requests: number }; total: { requests: number } }[], window: 'total' | 'recent') {
    const groups = ['messages', 'commands', 'directory'] as const
    return groups.map(group => {
        let legacy = 0, unified = 0
        for (const row of routes) {
            const { route } = row
            const count = row[window].requests
            if (group === 'directory') {
                if (route.endsWith('/agent-directory')) unified += count
                else if (/-(models|reasoning-effort-options|model-variants)$/.test(route)) legacy += count
            } else if (group === 'commands') {
                if (route.startsWith(commands)) unified += count
                else if (route.startsWith('DELETE ') || (route.startsWith('POST ') && /\/(messages|model|retry|steer|deliver-now)$/.test(route))) legacy += count
            } else {
                if (route.endsWith('/timeline/query')) unified += count
                else if (route.startsWith('GET ') && /\/(messages|context)$/.test(route)) legacy += count
            }
        }
        const requests = legacy + unified
        return { group, legacy, unified, legacyPercent: requests ? Math.round(10000 * legacy / requests) / 100 : null }
    })
}

export function createUnifiedUsage() {
    const enabled = () => readHubEnv('BERRY_API_OBSERVE') === '1'
    const startedAt = Date.now()
    const histories = new Map<string, History>()

    const middleware: MiddlewareHandler<WebAppEnv> = async (c, next) => {
        if (!enabled()) return next()
        const path = `${c.req.method} ${c.req.path}`
        const template = templates.find(t => t.pattern.test(path))
        if (!template) return next()

        const start = performance.now()
        const marks: Marks = {}
        active.set(c, marks)
        try {
            await next()
        } finally {
            active.delete(c)
            // Attribute at completion. No bucket references cross an await: even a
            // request spanning a full ring rotation cannot update a recycled slot.
            const bin = Math.min(binCount - 1, Math.ceil(Math.log2(Math.max(1, performance.now() - start))))
            const route = template.route === commands && marks.kind ? `${commands}#${marks.kind}` : template.route
            let history = histories.get(route)
            if (!history) {
                history = { total: counters(), minutes: [] }
                histories.set(route, history)
            }
            const minute = Math.floor(Date.now() / minuteMs)
            const index = minute % windowMinutes
            if (history.minutes[index]?.minute !== minute) history.minutes[index] = { minute, counts: counters() }
            const status = c.finalized ? c.res.status : 500
            for (const counts of [history.total, history.minutes[index].counts]) {
                counts.requests++
                counts.bins[bin]++
                if (status >= 400) counts.failures++
                if (status === 409) {
                    if (marks.withdrawn) counts.withdrawals++
                    else counts.conflicts++
                }
            }
        }
    }

    function snapshot() {
        const asOf = Date.now()
        const minute = Math.floor(asOf / minuteMs)
        const recentSince = Math.max(startedAt, (minute - windowMinutes + 1) * minuteMs)
        const routes = Array.from(histories, ([route, history]) => ({
            route, total: summarize(history.total), recent: recent(history, minute)
        }))
        return { enabled: enabled(), startedAt, asOf, recentSince, routes,
            adoption: { total: adoption(routes, 'total'), recent: adoption(routes, 'recent') } }
    }
    return { middleware, snapshot }
}
