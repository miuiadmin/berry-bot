import { Hono, type Context } from 'hono'
import {
    MACHINE_CAPABILITIES,
    RPC_TARGET_MISSING_ERROR_CODE,
    UpdateAgentModelConfigRequestSchema,
    type UpdateAgentModelConfigRequest,
} from '@berry/protocol'
import { readAgentModelConfig, writeAgentModelConfig } from '../../config/agentModelConfig'
import { AgentModelConfigNotConfiguredError, AgentModelConfigRetiredError } from '../../sync/agentModelConfigCoordinator'
import { RpcTargetMissingError, RpcTimeoutError } from '../../sync/rpcGateway'
import type { Machine, SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { requireMachine, requireSyncEngine } from './guards'

const OWNER_ONLY_ERROR = 'Agent model configuration is only available to the hub owner'
const RETIRED_ERROR = 'A model catalog is in charge on this hub: the per-machine configuration is kept but not saved to, nor applied on, any machine'

function requireOwner(c: Context<WebAppEnv>): Response | null {
    if (c.get('namespace') !== 'default') {
        return c.json({ error: OWNER_ONLY_ERROR }, 403)
    }
    return null
}

async function parseConfigBody(c: Context<WebAppEnv>): Promise<UpdateAgentModelConfigRequest | Response> {
    const json = await c.req.json().catch(() => null)
    const parsed = UpdateAgentModelConfigRequestSchema.safeParse(json)
    if (!parsed.success) {
        return c.json({
            error: 'Invalid agent model configuration',
            issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
        }, 400)
    }
    return parsed.data
}

function requireAgentModelConfigCapability(
    c: Context<WebAppEnv>,
    machine: Machine | Response
): Response | null {
    if (machine instanceof Response) return machine
    if (!machine.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.AgentModelConfig)) {
        return c.json({
            error: 'This runner must be upgraded before applying centralized model configuration',
            code: 'runner_upgrade_required',
        }, 409)
    }
    return null
}

/** The machine a per-machine request names, once it is online and able to apply. */
function requireApplicableMachine(
    c: Context<WebAppEnv>,
    engine: SyncEngine,
    machineId: string
): Machine | Response {
    const machine = requireMachine(c, engine, machineId)
    if (machine instanceof Response) return machine
    if (!machine.active) {
        return c.json({ error: 'Machine is offline', code: 'machine_offline' }, 409)
    }
    return requireAgentModelConfigCapability(c, machine) ?? machine
}

/** A runner that is registered but cannot be reached right now. */
function rpcErrorResponse(c: Context<WebAppEnv>, error: unknown): Response {
    if (error instanceof RpcTargetMissingError) {
        return c.json({ error: error.message, code: RPC_TARGET_MISSING_ERROR_CODE }, 503)
    }
    if (error instanceof RpcTimeoutError) {
        return c.json({ error: error.message, code: 'rpc_timeout' }, 504)
    }
    return c.json({ error: error instanceof Error ? error.message : 'The runner did not answer' }, 500)
}

export function createAgentModelConfigRoutes(
    dataDir: string,
    getSyncEngine: () => SyncEngine | null
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.get('/agent-model-config', async (c) => {
        const forbidden = requireOwner(c)
        if (forbidden) return forbidden

        c.header('Cache-Control', 'no-store')
        const engine = getSyncEngine()
        if (engine) {
            return c.json(await engine.getAgentModelConfigStatus())
        }
        const config = await readAgentModelConfig(dataDir)
        return c.json({ config, machines: [] })
    })

    app.put('/agent-model-config', async (c) => {
        const forbidden = requireOwner(c)
        if (forbidden) return forbidden

        const config = await parseConfigBody(c)
        if (config instanceof Response) return config

        c.header('Cache-Control', 'no-store')
        const engine = getSyncEngine()
        if (engine) {
            try {
                return c.json(await engine.saveAgentModelConfig(dataDir, config))
            } catch (error) {
                if (error instanceof AgentModelConfigRetiredError) return c.json({ error: error.message, code: error.code }, 409)
                throw error
            }
        }
        if ((await readAgentModelConfig(dataDir))?.steppedAside) {
            return c.json({ error: RETIRED_ERROR, code: 'model-catalog-in-use' }, 409)
        }
        const saved = await writeAgentModelConfig(dataDir, config)
        return c.json({ config: saved, machines: [] })
    })

    // What a save would do, asked of the runners; nothing is saved or written.
    app.post('/agent-model-config/preview', async (c) => {
        const forbidden = requireOwner(c)
        if (forbidden) return forbidden

        const config = await parseConfigBody(c)
        if (config instanceof Response) return config

        c.header('Cache-Control', 'no-store')
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        return c.json(await engine.previewAgentModelConfig(config))
    })

    // What a machine holds now; carries no credential value.
    app.get('/agent-model-config/machines/:id/inspect', async (c) => {
        const forbidden = requireOwner(c)
        if (forbidden) return forbidden

        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine

        const machine = requireApplicableMachine(c, engine, c.req.param('id'))
        if (machine instanceof Response) return machine

        c.header('Cache-Control', 'no-store')
        try {
            return c.json(await engine.inspectAgentModelConfig(machine.id))
        } catch (error) {
            return rpcErrorResponse(c, error)
        }
    })

    app.post('/agent-model-config/machines/:id/reapply', async (c) => {
        const forbidden = requireOwner(c)
        if (forbidden) return forbidden

        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine

        const machine = requireApplicableMachine(c, engine, c.req.param('id'))
        if (machine instanceof Response) return machine

        c.header('Cache-Control', 'no-store')
        try {
            return c.json(await engine.reapplyAgentModelConfig(machine.id))
        } catch (error) {
            if (error instanceof AgentModelConfigRetiredError) {
                return c.json({ error: error.message, code: error.code }, 409)
            }
            if (error instanceof AgentModelConfigNotConfiguredError) {
                return c.json({ error: error.message, code: 'agent_model_config_not_configured' }, 400)
            }
            return rpcErrorResponse(c, error)
        }
    })

    return app
}
