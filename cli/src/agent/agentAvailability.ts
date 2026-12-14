import { existsSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import {
    CREATABLE_AGENT_FLAVORS,
    type AgentAvailabilityEntry,
    type AgentAvailabilityResponse,
    type AgentFlavor,
} from '@berry/protocol'
import { getDefaultClaudeCodePath } from '@/claude/sdk/utils'
import { resolveCodexCommand } from '@/codex/utils/codexExecutable'
import { resolveDshAcpCommand } from '@/dsh/utils/dshBackend'
import { resolveHermesAcpCommand } from '@/hermes/utils/hermesBackend'
import { resolveBerryAcpCommand } from '@/berry/utils/berryBackend'
import { getAgentLaunchCommand, resolveExecutable } from './agentLaunchCommand'

type LaunchEnvironment = Record<string, string | undefined>
type LaunchContext = 'runner' | 'terminal'

type AgentLaunchSpec = {
    command: string
    args: string[]
}

function resolveLaunchSpec(agent: AgentFlavor, env: LaunchEnvironment, context: LaunchContext): AgentLaunchSpec {
    if (agent === 'claude') {
        return { command: getDefaultClaudeCodePath(env), args: [] }
    }
    if (agent === 'codex') {
        // Remote Codex sessions launch app-server through this explicit
        // override. Validate the same command the session will actually use,
        // rather than falling back to an unrelated PATH/Desktop install.
        if (context === 'runner' && env.BERRY_CODEX_APP_SERVER_BIN) {
            return { command: env.BERRY_CODEX_APP_SERVER_BIN.trim(), args: [] }
        }
        return resolveCodexCommand(env)
    }
    if (agent === 'dsh') {
        return resolveDshAcpCommand(env)
    }
    if (agent === 'hermes') {
        // The real launch shape is `hermes acp` (subcommand, not a flag), so the
        // generic single-command resolution would probe the wrong argv.
        return resolveHermesAcpCommand(env)
    }
    if (agent === 'berry') {
        // The real launch shape is `berry acp` (subcommand, not a flag), so the
        // generic single-command resolution would probe the wrong argv.
        return resolveBerryAcpCommand(env)
    }
    if (agent === 'zcode') {
        // ZCode spawns the community ACP bridge directly (`zcode-acp-server`,
        // no subcommand — unlike `hermes acp` / `berry acp`), with the real
        // agent reached through the ZCODE_BIN env overlay applied by the zcode
        // backend at spawn time. The bare-command probe below therefore checks
        // exactly the argv the session will launch with; the ZCODE_BIN env
        // itself is bridge-internal, not a Berry Bot launch argument.
        return { command: getAgentLaunchCommand('zcode', env), args: [] }
    }
    return { command: getAgentLaunchCommand(agent, env), args: [] }
}

function hasValidDshConfiguration(env: LaunchEnvironment): boolean {
    const config = env.BERRY_DSH_ACP_CONFIG?.trim()
    if (!config) return true
    if (!isAbsolute(config)) return false
    try {
        return existsSync(config) && statSync(config).isFile()
    } catch {
        return false
    }
}

function hasResolvableCommand(spec: AgentLaunchSpec, env: LaunchEnvironment): boolean {
    const executable = resolveExecutable(spec.command, {
        pathValue: env.PATH,
        pathExt: env.PATHEXT,
    })
    if (!executable) return false

    // Windows Codex npm shims resolve to `node <absolute codex.js>`.
    const script = spec.args[0]
    if (script && isAbsolute(script)) {
        try {
            return existsSync(script) && statSync(script).isFile()
        } catch {
            return false
        }
    }
    return true
}

export function getAgentAvailability(
    agent: AgentFlavor,
    env: LaunchEnvironment = process.env,
    context: LaunchContext = 'runner',
): AgentAvailabilityEntry {
    if (agent === 'gemini') {
        return { agent, available: false, reason: 'not_found' }
    }

    let spec: AgentLaunchSpec
    try {
        spec = resolveLaunchSpec(agent, env, context)
        if (agent === 'dsh' && !hasValidDshConfiguration(env)) {
            return { agent, available: false, reason: 'invalid_configuration' }
        }
    } catch {
        // Claude's resolver throws when the default command is simply absent;
        // that is an installation miss, not malformed static configuration.
        return {
            agent,
            available: false,
            reason: agent === 'claude' ? 'not_found' : 'invalid_configuration',
        }
    }

    if (hasResolvableCommand(spec, env)) {
        return { agent, available: true }
    }
    return {
        agent,
        available: false,
        reason: context === 'runner' && agent === 'codex' && Boolean(env.BERRY_CODEX_APP_SERVER_BIN)
            ? 'invalid_configuration'
            : 'not_found',
    }
}

export function getAgentAvailabilityResponse(
    env: LaunchEnvironment = process.env,
): AgentAvailabilityResponse {
    return {
        agents: CREATABLE_AGENT_FLAVORS.map((agent) => getAgentAvailability(agent, env)),
    }
}

export function agentUnavailableMessage(entry: AgentAvailabilityEntry): string {
    const detail = entry.reason === 'invalid_configuration'
        ? 'has invalid runner configuration'
        : 'is not installed or is not on PATH'
    return `${entry.agent} ${detail}`
}
