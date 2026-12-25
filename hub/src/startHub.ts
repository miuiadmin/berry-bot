import { readHubEnv } from './config/environment'
import { createConfiguration, type ConfigSource } from './configuration'
import { Store, resolveOnlinePruneConfig, type OnlineMessagePruner } from './store'
import { RecoveryStore } from './store/recoveryStore'
import { installLockSafetyNet } from './store/lockSafetyNet'
import { SyncEngine, type SyncEvent } from './sync/syncEngine'
import { createAgentAutoUpgradeLoop } from './sync/agentAutoUpgrade'
import { readAgentAutoUpgradeEnabled } from './config/agentAutoUpgrade'
import { NotificationHub } from './notifications/notificationHub'
import type { NotificationChannel } from './notifications/notificationTypes'
import { HappyBot } from './telegram/bot'
import { startWebServer } from './web/server'
import { ModelRelayService } from './relay/modelRelay'
import { takeStoredKeysOutOfCatalogOnStart } from './config/modelCatalog'
import { getSettingsFile, hubDataDirAtStart, waitForLeftoverSettingsLock } from './config/settings'
import { getOrCreateJwtSecret } from './config/jwtSecret'
import { getOrCreateOwnerId } from './config/ownerId'
import { createSocketServer } from './socket/server'
import { SSEManager } from './sse/sseManager'
import { getOrCreateVapidKeys } from './config/vapidKeys'
import { PushService } from './push/pushService'
import { PushNotificationChannel } from './push/pushNotificationChannel'
import { FcmService } from './fcm/fcmService'
import { FcmNotificationChannel } from './fcm/fcmNotificationChannel'
import { resolveAndroidPushConfig } from './fcm/androidPushConfig'
import { AndroidRelayService } from './fcm/androidRelayService'
import { ApnsClient } from './push-ios/apnsClient'
import { RelayClient } from './push-native/relayClient'
import { IosPushService } from './push-ios/iosPushService'
import { IosPushNotificationChannel } from './push-ios/iosPushChannel'
import { resolveIosPushConfig } from './push-ios/iosPushConfig'
import { VisibilityTracker } from './visibility/visibilityTracker'
import { resolveHubVersion } from './store/telemetry'
import { ServerChanChannel } from './serverchan/channel'
import type { Server as BunServer } from 'bun'
import type { WebSocketData } from '@socket.io/bun-engine'

/** Format config source for logging */
function formatSource(source: ConfigSource | 'generated'): string {
    switch (source) {
        case 'env':
            return 'environment'
        case 'file':
            return 'settings.json'
        case 'default':
            return 'default'
        case 'generated':
            return 'generated'
    }
}

function normalizeOrigin(value: string): string {
    const trimmed = value.trim()
    if (!trimmed) {
        return ''
    }
    try {
        return new URL(trimmed).origin
    } catch {
        return trimmed
    }
}

function normalizeOrigins(origins: string[]): string[] {
    const normalized = origins
        .map(normalizeOrigin)
        .filter(Boolean)
    if (normalized.includes('*')) {
        return ['*']
    }
    return Array.from(new Set(normalized))
}


export interface HubInstance {
    stop(): Promise<void>
}

export interface StartHubOptions {
    args?: string[]
}

export async function startHub(options: StartHubOptions = {}): Promise<HubInstance> {
    console.log('Berry Bot Hub starting...')

    // A hub that was killed while writing its settings leaves the lock on settings.json behind, and it only counts as
    // stale after the lock's threshold; the first thing a start does with the settings is take that lock. Wait such a
    // leftover out before anything needs it, so a hub restarted within seconds (systemd) does not die at start.
    await waitForLeftoverSettingsLock(hubDataDirAtStart(), (message) => console.log(`[Hub] ${message}`))

    let syncEngine: SyncEngine | null = null
    let happyBot: HappyBot | null = null
    let webServer: BunServer<WebSocketData> | null = null
    let sseManager: SSEManager | null = null
    let visibilityTracker: VisibilityTracker | null = null
    let notificationHub: NotificationHub | null = null
    let onlineMessagePruner: OnlineMessagePruner | null = null

    // Load configuration (async - loads from env/file with persistence)
    let config: Awaited<ReturnType<typeof createConfiguration>>
    try {
        config = await createConfiguration()
    } catch (error) {
        // The first thing a start does with the settings file is take its lock; said here as the step it is, with the file.
        throw new Error(
            `[Hub] The hub could not start: loading its configuration from ${getSettingsFile(hubDataDirAtStart())} failed (${error instanceof Error ? error.message : String(error)})`,
            { cause: error }
        )
    }
    const corsOrigins = normalizeOrigins(config.corsOrigins)

    // Display CLI API token information
    if (config.cliApiTokenIsNew) {
        console.log('')
        console.log('='.repeat(70))
        console.log('  NEW CLI_API_TOKEN GENERATED')
        console.log('='.repeat(70))
        console.log('')
        console.log(`  Token: ${config.cliApiToken}`)
        console.log('')
        console.log(`  Saved to: ${config.settingsFile}`)
        console.log('')
        console.log('='.repeat(70))
        console.log('')
    } else {
        console.log(`[Hub] CLI_API_TOKEN: loaded from ${formatSource(config.sources.cliApiToken)}`)
    }

    // Display other configuration sources
    console.log(`[Hub] BERRY_LISTEN_HOST: ${config.listenHost} (${formatSource(config.sources.listenHost)})`)
    console.log(`[Hub] BERRY_LISTEN_PORT: ${config.listenPort} (${formatSource(config.sources.listenPort)})`)
    console.log(`[Hub] BERRY_PUBLIC_URL: ${config.publicUrl} (${formatSource(config.sources.publicUrl)})`)

    if (!config.telegramEnabled) {
        console.log('[Hub] Telegram: disabled (no TELEGRAM_BOT_TOKEN)')
    } else {
        const tokenSource = formatSource(config.sources.telegramBotToken)
        console.log(`[Hub] Telegram: enabled (${tokenSource})`)
        const notificationSource = formatSource(config.sources.telegramNotification)
        console.log(`[Hub] Telegram notifications: ${config.telegramNotification ? 'enabled' : 'disabled'} (${notificationSource})`)
    }
    if (config.serverChanSendKey) {
        const source = formatSource(config.sources.serverChanSendKey)
        const notificationSource = formatSource(config.sources.serverChanNotification)
        const backgroundOnlySource = formatSource(config.sources.serverChanBackgroundOnly)
        console.log(`[Hub] ServerChan: enabled (${source})`)
        console.log(`[Hub] ServerChan notifications: ${config.serverChanNotification ? 'enabled' : 'disabled'} (${notificationSource})`)
        console.log(`[Hub] ServerChan background-only: ${config.serverChanBackgroundOnly ? 'enabled' : 'disabled'} (${backgroundOnlySource})`)
    } else {
        console.log('[Hub] ServerChan: disabled (no SERVERCHAN_SENDKEY)')
    }


    const store = new Store(config.dbPath)
    // One-time (0.2.83): the message timeline now sorts by send time, not by the agent's consumption
    // time; clients must drop cached windows and re-read in the new order (epoch bump per session).
    {
        const bumped = store.runSendTimeOrderEpochBump()
        if (bumped > 0) console.log(`[Store] Send-time message order: bumped message epochs for ${bumped} sessions`)
    }
    // Resolve policy before an Agent can interpret a cold default as revocation.
    await store.telemetry.refreshLevel(config.dataDir)
    // The hub's last line of defence against a lock error nothing catches (store/lockSafetyNet.ts): in from here, out when the hub stops.
    const removeLockSafetyNet = installLockSafetyNet(store.writeGate)
    // Telemetry deploy mark: one perf_deploy_marks row per hub start so perf
    // timelines can annotate observation gaps (release blips, nightly trim).
    // Fail-silent — a telemetry hiccup must never block startup.
    try {
        store.telemetry.recordDeployMark('hub-start', resolveHubVersion())
    } catch {
    }
    const jwtSecret = await getOrCreateJwtSecret()
    const vapidKeys = await getOrCreateVapidKeys(config.dataDir)
    const vapidSubject = process.env.VAPID_SUBJECT ?? 'mailto:admin@hapi.run'
    const pushService = new PushService(vapidKeys, vapidSubject, store)

    visibilityTracker = new VisibilityTracker()
    sseManager = new SSEManager(30_000, visibilityTracker)

    const socketServer = createSocketServer({
        store,
        jwtSecret,
        corsOrigins,
        getSession: (sessionId) => {
            if (syncEngine) {
                return syncEngine.getSession(sessionId) ?? null
            }
            return store.sessions.getSession(sessionId)
        },
        onWebappEvent: (event: SyncEvent) => syncEngine?.handleRealtimeEvent(event),
        onSessionAlive: (payload) => syncEngine?.handleSessionAlive(payload),
        onSessionReady: (payload) => syncEngine?.handleSessionReady(payload),
        onSessionEnd: (payload) => syncEngine?.handleSessionEnd(payload),
        onMachineAlive: (payload) => syncEngine?.handleMachineAlive(payload),
        onRpcRegister: (payload) => syncEngine?.handleRpcRegister(payload),
        onSessionChildExited: (payload) => syncEngine?.handleSessionChildExited(payload),
        onBackgroundTasks: (sessionId, tasks) => syncEngine?.handleBackgroundTasks(sessionId, tasks),
        onSessionActivity: (sessionId, updatedAt) => syncEngine?.recordSessionActivity(sessionId, updatedAt),
        onAgentProgress: (sessionId, at) => syncEngine?.recordAgentProgress(sessionId, at),
        onMessagesConsumed: (sessionId) => syncEngine?.clearQueuedThinkingGrace(sessionId)
    })

    // A catalog stored by an earlier version of the hub holds keys. They are taken out here, once,
    // before anything reads the catalog: a key stays on the machine that holds it. A failure is tried
    // once more; when it stays it is said at error level and the catalog is not served (see below).
    let catalogStart: 'served' | 'broken' = 'served'
    if (config.dataDir) {
        const takenOut = await takeStoredKeysOutOfCatalogOnStart(config.dataDir, {
            taken: (count) => console.log(`[MODEL CATALOG] took ${count} stored key(s) out of the catalog; keys stay on the machines that hold them`),
            warn: (message) => console.warn(message),
            error: (message) => console.error(message),
        })
        if (!takenOut) catalogStart = 'broken'
    }

    const recoveryStore = new RecoveryStore(config.dbPath)
    syncEngine = new SyncEngine(store, socketServer.io, socketServer.rpcRegistry, sseManager, recoveryStore)
    // The fleet keeps itself on this hub's build: a device that is behind cannot know it (see `agentAutoUpgrade`).
    const autoUpgrade = createAgentAutoUpgradeLoop(syncEngine, () => readAgentAutoUpgradeEnabled(config.dataDir ?? hubDataDirAtStart()))
    if (process.env.BERRY_DISABLE_AUTO_UPGRADE !== '1') autoUpgrade.start()
    // Accountable principal for A2A work-graph notify ingest (P3).
    syncEngine.setHubOwnerUserId(await getOrCreateOwnerId())

    const androidPushConfig = resolveAndroidPushConfig(config)
    const notificationChannels: NotificationChannel[] = []
    if (androidPushConfig.mode === 'fcm') {
        const { fcm } = androidPushConfig
        const sender = new FcmService(fcm.projectId, fcm.serviceAccount, store)
        notificationChannels.push(new FcmNotificationChannel(sender, sseManager, visibilityTracker, store))
        console.log(`[Hub] Android push: fcm (project: ${fcm.projectId})`)
    } else if (androidPushConfig.mode === 'relay') {
        const sender = new AndroidRelayService(new RelayClient(androidPushConfig.relayUrl, 'android'), store)
        notificationChannels.push(new FcmNotificationChannel(sender, sseManager, visibilityTracker, store))
        console.log(`[Hub] Android push: relay (url: ${androidPushConfig.relayUrl})`)
    } else {
        console.log(`[Hub] Android push: off (${androidPushConfig.reason})`)
    }

    // iOS push (P1): encrypt-then-route sibling of the FCM channel. Ordering
    // matters - both native channels run before PushNotificationChannel so a
    // successful native send sets the nativeGate and suppresses web-push.
    const iosPushConfig = resolveIosPushConfig(config)
    if (iosPushConfig.mode === 'relay') {
        const iosPushService = new IosPushService(new RelayClient(iosPushConfig.relayUrl, 'ios'), store)
        notificationChannels.push(new IosPushNotificationChannel(iosPushService, store))
        console.log(`[Hub] iOS push: relay (${iosPushConfig.source}, url: ${iosPushConfig.relayUrl})`)
    } else if (iosPushConfig.mode === 'apns') {
        const iosPushService = new IosPushService(new ApnsClient(iosPushConfig), store)
        notificationChannels.push(new IosPushNotificationChannel(iosPushService, store))
        console.log(`[Hub] iOS push: apns (${iosPushConfig.env}, topic: ${iosPushConfig.bundleId})`)
    } else {
        console.log(`[Hub] iOS push: off (${iosPushConfig.reason})`)
    }

    notificationChannels.push(
        new PushNotificationChannel(
            pushService,
            sseManager,
            visibilityTracker,
            config.publicUrl
        )
    )

    if (config.serverChanSendKey && config.serverChanNotification) {
        notificationChannels.push(new ServerChanChannel(
            config.serverChanSendKey,
            config.publicUrl,
            visibilityTracker,
            config.serverChanBackgroundOnly
        ))
    }

    // Initialize Telegram bot (optional)
    if (config.telegramEnabled && config.telegramBotToken) {
        happyBot = new HappyBot({
            syncEngine,
            botToken: config.telegramBotToken,
            publicUrl: config.publicUrl,
            store
        })
        // Only add to notification channels if notifications are enabled
        if (config.telegramNotification) {
            notificationChannels.push(happyBot)
        }
    }

    notificationHub = new NotificationHub(syncEngine, notificationChannels)

    // Start HTTP service first: runners connect to it as soon as it listens.
    // Calls between runners: the entry sessions' proxies call, and each runner's relay socket.
    const modelRelay = new ModelRelayService({
        isKnownMachine: (machineId) => Boolean(syncEngine?.getMachine(machineId)),
        ...(config.dataDir ? { dataDir: config.dataDir } : {}),
        // What the relay wants said out loud (calls failing in numbers, a machine online without
        // its relay socket) goes out as the hub's other notifications do; `BERRY_MODEL_RELAY_ALERTS`
        // turns it off, and a hub with no channel for it hears it on the console only.
        ...(notificationHub ? { notify: (message: string) => notificationHub.sendHubAlert(message) } : {}),
    })
    syncEngine.setModelRelay(modelRelay)
    modelRelay.startTimers()
    // The model catalog is read before anything can connect: the relay is handed the gateways with it, so a
    // runner's relay socket that opens first finds them, and the first machine that registers is answered
    // from the catalog (the older per-machine configuration steps aside from the first heartbeat on).
    const modelCatalog = syncEngine.getModelCatalog()
    if (catalogStart === 'broken') modelCatalog.markBroken('migration-failed')
    await modelCatalog.ensureLoaded()
    const onlinePruneConfig = resolveOnlinePruneConfig(process.env)
    onlineMessagePruner = store.createOnlineMessagePruner({
        batchSize: onlinePruneConfig.batchSize,
        yieldMs: onlinePruneConfig.yieldMs,
        activeKeepMessages: onlinePruneConfig.activeKeepMessages,
        archivedKeepMessages: onlinePruneConfig.archivedKeepMessages,
        protectPinned: onlinePruneConfig.protectPinned,
        eventsRetentionMs: onlinePruneConfig.eventsRetentionMs,
        incrementalVacuumPages: onlinePruneConfig.incrementalVacuumPages,
        intervalMs: onlinePruneConfig.intervalMs,
        onSessionPruned: (sessionId) => {
            syncEngine?.refreshPrunedSession(sessionId)
        },
        onPassComplete: (stats) => {
            if (
                stats.prunedMessages > 0
                || stats.prunedOrphanLookupRows > 0
                || stats.prunedOrphanShortRows > 0
                || stats.prunedOrphanFtsRows > 0
                || stats.prunedEvents > 0
            ) {
                console.log(
                    `[Store] Online prune pass: messages=${stats.prunedMessages} across ${stats.prunedSessions} session(s), `
                    + `search=${stats.prunedSearchEntries}, orphans=${stats.prunedOrphanLookupRows + stats.prunedOrphanShortRows + stats.prunedOrphanFtsRows}, `
                    + `events=${stats.prunedEvents}, vacuum=${stats.incrementalVacuumRan}`
                )
            }
        },
        onError: (error) => {
            console.error('[Store] Online prune pass failed:', error)
        }
    })

    webServer = await startWebServer({
        modelRelay,
        getSyncEngine: () => syncEngine,
        getSseManager: () => sseManager,
        getVisibilityTracker: () => visibilityTracker,
        jwtSecret,
        store,
        vapidPublicKey: vapidKeys.publicKey,
        socketEngine: socketServer.engine,
        corsOrigins,
        onlineMessagePruner,
    })

    // Start the bot if configured
    if (happyBot) {
        await happyBot.start()
    }

    console.log('')
    console.log('[Web] Hub listening on :' + config.listenPort)
    console.log('[Web] Local:  http://localhost:' + config.listenPort)

    console.log('')
    console.log('Berry Bot Hub is ready!')

    // One-time transcript backfill (stale live text snapshot rows from before
    // the runtime sweep): async, batched, and marked done in the DB so it
    // never reruns. Disable with BERRY_TEXT_SNAPSHOT_BACKFILL=0|false.
    const backfillDisabled = readHubEnv('BERRY_TEXT_SNAPSHOT_BACKFILL') === '0'
        || readHubEnv('BERRY_TEXT_SNAPSHOT_BACKFILL') === 'false'
    if (!backfillDisabled) {
        const startedAt = Date.now()
        void store.runTextSnapshotBackfill().then(stats => {
            if (!stats) return
            const kb = (stats.deletedBytes / 1024).toFixed(1)
            console.log(
                `[Store] Text snapshot backfill: removed ${stats.deletedRows} stale rows (${kb} KB) `
                + `across ${stats.cleanedStreams} streams; scanned ${stats.scannedRows} rows in ${Date.now() - startedAt}ms`
            )
        }).catch(error => {
            console.error('[Store] Text snapshot backfill failed (will retry on next start):', error)
        })
    }

    // R3-15: Built-in gentle online message + FTS + events pruner.
    // Always available on `/api/maintenance/db-prune`; periodic scheduling activates
    // when `BERRY_ONLINE_PRUNE_ENABLED=1` or `BERRY_ONLINE_PRUNE_INTERVAL_MS` is set.
    if (onlinePruneConfig.enabled) {
        onlineMessagePruner.start()
        console.log(
            `[Store] Online pruner enabled (interval=${onlinePruneConfig.intervalMs}ms, `
            + `activeKeep=${onlinePruneConfig.activeKeepMessages}, archivedKeep=${onlinePruneConfig.archivedKeepMessages}, batchSize=${onlinePruneConfig.batchSize})`
        )
    }

    return {
        stop: async () => {
            await onlineMessagePruner?.stop()
            await happyBot?.stop()
            notificationHub?.stop()
            syncEngine?.stop()
            recoveryStore.close()
            sseManager?.stop()
            webServer?.stop()
            await modelRelay.close()
            removeLockSafetyNet()
        }
    }
}
