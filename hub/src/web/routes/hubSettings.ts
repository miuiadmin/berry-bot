import { Hono } from 'hono'
import { UpdateHubSettingsRequestSchema, type HubSettingsResponse } from '@berry/protocol'
import { mergePeerSpawnDefaults } from '@berry/protocol/peerSpawnDefaults'
import {
    getSettingsFile,
    readSettingsOrThrowCached,
    updateSettings,
    type Settings
} from '../../config/settings'
import { applyPeerSpawnDefaultsPatch } from '../../config/peerSpawnDefaults'
import { writeAutoBridgeTransientModelErrorsEnabled } from '../../config/autoBridgeTransientModelErrors'
import { isPeerToolsBotsOnlySettingEnabled } from '../../config/disablePeerTools'
import { isAgentQuotaAutoRefreshEnabled } from '../../config/agentQuotaAutoRefresh'
import { isAgentAutoUpgradeEnabled } from '../../config/agentAutoUpgrade'
import {
    readTelemetryLevelState,
    writeTelemetryLevel
} from '../../config/telemetryLevel'
import type { SyncEngine } from '../../sync/syncEngine'
import type { Store } from '../../store'
import type { WebAppEnv } from '../middleware/auth'

const OWNER_ONLY_ERROR = 'Hub settings are only available to the hub owner'

async function toHubSettings(settings: Settings, dataDir: string): Promise<HubSettingsResponse> {
    const levelState = await readTelemetryLevelState(dataDir)
    return {
        sessionSummaryContract: settings.sessionSummaryContract === true,
        sessionSummaryInChat: settings.sessionSummaryInChat === true,
        autoTitlePerTurn: settings.autoTitlePerTurn === true,
        disablePeerTools: settings.disablePeerTools === true,
        peerToolsBotsOnly: isPeerToolsBotsOnlySettingEnabled(settings),
        autoBridgeTransientModelErrors: settings.autoBridgeTransientModelErrors === true,
        translateInputByDefault: settings.translateInputByDefault === true,
        agentQuotaAutoRefresh: isAgentQuotaAutoRefreshEnabled(settings),
        agentAutoUpgrade: isAgentAutoUpgradeEnabled(settings),
        peerSpawnDefaults: mergePeerSpawnDefaults(settings.peerSpawnDefaults),
        telemetryLevel: levelState.level,
        telemetryLevelSource: levelState.source
    }
}

export function createHubSettingsRoutes(
    dataDir: string,
    getSyncEngine?: () => SyncEngine | null,
    store?: Store
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    // Authenticated readers (any namespace) can observe hub-wide display/emit
    // flags. Mutations stay owner-only below.
    app.get('/hub-settings', async (c) => {
        c.header('Cache-Control', 'no-store')
        const settings = await readSettingsOrThrowCached(getSettingsFile(dataDir))
        return c.json(await toHubSettings(settings, dataDir))
    })

    app.put('/hub-settings', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        const json = await c.req.json().catch(() => null)
        // telemetryLevel is a first-class field of the shared
        // UpdateHubSettingsRequestSchema (0-3 enforced there); the one-field-
        // per-request discipline below counts it like any other setting.
        const parsed = UpdateHubSettingsRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }
        const fields = parsed.data
        const providedFieldCount = [
            fields.sessionSummaryContract,
            fields.sessionSummaryInChat,
            fields.autoTitlePerTurn,
            fields.disablePeerTools,
            fields.peerToolsBotsOnly,
            fields.autoBridgeTransientModelErrors,
            fields.translateInputByDefault,
            fields.agentQuotaAutoRefresh,
            // Counted like every other setting: a body carrying this one beside another would otherwise pass the
            // one-field discipline as if it carried only the other.
            fields.agentAutoUpgrade,
            fields.telemetryLevel,
            fields.peerSpawnDefaults
        ].filter((value) => value !== undefined).length
        if (providedFieldCount > 1) {
            return c.json({ error: 'Update one hub setting per request' }, 400)
        }
        if (fields.translateInputByDefault === true) {
            const engine = getSyncEngine?.() ?? null
            if (engine && !engine.isInputTranslationAvailable()) {
                return c.json({ error: 'Input translation is not configured on this hub' }, 400)
            }
        }
        // A telemetryLevel write under an env pin must be refused, not silently
        // shadowed — otherwise the operator thinks they changed the level.
        if (fields.telemetryLevel !== undefined) {
            const levelState = await readTelemetryLevelState(dataDir)
            if (levelState.source === 'env') {
                return c.json({
                    error: 'telemetryLevel is pinned by BERRY_TELEMETRY_LEVEL',
                    code: 'telemetry_level_pinned_by_env'
                }, 409)
            }
            await writeTelemetryLevel(dataDir, fields.telemetryLevel)
            // Flip the hub-plane perf gate immediately (review finding #1):
            // without this the middleware keeps (not) recording at the old
            // level until the next engine tick refreshes the cached value.
            // Optional-chained twice: lighter test harnesses pass partial
            // stores without the telemetry facade.
            await store?.telemetry?.refreshLevel(dataDir)
            const settings = await readSettingsOrThrowCached(getSettingsFile(dataDir))
            c.header('Cache-Control', 'no-store')
            return c.json(await toHubSettings(settings, dataDir))
        }
        // Auto-bridge is not a plain settings write: SyncEngine fans the pref out
        // to live Cursor CLIs and rolls the disk value back if any session refuses.
        // Keep it outside the updateSettings transaction so the engine owns both
        // halves under its own lock; the write still goes through updateSettings
        // underneath, so the settings read cache stays write-through fresh.
        if (fields.autoBridgeTransientModelErrors !== undefined) {
            const enabled = fields.autoBridgeTransientModelErrors
            const engine = getSyncEngine?.() ?? null
            if (engine) {
                try {
                    // Disk write + fanout + rollback share SyncEngine's lock so
                    // concurrent PUTs cannot leave CLI prefs ahead of settings.json.
                    await engine.applyAutoBridgeTransientModelErrorsSetting(dataDir, enabled)
                } catch (error) {
                    const message = error instanceof Error
                        ? error.message
                        : 'Failed to update every active Cursor session'
                    return c.json({ error: message }, 409)
                }
            } else {
                await writeAutoBridgeTransientModelErrorsEnabled(dataDir, enabled)
            }
        }
        const response = await updateSettings(getSettingsFile(dataDir), async (current) => {
            const settings: Settings = { ...current }
            if (fields.sessionSummaryContract !== undefined) {
                settings.sessionSummaryContract = fields.sessionSummaryContract
            }
            if (fields.sessionSummaryInChat !== undefined) {
                settings.sessionSummaryInChat = fields.sessionSummaryInChat
            }
            if (fields.autoTitlePerTurn !== undefined) {
                settings.autoTitlePerTurn = fields.autoTitlePerTurn
            }
            if (fields.disablePeerTools !== undefined) {
                settings.disablePeerTools = fields.disablePeerTools
            }
            if (fields.peerToolsBotsOnly !== undefined) {
                settings.peerToolsBotsOnly = fields.peerToolsBotsOnly
            }
            if (fields.translateInputByDefault !== undefined) {
                settings.translateInputByDefault = fields.translateInputByDefault
            }
            if (fields.agentQuotaAutoRefresh !== undefined) {
                settings.agentQuotaAutoRefresh = fields.agentQuotaAutoRefresh
            }
            if (fields.agentAutoUpgrade !== undefined) {
                settings.agentAutoUpgrade = fields.agentAutoUpgrade
            }
            if (fields.peerSpawnDefaults !== undefined) {
                settings.peerSpawnDefaults = applyPeerSpawnDefaultsPatch(
                    current,
                    fields.peerSpawnDefaults
                )
            }
            return {
                settings,
                result: await toHubSettings(settings, dataDir)
            }
        })
        // Re-enabling per-turn rewrites resets the "manual rename wins" era:
        // every nameLocked pin is cleared so the agent can retake the title.
        if (fields.autoTitlePerTurn === true) {
            store?.sessions.clearSessionNameLocks()
        }
        c.header('Cache-Control', 'no-store')
        return c.json(response)
    })

    return app
}
