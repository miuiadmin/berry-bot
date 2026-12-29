import { useEffect, useRef } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { MAX_WARM_PAGES, type ApiClient } from '@/api/client'
import type { SessionSummary, SessionsResponse } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'
import { useNetworkProfile } from '@/lib/networkProfile'
import { electSessionWarmup, isSessionWarmupHeld, recentSessionTaps, sessionWarmVersion, WARM_BUDGET } from '@/lib/sessionPageWarmup'
import { INITIAL_PAGE_SIZE } from '@/lib/windowStoreBridge'
import { estimateStructuredBytes, getActiveOfflineCacheScope, isIndexedDbAvailable } from '@/lib/offlineCache'
import { listTimeline, warmScope } from '@/lib/timelineCache'
import { hasWarmSessionPage, saveSessionPreview, saveWarmSessionPage, sessionPreviewBase } from '@/lib/warmSessionCache'
import { readSessionWithLiveUpdates } from '@/lib/sessionDetailRead'
import { SESSION_DETAIL_STALE_TIME_MS } from './useSession'
import { waitBlocks, waitFor, waitRemainingMs, waitUntil, type Wait } from '@berry/protocol/wait'
import { isCoreModeEnabled } from '@/core-bridge/config'

export const EAGER_PREFETCH_TOP_N = 5
const PREFETCH_STAGGER_MS = 200
const PAGE_COOLDOWN_MS = 10_000
/** 没有等待时用它算剩余：0，永不阻塞。 */
const NEVER_WAIT = waitUntil('prefetch:none', 0, 'retry')
export const MAX_PREFETCH_IN_FLIGHT = 2
export const SLOW_MAX_PREFETCH_IN_FLIGHT = 1
export const PREFETCH_FAILURE_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000] as const
const PREFETCH_SLOT_TIMEOUT_MS = 20_000
// Read through a call so a re-check after an await sees the value as it is
// now, not as control-flow narrowing decided it was a screenful earlier.
const tabHidden = () => document.visibilityState === 'hidden'
const browserOffline = () => navigator.onLine === false

export function prefetchBackoffMs(failureCount: number): number {
    const index = Math.min(Math.max(failureCount, 1), PREFETCH_FAILURE_BACKOFF_MS.length) - 1
    return PREFETCH_FAILURE_BACKOFF_MS[index]
}

type Job = { id: string; kind: 'page' | 'detail'; version: string; active: boolean }
type Plan = { jobs: Job[]; versions: Map<string, string>; slots: number; sseConnected: boolean }

function makePlan(sessions: SessionSummary[], baseline: boolean, selected: string | null, recent: string[]): Pick<Plan, 'jobs' | 'versions'> {
    // In core mode a session's detail read loads its full snapshot (hundreds
    // of KB to ~2 MB of recent events), and a baseline prefetch warmed details
    // for up to 50 sessions — 43 distinct snapshots / tens of MB in half a
    // minute on a phone, saturating the network and main thread while the
    // person was opening a conversation (2026-12-29). On core mode the
    // background prefetch warms message pages only, and alternates with an
    // open conversation: while a session is selected the page stops competing
    // with it for CPU, network and hub time.
    const core = isCoreModeEnabled()
    if (core && selected) return { jobs: [], versions: new Map() }
    const candidates = sessions.filter(s => s.id !== selected && s.metadata?.lifecycleState !== 'archived')
    const byId = new Map(candidates.map(s => [s.id, s]))
    const ordered = new Set<string>(recent.filter(id => byId.has(id)))
    for (const s of candidates) if (s.globalPinned || s.pinned) ordered.add(s.id)
    for (const s of candidates) ordered.add(s.id)
    const versions = new Map<string, string>()
    const jobs: Job[] = []
    for (const id of ordered) {
        const s = byId.get(id)!
        const version = sessionWarmVersion(s)
        versions.set(id, version)
        jobs.push({ id, kind: 'page', version, active: s.active })
        if (versions.size >= (baseline ? MAX_WARM_PAGES : EAGER_PREFETCH_TOP_N)) break
    }
    // Preserve the inexpensive detail warmup for a few additional online
    // sessions. A Hub with many idle CLIs should not prefetch all their tails.
    // Core mode skips it: getSession there reads the session's snapshot, not a
    // small detail JSON.
    if (core) return { jobs, versions }
    const details = new Set(versions.keys())
    if (!baseline) {
        for (const s of candidates) {
            if (s.active) details.add(s.id)
            if (details.size >= 2 * EAGER_PREFETCH_TOP_N) break
        }
    }
    for (const id of details) {
        const s = byId.get(id)!
        jobs.push({ id, kind: 'detail', version: sessionWarmVersion(s), active: s.active })
    }
    return { jobs, versions }
}

function needsDetail(client: QueryClient, job: Job, sseConnected: boolean): boolean {
    const query = client.getQueryCache().find({ queryKey: queryKeys.session(job.id), exact: true })
    if (!query) return true
    if (query.getObserversCount() || query.state.fetchStatus !== 'idle') return false
    if (query.state.data === undefined) return true
    if (sseConnected && job.active) return false
    return query.state.isInvalidated || !query.state.dataUpdatedAt || Date.now() - query.state.dataUpdatedAt >= SESSION_DETAIL_STALE_TIME_MS
}

// Mirror the admission limits of the transport and warmSessionCache. Once
// the preferred prefix leaves less than one admissible page, stop expanding:
// otherwise a 50-session sweep can evict its own first pages on every reload.
const { totalBytes: WARM_BYTE_LIMIT, perWindowBytes: WARM_PAGE_LIMIT } = WARM_BUDGET

function fitsWarmPrefix(versions: ReadonlyMap<string, string>, sizes: ReadonlyMap<string, number>, id: string): boolean {
    let used = 0
    for (const key of versions.keys()) {
        if (key === id) return used + WARM_PAGE_LIMIT <= WARM_BYTE_LIMIT
        used += sizes.get(key) ?? 0
    }
    return false
}

// One scheduler for both kinds of work; one speculative message request at
// most. The latest plan replaces pending demand, never a foreground request.
// A preview batch is that one request for up to PREVIEW_BATCH_MAX_ITEMS of
// the queue's page work at a time (see ApiClient.fetchSessionPreviews).
const PREVIEW_BATCH_MAX_ITEMS = 8
function createScheduler(api: ApiClient, client: QueryClient, scope: string | null) {
    let plan: Plan = { jobs: [], versions: new Map(), slots: 0, sseConnected: false }
    let detailTargets = ''
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    let leader = false
    const lifetime = new AbortController()
    let failures = 0
    // 两个等待：失败退避与每个槽之间的错峰（`null` 表示没有正在等的）。
    let pauseWait: Wait | null = null
    let slotWait: Wait | null = null
    const pending = new Map<string, AbortController>()
    // In-flight speculative *requests* by kind. Preemption tracks sessions
    // (`pending`); concurrency tracks requests — a preview batch is one
    // request whose members are several sessions, so it may not be counted
    // once per session or details could never run beside it.
    let pageRequests = 0
    let detailRequests = 0
    // The dispatch ledger outlives the transport TTL. Expiry alone is never
    // demand to download the same bytes again, including after list reorders.
    const attempted = new Map<string, { version: string; at: number }>()
    const currentScope = () => (api.getReadStateScope?.() ?? null) === scope
    const schedule = (delay = 0) => {
        if (!leader || stopped || timer !== undefined || !plan.jobs.length || !plan.slots) return
        timer = setTimeout(pump, Math.max(delay, waitRemainingMs(pauseWait ?? NEVER_WAIT, Date.now()), waitRemainingMs(slotWait ?? NEVER_WAIT, Date.now())))
    }
    let inventoryScope: string | undefined
    const sizes = new Map<string, number>()
    const stillRelevant = (id: string, version: string) => {
        const list = client.getQueryData<SessionsResponse>(queryKeys.sessions)
        if (!list) return true
        const row = list.sessions.find(s => s.id === id)
        return !!row && row.metadata?.lifecycleState !== 'archived' && sessionWarmVersion(row) === version
    }
    // The legacy warm path: one per-session request for one 20-row first
    // page (`warmMessages`), used whenever the preview batch contract is not
    // negotiated — an old hub, a revoked feature, or no IndexedDB to keep the
    // batch's provisional rows in — and for a job the batch path requeued.
    const run = async (job: Job, signal: AbortSignal) => {
        if (job.kind === 'page') {
            const diskScope = getActiveOfflineCacheScope()
            const valid = () => !stopped && leader && !signal.aborted && currentScope()
                && diskScope === getActiveOfflineCacheScope() && plan.versions.get(job.id) === job.version
            if (plan.versions.size * WARM_PAGE_LIMIT > WARM_BYTE_LIMIT && inventoryScope !== diskScope) {
                const inventory = isIndexedDbAvailable() ? await listTimeline(warmScope(diskScope)) : []
                if (!valid()) return
                inventoryScope = diskScope
                sizes.clear()
                for (const entry of inventory) sizes.set(entry.sessionId, entry.bytes)
            }
            if (!fitsWarmPrefix(plan.versions, sizes, job.id)) {
                // A future plan may promote this chat to first place.
                attempted.delete(job.id)
                return
            }
            if (await hasWarmSessionPage(diskScope, job.id, job.version).catch(() => false)) return
            if (!valid()) return
            if (isSessionWarmupHeld(api) || client.isMutating() || document.visibilityState === 'hidden' || navigator.onLine === false) {
                // A click while IndexedDB was answering wins the network slot.
                attempted.delete(job.id)
                plan.jobs.unshift(job)
                return
            }
            if (!stillRelevant(job.id, job.version)) return
            const page = await api.warmMessages(job.id, { limit: INITIAL_PAGE_SIZE }, job.version, signal,
                () => stillRelevant(job.id, job.version))
            if (page && valid() && stillRelevant(job.id, job.version)) {
                sizes.set(job.id, estimateStructuredBytes(page, WARM_PAGE_LIMIT + 1))
                await saveWarmSessionPage(diskScope, job.id, job.version, page).catch(() => {})
            }
            return
        }
        // A late background detail must not replace a foreground read, SSE
        // patch or a row now owned by a mounted session page.
        const key = queryKeys.session(job.id)
        const before = client.getQueryState(key)
        const result = await readSessionWithLiveUpdates(client, job.id, () => api.getSession(job.id, { signal }))
        if (!signal.aborted && !stopped && currentScope() && client.getQueryState(key) === before
            && needsDetail(client, job, plan.sseConnected)) {
            client.setQueryData(key, result)
        }
    }
    // One preview batch request: the page work of several queued jobs in one
    // POST. The rows it stores are provisional paint (see ApiClient), never a
    // complete read, so they only ever seed the warm cache the open paints
    // from while its own first page loads. Requires IndexedDB: without it
    // there is nowhere to keep the rows, and the batch would be a request
    // whose answer is dropped — `pump` then leaves the work to the legacy
    // per-session warm path below.
    const requeue = (jobs: Job[]) => {
        // Back at the head, in the order they were queued.
        for (const job of [...jobs].reverse()) {
            attempted.delete(job.id)
            plan.jobs.unshift(job)
        }
    }
    const runPreviewBatch = async (jobs: Job[], signal: AbortSignal) => {
        const diskScope = getActiveOfflineCacheScope()
        const valid = () => !stopped && leader && !signal.aborted && currentScope()
            && diskScope === getActiveOfflineCacheScope()
        // The same inventory discipline as the single warm path: loaded once
        // per scope, never scanned per session.
        if (plan.versions.size * WARM_PAGE_LIMIT > WARM_BYTE_LIMIT && inventoryScope !== diskScope) {
            const inventory = isIndexedDbAvailable() ? await listTimeline(warmScope(diskScope)) : []
            if (!valid()) return
            inventoryScope = diskScope
            sizes.clear()
            for (const entry of inventory) sizes.set(entry.sessionId, entry.bytes)
        }
        const members: Job[] = []
        for (const job of jobs) {
            if (!valid() || plan.versions.get(job.id) !== job.version) continue
            if (!fitsWarmPrefix(plan.versions, sizes, job.id)) {
                // A future plan may promote this chat to first place.
                attempted.delete(job.id)
                continue
            }
            if (await hasWarmSessionPage(diskScope, job.id, job.version).catch(() => false)) continue
            if (stillRelevant(job.id, job.version)) members.push(job)
        }
        if (!valid() || !members.length) return
        if (isSessionWarmupHeld(api) || client.isMutating() || tabHidden() || browserOffline()) {
            // A click while IndexedDB was answering wins the network slot.
            requeue(members)
            return
        }
        // The base a stored preview would present, so an unchanged tail
        // answers `hit` and costs no rows.
        const items: Array<{ sessionId: string; base?: string }> = []
        for (const job of members) {
            const base = await sessionPreviewBase(diskScope, job.id).catch(() => undefined)
            if (!valid()) return
            items.push(base === undefined ? { sessionId: job.id } : { sessionId: job.id, base })
        }
        // IndexedDB answered twice since the guards above ran: the foreground,
        // the tab and the plan may all have moved. Send nothing on a stale
        // demand — the work goes back, not the request.
        const current = members.filter(job => plan.versions.get(job.id) === job.version
            && stillRelevant(job.id, job.version))
        if (!current.length) return
        if (!valid() || isSessionWarmupHeld(api) || client.isMutating() || tabHidden() || browserOffline()) {
            requeue(current)
            return
        }
        const response = await api.fetchSessionPreviews?.(
            items.filter(item => current.some(job => job.id === item.sessionId)), { signal }
        )
        if (response === null || response === undefined) {
            // The contract left between the plan and the dispatch (revoked, or
            // credentials moved): put the work back — the next pump takes the
            // per-session warm path, which is the one that is still negotiated.
            requeue(current)
            return
        }
        for (const item of response.items) {
            const job = current.find(member => member.id === item.sessionId)
            if (!job || item.status !== 'changed') continue
            if (!valid() || plan.versions.get(job.id) !== job.version || !stillRelevant(job.id, job.version)) continue
            sizes.set(job.id, estimateStructuredBytes(item.data, WARM_PAGE_LIMIT + 1))
            await saveSessionPreview(diskScope, job.id, job.version, item.data, item.next).catch(() => {})
        }
    }
    function pump() {
        timer = undefined
        if (stopped || !plan.slots || !plan.jobs.length
            || pageRequests + detailRequests >= plan.slots || !currentScope()) return
        if (document.visibilityState === 'hidden' || navigator.onLine === false) return
        const now = Date.now()
        if (waitBlocks(pauseWait, now) || waitBlocks(slotWait, now)) { schedule(); return }
        if (isSessionWarmupHeld(api) || client.isMutating()) { schedule(PREFETCH_STAGGER_MS); return }
        let earliest = Infinity
        const index = plan.jobs.findIndex(job => {
            if (pending.has(job.id)) return false
            if (job.kind === 'detail') return needsDetail(client, job, plan.sseConnected)
            if (!api.warmMessages || pending.size > 0) return false
            const last = attempted.get(job.id)
            if (last?.version === job.version) return false
            if (sizes.size && !fitsWarmPrefix(plan.versions, sizes, job.id)) return false
            if (last && now < last.at + PAGE_COOLDOWN_MS) {
                earliest = Math.min(earliest, last.at + PAGE_COOLDOWN_MS)
                return false
            }
            return true
        })
        if (index < 0) {
            if (Number.isFinite(earliest)) schedule(earliest - now)
            return
        }
        // One POST carries the queue's front of page work when the contract
        // and a place to keep its rows are both there; otherwise each job
        // stays one per-session warm request.
        if (plan.jobs[index]!.kind === 'page' && api.previewBatchAvailable?.() && isIndexedDbAvailable()) {
            const batch: Job[] = []
            for (let i = index; i < plan.jobs.length && batch.length < PREVIEW_BATCH_MAX_ITEMS; i++) {
                const job = plan.jobs[i]!
                if (job.kind !== 'page' || pending.has(job.id)) continue
                const last = attempted.get(job.id)
                if (last?.version === job.version) continue
                if (sizes.size && !fitsWarmPrefix(plan.versions, sizes, job.id)) continue
                if (last && now < last.at + PAGE_COOLDOWN_MS) continue
                batch.push(job)
            }
            if (batch.length) {
                dispatch(batch, now, true)
                return
            }
        }
        const job = plan.jobs[index]!
        dispatch([job], now, false)
    }
    /** Send one speculative request — a single job, or one preview batch covering several. */
    function dispatch(jobs: Job[], now: number, batched: boolean) {
        const isPage = jobs[0]!.kind === 'page'
        const dispatched = new Set(jobs)
        plan.jobs = plan.jobs.filter(job => !dispatched.has(job))
        for (const job of jobs) {
            if (job.kind !== 'page') continue
            attempted.delete(job.id)
            attempted.set(job.id, { version: job.version, at: now })
        }
        while (attempted.size > MAX_WARM_PAGES * 4) {
            const oldest = attempted.keys().next().value!
            attempted.delete(oldest)
            sizes.delete(oldest)
        }
        const controller = new AbortController()
        for (const job of jobs) pending.set(job.id, controller)
        if (isPage) pageRequests += 1
        else detailRequests += 1
        slotWait = waitFor('prefetch:slot', PREFETCH_STAGGER_MS, now)
        let settled = false
        const done = (failed: boolean) => {
            if (settled) return
            settled = true
            // A dispatch the scheduler cut itself (leadership lost, stopped)
            // clears `pending` first; the slot still comes back either way.
            const ours = jobs.some(job => pending.get(job.id) === controller)
            for (const job of jobs) {
                if (pending.get(job.id) === controller) pending.delete(job.id)
            }
            if (isPage) pageRequests -= 1
            else detailRequests -= 1
            clearTimeout(watchdog)
            if (ours) {
                if (failed) {
                    // Only successes suppress work across unchanged summaries.
                    // A later plan can retry this page after the existing backoff.
                    for (const job of jobs) if (job.kind === 'page') attempted.delete(job.id)
                    pauseWait = waitFor('prefetch:backoff', prefetchBackoffMs(++failures), Date.now())
                } else {
                    failures = 0
                    pauseWait = null
                }
            }
            schedule(PREFETCH_STAGGER_MS)
        }
        const watchdog = setTimeout(() => {
            controller.abort(new DOMException('Prefetch timed out', 'TimeoutError'))
            done(true)
        }, PREFETCH_SLOT_TIMEOUT_MS)
        controller.signal.addEventListener('abort', () => clearTimeout(watchdog), { once: true })
        const runJobs = batched
            ? runPreviewBatch(jobs, controller.signal)
            : run(jobs[0]!, controller.signal)
        void runJobs.then(() => done(false), () => done(true))
        schedule()
    }
    const resume = () => schedule()
    electSessionWarmup(scope, lifetime.signal, elected => {
        leader = elected
        if (leader) {
            schedule()
        } else {
            clearTimeout(timer)
            timer = undefined
            for (const controller of pending.values()) controller.abort()
            pending.clear()
            inventoryScope = undefined
            sizes.clear()
        }
    })
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('online', resume)
    return {
        update(next: Plan) {
            const targetKey = JSON.stringify(next.jobs.filter(job => job.kind === 'detail').map(job => job.id).sort())
            if (detailTargets === targetKey && next.sseConnected === plan.sseConnected) {
                const queuedDetails = new Set(plan.jobs.filter(job => job.kind === 'detail').map(job => job.id))
                next.jobs = next.jobs.filter(job => job.kind === 'page' || queuedDetails.has(job.id))
            }
            detailTargets = targetKey
            next.jobs = next.jobs.filter(job => job.kind === 'page' || needsDetail(client, job, next.sseConnected))
            plan = next
            api.reconcileWarmMessages?.(plan.versions)
            schedule()
        },
        stop() {
            stopped = true
            lifetime.abort()
            clearTimeout(timer)
            document.removeEventListener('visibilitychange', resume)
            window.removeEventListener('online', resume)
            for (const controller of pending.values()) controller.abort()
            pending.clear()
            api.reconcileWarmMessages?.(new Map())
        }
    }
}

export function useEagerSessionPrefetch(
    api: ApiClient | null,
    sessions: SessionSummary[],
    eager: boolean,
    baseline: boolean = false,
    sseConnected: boolean = false,
    selectedSessionId: string | null = null
): void {
    const client = useQueryClient()
    const profile = useNetworkProfile()
    const scope = api?.getReadStateScope?.() ?? null
    const scheduler = useRef<ReturnType<typeof createScheduler> | null>(null)
    const enabled = (baseline || eager) && profile !== 'save-data'
    useEffect(() => {
        if (!api || !enabled) return
        const current = createScheduler(api, client, scope)
        scheduler.current = current
        return () => {
            current.stop()
            scheduler.current = null
        }
    }, [api, client, scope, enabled])
    useEffect(() => {
        if (!api || !scheduler.current) return
        scheduler.current.update({
            ...makePlan(sessions, baseline, selectedSessionId, recentSessionTaps(api, scope)),
            slots: profile === 'slow' ? SLOW_MAX_PREFETCH_IN_FLIGHT : MAX_PREFETCH_IN_FLIGHT,
            sseConnected
        })
    }, [api, client, scope, enabled, sessions, baseline, selectedSessionId, profile, sseConnected])
}
