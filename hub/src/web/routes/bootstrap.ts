import { enrolled } from '../apiRollout'
import { compareSessionSummaries, toSlimSessionSummary, DEFAULT_PR_CHIP_DISPLAY } from '@berry/protocol'
import { Hono } from 'hono'
import { getConfiguration } from '../../configuration'
import { getProviderEnvironment } from '../../config/providerCredentials'
import { listConfiguredVoiceBackends, resolveHubVoiceBackend } from '@berry/protocol/voice'
import { loadPrChipDisplayProfile } from '../../config/prChipDisplay'
import { toolSemanticsFeature } from '../toolSemantics'
import { readTelemetryLevelState } from '../../config/telemetryLevel'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import {
    hubClockHeaders,
    jobStateFields,
    sessionListEtagSource,
    wantsJobStates
} from '../listJobState'
import { jsonWithWeakEtag } from '../weakEtag'
import { timelineCapabilities } from '../timelinePolicy'
import { requireSyncEngine } from './guards'

/**
 * GET /api/bootstrap — the cold-start round-trip consolidator.
 *
 * A fresh client (PWA launch, app shell start, tab reload) otherwise pays
 * three serial/parallel REST legs before first paint: the session list, the
 * machine list and the feature flags. On high-latency paths (~350-450ms per
 * leg on mobile networks or VPN-tunneled desktops) that stacks a full second
 * onto every cold start, and phones that wake in the background on a
 * schedule pay it over and over. This endpoint answers all three in one
 * request; each payload is byte-identical to its standalone endpoint so the
 * client can seed its per-key query caches directly.
 *
 * The session list is the slim projection (same as
 * GET /api/sessions?view=slim) — the list surface never reads the omitted
 * detail fields, and detail/prefetch flows keep using the full endpoint.
 *
 * It takes the same `?jobStates=true` switch as the standalone list, for the
 * same reason and with the same bytes: a client that seeds its first paint here
 * must not be the one surface still deriving job liveness itself.
 */
export function createBootstrapRoutes(getSyncEngine: () => SyncEngine | null): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.get('/bootstrap', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }
        const namespace = c.get('namespace')

        // Session list: slim projection, newest-activity order, cap 100.
        // (Same ordering the list surface uses; a cold start never needs
        // more than the visible viewport plus the eager-prefetch top rows.)
        // Same ordering as GET /api/sessions (pinned/globalPinned first,
        // then lastUserMessageAt??createdAt desc): the seeded first paint
        // must match what the standalone GET resolves to, or pinned rows
        // jump when the GET lands.
        const sessionRecords = engine
            .getSessionsByNamespace(namespace)
            .sort(compareSessionSummaries)
            .slice(0, 100)
        const sessionIds = sessionRecords.map((session) => session.id)
        const scheduledCounts = engine.getFutureScheduledMessageCounts(sessionIds)
        const nextScheduledAt = engine.getNextScheduledAtBySessionIds(sessionIds)
        const taskSummaries = engine.getSessionTaskSummaries(sessionIds)
        const attachedJobVersions = new Map(sessionIds.map((id) => [id, engine.allocateAttachedJobVersion(id)]))
        const attachedJobs = engine.getPrimaryAttachedJobsBySessionIds(sessionIds)
        // Same opt-in verdict as the standalone list it seeds: a cold start that
        // seeded rows without it would leave the first paint re-deriving
        // liveness until the GET lands — the very split this switch removes.
        const jobStates = wantsJobStates(c)
        const now = Date.now()
        const sessions = sessionRecords.map((session) => {
            const attachedJob = attachedJobs.get(session.id) ?? null
            const extras = {
                attachedJob,
                attachedJobUpdatedAt: attachedJobVersions.get(session.id) ?? 0
            }
            const scheduledCount = scheduledCounts.get(session.id) ?? 0
            const scheduledAt = nextScheduledAt.get(session.id) ?? null
            const activeTaskCount = taskSummaries.get(session.id)?.activeTaskCount ?? 0
            const nextTaskRunAt = taskSummaries.get(session.id)?.nextTaskRunAt ?? null
            // What a prompt waiting in the session's queue is waiting for, as of the last sweep — the same as the list it seeds.
            const promptWait = engine.getPromptWait(session.id)
            return {
                ...toSlimSessionSummary(session, extras),
                ...(scheduledCount > 0 ? { futureScheduledMessageCount: scheduledCount } : {}),
                ...(scheduledAt !== null ? { nextScheduledAt: scheduledAt } : {}),
                ...(activeTaskCount > 0 ? { activeTaskCount } : {}),
                ...(nextTaskRunAt !== null ? { nextTaskRunAt } : {}),
                ...(jobStates ? jobStateFields(attachedJob, now) : {}),
                ...(promptWait ? { promptWait } : {})
            }
        })

        // Machines: same payload as GET /api/machines.
        const machines = engine.getOnlineMachinesByNamespace(namespace)

        // Features: same payload as GET /api/features. Bootstrap must never
        // 500 on a config hiccup — fall back to defaults like the env unset
        // state when the configuration object is not yet initialized.
        let features: {
            githubPrAwareness: { enabled: boolean; source: 'env' | 'file' | 'default' }
            prChipDisplay: ReturnType<typeof loadPrChipDisplayProfile>
            telemetry: boolean
            telemetryLevel: number
        }
        try {
            const configuration = getConfiguration()
            features = {
                githubPrAwareness: {
                    enabled: configuration.githubPrAwareness,
                    source: configuration.sources.githubPrAwareness
                },
                prChipDisplay: loadPrChipDisplayProfile(configuration.dataDir),
                telemetry: true,
                // Placeholder until the telemetry-only try below resolves;
                // stays 0 if that read fails.
                telemetryLevel: 0
            }
        } catch {
            features = {
                githubPrAwareness: { enabled: false, source: 'default' },
                prChipDisplay: DEFAULT_PR_CHIP_DISPLAY,
                telemetry: true,
                telemetryLevel: 0
            }
        }
        // Telemetry level in its own try (review finding #4, mirrors the
        // resolveTelemetry tolerance in features.ts): an unreadable
        // settings.json must only reset the telemetry fields — the shared
        // catch above used to drag githubPrAwareness/prChipDisplay back to
        // their defaults with it.
        try {
            features.telemetryLevel = (await readTelemetryLevelState(getConfiguration().dataDir)).level
        } catch {
            // keep 0 (off — never silently upgrade sharing on a read error)
        }

        // Voice backend selection: same payload as GET /api/voice/backend.
        // The realtime voice session refetches this on every mount; seeding
        // it removes the last cold-start leg the composer path still pays.
        const voiceEnv = getProviderEnvironment()
        const voiceBackend = {
            backend: resolveHubVoiceBackend(voiceEnv),
            backends: listConfiguredVoiceBackends(voiceEnv)
        }

        const clientCapabilities = enrolled(c) ? timelineCapabilities() : {}
        const payload = {
            sessions,
            machines,
            features: { ...features, ...(enrolled(c) ? toolSemanticsFeature() : {}) },
            voiceBackend,
            // Keep this inside the ETag source so a 304 cannot conceal rollout changes.
            ...(Object.keys(clientCapabilities).length ? { clientCapabilities } : {}),
            // The clock the seeded rows' `attachedJobLiveUntil` is measured on,
            // sent only to callers that asked for verdicts. Without it the first
            // paint has no hub clock to age a `live` row with.
            ...(jobStates ? { serverTime: now } : {})
        }

        // The same validator rule as the standalone list this seeds
        // (`sessionListEtagSource`): the rows here carry the same
        // `attachedJobState` / `attachedJobLiveUntil`, so a `304` must not be
        // able to hide a moved deadline — and when it is a `304` the clock comes
        // from the header, since the body (with its `serverTime`) is gone.
        return jsonWithWeakEtag(c, payload, {
            etagSource: sessionListEtagSource(payload),
            headers: hubClockHeaders(now)
        })
    })

    return app
}
