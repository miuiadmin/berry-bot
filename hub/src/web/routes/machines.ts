import {
    MACHINE_DISPLAY_NAME_MAX_LENGTH,
    MACHINE_CAPABILITIES,
    MachineListDirectoryRequestSchema,
    MachinePathsExistsRequestSchema,
    RenameMachineRequestSchema,
    SpawnSessionRequestSchema,
    UpgradeRunnerRequestSchema
} from '@berry/protocol'
import { Hono, type Context } from 'hono'
import {
    resolvePeerSpawnConfig,
    STOCK_PEER_SPAWN_DEFAULTS,
    type PeerSpawnDefaults,
    type ResolvedPeerSpawnDefaults
} from '@berry/protocol/peerSpawnDefaults'
import { getPermissionModesForFlavor } from '@berry/protocol/modes'
import { RPC_TARGET_MISSING_ERROR_CODE } from '@berry/protocol/rpcMethods'
import { APP_VERSION } from '@berry/protocol/buildInfo'
import { isNewerVersion } from '../../sync/agentReleaseVersion'
import { attendedUpgradeNotices } from '../../sync/attendedUpgrade'
import { readPeerSpawnDefaults } from '../../config/peerSpawnDefaults'
import { readAgentQuotaAutoRefreshEnabled } from '../../config/agentQuotaAutoRefresh'
import type { Machine, SyncEngine } from '../../sync/syncEngine'
import { RpcTargetMissingError, RpcTimeoutError } from '../../sync/rpcGateway'
import type { WebAppEnv } from '../middleware/auth'
import { jsonWithWeakEtag } from '../weakEtag'
import { registerAgentDirectoryRoutes } from './agentDirectoryRoutes'
import { requireMachine } from './guards'
import {
    QueryUsageRequestSchema,
    SaveUsageQuerySettingsRequestSchema,
    TestUsageQueryRequestSchema,
    UsageQueryAgentSchema
} from '@berry/protocol/usageQuery'

const SPAWN_REMIT_FIELDS = ['message', 'prompt', 'text'] as const

function spawnRemitField(body: unknown): string | null {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return null
    }
    for (const key of SPAWN_REMIT_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(body, key)) {
            return key
        }
    }
    return null
}

import type { CreationLedger, CreationReceipt } from '../../store/creationLedger'

function creationResponse(c: Context<WebAppEnv>, receipt: CreationReceipt) {
    c.header('Cache-Control', 'no-store')
    if (receipt.type === 'success' || receipt.type === 'error') return c.json(receipt)
    const error = { code: `spawn_${receipt.type}`, error: `Session creation ${receipt.type}` }
    return receipt.type === 'missing' ? c.json(error, 404) : c.json(error, 409)
}

export type MachinesRoutesOptions = {
    creations?: CreationLedger
    dataDir?: string
    /** Test seam: override hub peer spawn defaults (resolved or stored partial). */
    getPeerSpawnDefaults?: () => PeerSpawnDefaults | ResolvedPeerSpawnDefaults | null | Promise<PeerSpawnDefaults | ResolvedPeerSpawnDefaults | null>
}

async function loadPeerSpawnDefaultsForSpawn(
    options: MachinesRoutesOptions | undefined
): Promise<PeerSpawnDefaults | ResolvedPeerSpawnDefaults | null> {
    if (options?.getPeerSpawnDefaults) {
        return await options.getPeerSpawnDefaults()
    }
    if (options?.dataDir) {
        // Do not swallow read failures into stock yolo — that would override
        // operator-configured restrictive defaults on a transient I/O error.
        return await readPeerSpawnDefaults(options.dataDir)
    }
    return null
}

export function createMachinesRoutes(
    getSyncEngine: () => SyncEngine | null,
    options?: MachinesRoutesOptions
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    const requireUsageQueryCapability = (c: Context<WebAppEnv>, machine: Machine | Response): Response | null => {
        if (machine instanceof Response) return machine
        if (!machine.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.UsageQuery)) {
            return c.json({
                error: 'This runner must be upgraded before querying agent quota',
                code: 'runner_upgrade_required'
            }, 409)
        }
        return null
    }
    app.get('/machines', (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const namespace = c.get('namespace')
        const machines = engine.getOnlineMachinesByNamespace(namespace)
        const etagMachines = machines.map(({ activeAt: _volatileActiveAt, ...stable }) => stable)
        return jsonWithWeakEtag(c, { machines }, { etagSource: etagMachines })
    })

    /**
     * The devices this hub cannot upgrade over the wire, and the command that fixes each.
     *
     * A separate read rather than a field inside `{ machines }`: that payload carries a weak ETag and is mirrored by
     * `bootstrap`, so folding a version-sensitive fact into it would let a 304 hide an upgrade that just became
     * possible. Nothing here issues an RPC — being listed is not an attempt to upgrade.
     */
    app.get('/machines/attended-upgrade', (c) => {
        c.header('Cache-Control', 'no-store')
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }
        const machines = engine.getOnlineMachinesByNamespace(c.get('namespace'))
        return c.json({
            targetVersion: APP_VERSION,
            machines: attendedUpgradeNotices(machines, APP_VERSION),
        })
    })

    app.get('/machines/:id/usage-query/settings', async (c) => {
        const engine = getSyncEngine()
        if (!engine) return c.json({ error: 'Not connected' }, 503)

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        const capabilityError = requireUsageQueryCapability(c, machine)
        if (capabilityError) return capabilityError

        const parsed = UsageQueryAgentSchema.safeParse(c.req.query('agent'))
        if (!parsed.success) return c.json({ error: 'agent must be claude, codex, or kimi' }, 400)

        try {
            return c.json(await engine.getUsageQuerySettings(machineId, parsed.data))
        } catch (error) {
            if (error instanceof RpcTargetMissingError) {
                return c.json({ error: error.message, code: RPC_TARGET_MISSING_ERROR_CODE }, 503)
            }
            return c.json({ error: error instanceof Error ? error.message : 'Failed to read usage query settings' }, 500)
        }
    })

    app.put('/machines/:id/usage-query/settings', async (c) => {
        const engine = getSyncEngine()
        if (!engine) return c.json({ error: 'Not connected' }, 503)

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        const capabilityError = requireUsageQueryCapability(c, machine)
        if (capabilityError) return capabilityError

        const body = await c.req.json().catch(() => null)
        const parsed = SaveUsageQuerySettingsRequestSchema.safeParse(body)
        if (!parsed.success) return c.json({ error: 'Invalid usage query settings' }, 400)

        try {
            return c.json(await engine.saveUsageQuerySettings(machineId, parsed.data.agent, {
                enabled: parsed.data.enabled,
                templateId: parsed.data.templateId,
                template: parsed.data.template
            }))
        } catch (error) {
            if (error instanceof RpcTargetMissingError) {
                return c.json({ error: error.message, code: RPC_TARGET_MISSING_ERROR_CODE }, 503)
            }
            return c.json({ error: error instanceof Error ? error.message : 'Failed to save usage query settings' }, 500)
        }
    })

    app.post('/machines/:id/usage-query/test', async (c) => {
        const engine = getSyncEngine()
        if (!engine) return c.json({ error: 'Not connected' }, 503)

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        const capabilityError = requireUsageQueryCapability(c, machine)
        if (capabilityError) return capabilityError

        const body = await c.req.json().catch(() => null)
        const parsed = TestUsageQueryRequestSchema.safeParse(body)
        if (!parsed.success) return c.json({ error: 'Invalid usage query test request' }, 400)

        try {
            return c.json(await engine.testUsageQueryTemplate(machineId, parsed.data.agent, parsed.data.template))
        } catch (error) {
            if (error instanceof RpcTargetMissingError) {
                return c.json({ error: error.message, code: RPC_TARGET_MISSING_ERROR_CODE }, 503)
            }
            return c.json({ error: error instanceof Error ? error.message : 'Failed to test usage query' }, 500)
        }
    })

    app.post('/machines/:id/usage-query/query', async (c) => {
        const engine = getSyncEngine()
        if (!engine) return c.json({ error: 'Not connected' }, 503)

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        const capabilityError = requireUsageQueryCapability(c, machine)
        if (capabilityError) return capabilityError

        const body = await c.req.json().catch(() => ({}))
        const parsed = QueryUsageRequestSchema.safeParse(body)
        if (!parsed.success) return c.json({ error: 'Invalid usage query request' }, 400)

        try {
            return c.json(await engine.queryUsage(machineId, parsed.data.agent, parsed.data.force === true))
        } catch (error) {
            if (error instanceof RpcTargetMissingError) {
                return c.json({ error: error.message, code: RPC_TARGET_MISSING_ERROR_CODE }, 503)
            }
            return c.json({ error: error instanceof Error ? error.message : 'Failed to query usage' }, 500)
        }
    })

    app.patch('/machines/:id', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) {
            return machine
        }

        const body = await c.req.json().catch(() => null)
        const parsed = RenameMachineRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body: displayName is required' }, 400)
        }

        // Trim first: a name is stored trimmed, so the ceiling applies to what
        // actually gets stored. An empty result clears the custom name.
        const displayName = parsed.data.displayName.trim()
        if (displayName.length > MACHINE_DISPLAY_NAME_MAX_LENGTH) {
            return c.json({ error: `displayName must be at most ${MACHINE_DISPLAY_NAME_MAX_LENGTH} characters` }, 400)
        }

        try {
            await engine.renameMachine(machineId, displayName)
            return c.json({ ok: true })
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to rename machine'
            // Match the session rename contract: contention maps to 409.
            if (message.includes('concurrently') || message.includes('version')) {
                return c.json({ error: message }, 409)
            }
            return c.json({ error: message }, 500)
        }
    })

    function validatedReceipt(c: Context<WebAppEnv>, engine: SyncEngine, machineId: string, requestId: string, result: CreationReceipt) {
        if (result.type !== 'success') return creationResponse(c, result)
        const namespace = c.get('namespace')
        const access = engine.resolveSessionAccess(result.sessionId, namespace, { followRedirects: false })
        if (!access.ok || access.sessionId !== result.sessionId || !options?.creations?.validTarget(
            { namespace, machineId, requestId, userId: c.get('userId') }, result.sessionId
        )) return creationResponse(c, { type: 'unknown' })
        return creationResponse(c, result)
    }

    app.get('/machines/:id/recovery', (c) => {
        const engine = getSyncEngine()
        if (!engine) return c.json({ error: 'Not connected' }, 503)
        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) return machine
        c.header('Cache-Control', 'no-store')
        const items = engine.listRecoveryItems(c.get('namespace'), machineId)
        if (items === null) {
            c.header('Retry-After', '3')
            return c.json({ code: 'recovery_unavailable', error: 'Recovery state is temporarily unavailable' }, 503)
        }
        return c.json({ items: items.map(({ sessionId, status, reason, attempts, nextCheckAt, updatedAt }) => ({
            sessionId, status, reason, attempts, nextCheckAt, updatedAt
        })) })
    })

    app.get('/machines/:id/spawn/:requestId', (c) => {
        const engine = getSyncEngine()
        if (!engine) return c.json({ error: 'Not connected' }, 503)
        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) return machine
        const requestId = c.req.param('requestId').trim()
        if (!requestId || requestId.length > 128) return c.json({ error: 'Invalid request ID' }, 400)
        const receipt = options?.creations?.read({ namespace: c.get('namespace'), userId: c.get('userId'), machineId, requestId })
        return validatedReceipt(c, engine, machineId, requestId, receipt ?? { type: 'missing' })
    })

    app.post('/machines/:id/spawn', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) {
            return machine
        }
        const body = await c.req.json().catch(() => null)
        const remitField = spawnRemitField(body)
        if (remitField) {
            return c.json({
                error: `POST /api/machines/:id/spawn does not accept '${remitField}'. Machine spawn creates an empty composer. Use berry-bot spawn-peer / MCP spawn_peer, or POST /api/sessions/:id/messages after spawn.`,
                code: 'spawn_remit_not_supported'
            }, 400)
        }
        const parsed = SpawnSessionRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }
        if ((!parsed.data.requestId || !options?.creations) && !machine.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.AgentAvailability)) {
            return c.json({
                type: 'error' as const,
                message: 'This runner must be upgraded before creating sessions',
                code: 'runner_upgrade_required' as const,
            })
        }

        const startingMode = parsed.data.startingMode
        const namespace = c.get('namespace')

        // Apply hub peerSpawnDefaults when agent / permissionMode / model are omitted
        // so scavenger/raw machine spawn matches Settings → General → Agents (and stock yolo).
        let hubDefaults: PeerSpawnDefaults | ResolvedPeerSpawnDefaults | null
        try {
            hubDefaults = await loadPeerSpawnDefaultsForSpawn(options)
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Cannot load hub spawn defaults'
            return c.json({ error: message, code: 'hub_spawn_defaults_unavailable' as const }, 500)
        }

        const effectiveAgent = parsed.data.agent
            ?? hubDefaults?.agent
            ?? STOCK_PEER_SPAWN_DEFAULTS.agent
        // Validate startingMode against the resolved agent (hub default may be
        // AGY/DSH even when the request omitted agent).
        if (
            (effectiveAgent === 'agy' || effectiveAgent === 'dsh' || effectiveAgent === 'hermes' || effectiveAgent === 'berry' || effectiveAgent === 'zcode')
            && startingMode
            && startingMode !== 'remote'
        ) {
            return c.json({ error: `${effectiveAgent.toUpperCase()} only supports remote mode` }, 400)
        }
        if (
            parsed.data.permissionMode !== undefined
            && !getPermissionModesForFlavor(effectiveAgent).includes(parsed.data.permissionMode)
        ) {
            return c.json({
                error: `permission mode ${parsed.data.permissionMode} is not supported by ${effectiveAgent}`,
                code: 'invalid_permission_mode' as const
            }, 400)
        }

        const resolved = resolvePeerSpawnConfig({
            ...(parsed.data.agent !== undefined ? { agent: parsed.data.agent } : {}),
            ...(parsed.data.permissionMode !== undefined ? { permissionMode: parsed.data.permissionMode } : {}),
            ...(parsed.data.model !== undefined ? { model: parsed.data.model } : {}),
            ...(parsed.data.effort !== undefined ? { effort: parsed.data.effort } : {})
        }, hubDefaults)

        // When the caller supplies an explicit yolo boolean without a native
        // permissionMode, preserve the runner's boolean path — injecting a hub
        // mode would override yolo:false (runner prioritizes permissionMode).
        // Flavors with an empty launch catalog (pi/dsh) must omit permissionMode.
        const permissionModeForSpawn =
            parsed.data.permissionMode === undefined && parsed.data.yolo !== undefined
                ? undefined
                : getPermissionModesForFlavor(resolved.agent).length === 0
                    ? undefined
                    : resolved.permissionMode

        // Apply hub model only when the caller omitted agent+model (full defaults
        // path). An explicit agent with model omitted means native Default —
        // do not inject the hub model for that flavor.
        const modelForSpawn = parsed.data.model !== undefined
            ? parsed.data.model
            : parsed.data.agent === undefined
                ? resolved.model
                : undefined
        const effortForSpawn = parsed.data.effort !== undefined
            ? parsed.data.effort
            : parsed.data.agent === undefined
                ? resolved.effort
                : undefined

        const requestId = parsed.data.requestId
        const launch = (reservedSessionId?: string) => engine.spawnSession(
            machineId,
            parsed.data.directory,
            resolved.agent,
            modelForSpawn,
            parsed.data.modelReasoningEffort,
            parsed.data.yolo,
            parsed.data.sessionType,
            parsed.data.worktreeName,
            undefined, // resumeSessionId
            effortForSpawn,
            permissionModeForSpawn,
            parsed.data.serviceTier,
            undefined,
            parsed.data.collaborationMode,
            parsed.data.copilotAgentMode,
            startingMode,
            namespace,
            undefined,
            reservedSessionId ? { reservedSessionId, requestId: reservedSessionId } : requestId ? { requestId } : undefined
        )
        // Only the winning claim may reject an unsupported runner: a retry after a
        // downgrade still needs to resolve the original receipt, not a new refusal.
        const launchReserved = async (reserved: string): Promise<CreationReceipt> => {
            const caps = machine.metadata?.capabilities
            const version = machine.metadata?.happyCliVersion
            // No version ranges: 0.1.9/0.1.10/0.1.11/0.1.12/0.2.0 passed the mixed-version harness. The legacy
            // v0.36.7 runner also forwards reservedSessionId and asserts the adopted UUID in sessionFactory.
            if (!caps?.includes(MACHINE_CAPABILITIES.AgentAvailability)
                || (!caps.includes(MACHINE_CAPABILITIES.ReservedSpawn) && !['0.1.9', '0.1.10', '0.1.11', '0.1.12', '0.2.0', '0.36.7'].includes(version ?? ''))) {
                return { type: 'error', code: 'runner_upgrade_required', childStarted: false,
                    message: 'Upgrade the device agent to support reserved session identities' }
            }
            return launch(reserved)
        }
        const result = requestId && options?.creations
            ? await options.creations.submit({ namespace, userId: c.get('userId'), machineId, requestId }, parsed.data, launchReserved)
            : await launch()
        if (result.type !== 'success' && result.type !== 'error') return creationResponse(c, result)
        // A model of the hub's catalog that this machine cannot use just now: not started. Answered as a
        // refused model switch is, so the page says why in its own words; every other spawn error is the
        // spawn's own answer.
        if (result.type === 'error' && result.code === 'model_unavailable') {
            return c.json({ error: result.message, code: 'model_unavailable', reasonCode: result.reasonCode }, 409)
        }
        return requestId && options?.creations ? validatedReceipt(c, engine, machineId, requestId, result) : creationResponse(c, result)
    })

    app.get('/machines/:id/agent-availability', async (c) => {
        const engine = getSyncEngine()
        if (!engine) return c.json({ error: 'Not connected' }, 503)

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) return machine
        if (!machine.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.AgentAvailability)) {
            return c.json({
                error: 'This runner must be upgraded before creating sessions',
                code: 'runner_upgrade_required',
            }, 409)
        }

        try {
            return c.json(await engine.getAgentAvailability(machineId))
        } catch (error) {
            return c.json({
                error: error instanceof Error ? error.message : 'Failed to inspect Agent availability',
            }, 500)
        }
    })

    app.get('/machines/:id/agent-quotas', async (c) => {
        const engine = getSyncEngine()
        if (!engine) return c.json({ error: 'Not connected' }, 503)

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) return machine
        if (!machine.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.AgentQuotas)) {
            return c.json({
                error: 'This runner does not support agent quota inspection yet',
                code: 'runner_upgrade_required',
            }, 409)
        }

        const refreshQuery = c.req.query('refresh')
        const refresh = refreshQuery === '1' || refreshQuery === 'true'
        const autoRefresh = options?.dataDir ? await readAgentQuotaAutoRefreshEnabled(options.dataDir) : true
        // Automatic probing off: a passive poll serves the last snapshot instead
        // of asking the runner (and starting CLIs) again. Only a refresh probes.
        if (!autoRefresh && !refresh) {
            c.header('Cache-Control', 'no-store')
            return c.json(engine.peekAgentQuotas(machineId) ?? { accounts: [], fetchedAt: 0, fresh: false })
        }

        try {
            return c.json(await engine.getAgentQuotas(machineId, { refresh }))
        } catch (error) {
            return c.json({
                error: error instanceof Error ? error.message : 'Failed to inspect Agent quotas',
            }, 500)
        }
    })

    app.post('/machines/:id/list-directory', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) {
            return machine
        }

        const body = await c.req.json().catch(() => null)
        const parsed = MachineListDirectoryRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        try {
            const result = await engine.listMachineDirectory(machineId, parsed.data.path, parsed.data.includeHidden)
            return c.json(result)
        } catch (error) {
            return c.json({ error: error instanceof Error ? error.message : 'Failed to list directory' }, 500)
        }
    })

    app.post('/machines/:id/paths/exists', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) {
            return machine
        }

        const body = await c.req.json().catch(() => null)
        const parsed = MachinePathsExistsRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        const uniquePaths = Array.from(new Set(parsed.data.paths.map((path) => path.trim()).filter(Boolean)))
        if (uniquePaths.length === 0) {
            return c.json({ exists: {} })
        }

        try {
            return c.json(await engine.checkPathsExist(machineId, uniquePaths))
        } catch (error) {
            if (error instanceof RpcTargetMissingError) {
                return c.json({
                    error: error.message,
                    code: RPC_TARGET_MISSING_ERROR_CODE
                }, 503)
            }
            if (error instanceof RpcTimeoutError) {
                return c.json({
                    error: error.message,
                    code: 'engine_unresponsive'
                }, 503)
            }
            return c.json({ error: error instanceof Error ? error.message : 'Failed to check paths' }, 500)
        }
    })

    registerAgentDirectoryRoutes(app, 'machine', getSyncEngine)

    app.post('/machines/:id/restart-runner', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) {
            return machine
        }

        const result = await engine.restartMachineRunner(machineId, c.get('namespace'))
        if (result.type === 'error') {
            const status = result.code === 'machine_not_found' ? 404
                : result.code === 'machine_offline' ? 503
                    : 503
            return c.json({ error: result.message, code: result.code }, status)
        }
        return c.json({ message: result.message })
    })

    app.post('/machines/:id/upgrade-runner', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) {
            return machine
        }

        const rawBody = await c.req.json().catch(() => ({}))
        const parsed = UpgradeRunnerRequestSchema.safeParse(rawBody ?? {})
        if (!parsed.success) {
            return c.json({ error: 'Invalid upgrade-runner request', code: 'invalid_request' }, 400)
        }

        // A Core knows which build its devices should be on: itself. Without a version the probe would have to ask
        // GitHub for "the latest release", which a network that cannot reach GitHub cannot answer — that is how the
        // device page ended up with no upgrade to offer at all (2026-12-17). Pinning it to this Core's build makes both
        // the check and the upgrade work from the Core alone; a caller that wants another version still says so.
        // A runner already at or ahead of this Core is not moved backwards by a missing version: the answer is "nothing
        // to do", decided here rather than by asking a release feed that may be unreachable.
        const runnerVersion = machine.metadata?.happyCliVersion
        if (parsed.data.version === undefined && runnerVersion && !isNewerVersion(APP_VERSION, runnerVersion)) {
            return c.json({
                status: 'up-to-date',
                currentVersion: runnerVersion,
                targetVersion: APP_VERSION,
                message: `Already at ${runnerVersion} (this Core runs ${APP_VERSION})`,
            })
        }
        const request = parsed.data.version === undefined
            ? { ...parsed.data, version: APP_VERSION }
            : parsed.data
        const outcome = await engine.upgradeMachineRunner(machineId, c.get('namespace'), request)
        if (outcome.type === 'error') {
            const status = outcome.code === 'machine_not_found' ? 404
                : outcome.code === 'upgrade_unsupported' ? 409
                    : 503
            return c.json({ error: outcome.message, code: outcome.code }, status)
        }
        return c.json(outcome.result)
    })

    return app
}
