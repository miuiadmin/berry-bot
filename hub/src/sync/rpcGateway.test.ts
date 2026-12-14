import { describe, expect, it } from 'bun:test'
import type { Server, Socket } from 'socket.io'
import { getSessionStopPreparationMethod, PERMISSION_REQUEST_NOT_FOUND_MESSAGE, RPC_METHODS } from '@berry/protocol/rpcMethods'
import { RpcRegistry } from '../socket/rpcRegistry'
import {
    PermissionRequestNotFoundError,
    RpcCancelledError,
    RpcGateway,
    RpcTargetMissingError,
    RpcTimeoutError
} from './rpcGateway'

function createGateway(resumeProof?: () => unknown, owner = () => 'socket-1') {
    const timeouts: number[] = []
    const calls: Array<{ method: string; params: string }> = []
    const socket = {
        data: { namespace: 'ns' },
        timeout(timeoutMs: number) {
            timeouts.push(timeoutMs)
            return {
                async emitWithAck(_event: string, payload: { method: string; params: string }) {
                    calls.push(payload)
                    if (payload.method === `s:${RPC_METHODS.Ping}`) return JSON.stringify({ ok: true })
                    if (payload.method === `s:${RPC_METHODS.ProbeDshResume}`) return JSON.stringify(resumeProof?.())
                    if (payload.method.endsWith(':stop-session')) return JSON.stringify({ status: 'already_gone' })
                    if (payload.method.endsWith(':cursor-chat-store-status')) {
                        return JSON.stringify({ onDisk: false, store: null })
                    }
                    if (payload.method.endsWith(':preview-fork-boundary')) {
                        return JSON.stringify({ nativeTurnId: 'turn-2', cutBeforeLocalId: 'u2' })
                    }
                    return JSON.stringify({
                        success: true,
                        method: payload.method,
                        params: JSON.parse(payload.params) as unknown
                    })
                }
            }
        }
    }

    const io = {
        of() {
            return {
                sockets: {
                    get() {
                        return socket
                    }
                }
            }
        }
    } as unknown as Server

    const rpcRegistry = {
        getSocketIdForMethod() {
            return owner()
        }
    } as unknown as RpcRegistry

    return {
        gateway: new RpcGateway(io, rpcRegistry),
        timeouts,
        calls
    }
}

describe('DSH recovery readiness', () => {
    const row = { sessionId: 's', namespace: 'ns', actionId: 'a', generation: 7 }
    const expected = { hostPid: 21, hostStartMarker: 'new', dshSessionId: 'native' }
    const proof = { ...row, ...expected, ready: true }

    it('only accepts the same wrapper and native session for this probe', async () => {
        const { gateway, calls } = createGateway(() => proof)
        expect(await gateway.probeRecoverySession(row, expected)).toBe('native_ready')
        expect(calls.map(c => c.method)).toEqual([`s:${RPC_METHODS.Ping}`, `s:${RPC_METHODS.ProbeDshResume}`])
        expect(JSON.parse(calls[1]!.params)).toEqual({ actionId: 'a', generation: 7 })
        for (const mismatch of [
            { hostPid: 42 }, { hostStartMarker: 'old' }, { sessionId: 'other' }, { dshSessionId: 'other' },
            { generation: 6 }, { actionId: 'other' }, { ready: false }
        ]) {
            const bad = createGateway(() => ({ ...proof, ...mismatch }))
            expect(await bad.gateway.probeRecoverySession(row, expected)).toBe(false)
        }
    })

    it('discards a reply when the socket changes during native verification', async () => {
        let owner = 'first'
        const { gateway } = createGateway(() => { owner = 'next'; return proof }, () => owner)
        expect(await gateway.probeRecoverySession(row, expected)).toBe(false)
    })
})

describe('RpcGateway RPC timeouts', () => {
    it('allows Codex startup and preflight to finish before the outer RPC expires', async () => {
        const { gateway, timeouts } = createGateway()
        await gateway.spawnSession('machine-1', 'C:\\workspace', 'codex')
        await gateway.spawnSession('machine-1', 'C:\\workspace', 'claude')
        expect(timeouts).toEqual([60_000, 30_000])
    })

    it('uses the archive stop budget without putting timeout options on the wire', async () => {
        const { gateway, timeouts, calls } = createGateway()
        expect(await gateway.stopRunnerSession('machine-1', 'session-1', { timeoutMs: 75_000 })).toBe('already_gone')
        expect(timeouts).toEqual([75_000])
        expect(JSON.parse(calls[0].params)).toEqual({ sessionId: 'session-1' })
    })

    it('retains the normal stop timeout for unrelated callers', async () => {
        const { gateway, timeouts } = createGateway()
        await gateway.stopRunnerSession('machine-1', 'session-1')
        expect(timeouts).toEqual([30_000])
    })
    it('uses the default RPC timeout for regular machine RPCs', async () => {
        const { gateway, timeouts } = createGateway()

        await gateway.listMachineDirectory('machine-1', 'C:\\workspace')

        expect(timeouts).toEqual([30_000])
    })

    it('uses an extended RPC timeout when listing Codex models', async () => {
        const { gateway, timeouts } = createGateway()

        await gateway.listCodexModelsForMachine('machine-1')

        expect(timeouts).toEqual([120_000])
    })

    it('uses the session RPC for explicit Codex fallback discovery', async () => {
        const { gateway, calls, timeouts } = createGateway()

        await gateway.listCodexModelsForSession('session-1')

        expect(calls.map((call) => call.method)).toEqual(['session-1:listCodexModels'])
        expect(timeouts).toEqual([120_000])
    })

    it('uses an extended RPC timeout when listing Cursor models for a machine', async () => {
        const { gateway, timeouts } = createGateway()

        await gateway.listCursorModelsForMachine('machine-1')

        expect(timeouts).toEqual([120_000])
    })

    it('uses an extended RPC timeout when listing Copilot models', async () => {
        const { gateway, timeouts } = createGateway()

        await gateway.listCopilotModelsForCwd('machine-1', '/workspace')
        await gateway.listCopilotModelsForSession('session-1')

        expect(timeouts).toEqual([120_000, 120_000])
    })

    it('forwards the recorded session owner home to the Cursor store probe', async () => {
        const { gateway, calls } = createGateway()

        await gateway.getCursorChatStoreStatus(
            'machine-1',
            '/workspace/project',
            'cursor-session',
            '/home/recorded-owner'
        )

        expect(calls).toEqual([{
            method: 'machine-1:cursor-chat-store-status',
            params: JSON.stringify({
                workspacePath: '/workspace/project',
                cursorSessionId: 'cursor-session',
                homeDir: '/home/recorded-owner'
            })
        }])
    })

    it('uses machine-scoped RPCs for workspace file operations', async () => {
        const { gateway, calls } = createGateway()

        await gateway.readWorkspaceFile('machine-1', { cwd: '/workspace/project', path: 'src/index.ts' })
        await gateway.listWorkspaceDirectory('machine-1', { cwd: '/workspace/project', path: 'src' })
        await gateway.statWorkspaceFiles('machine-1', { cwd: '/workspace/project', paths: ['src/index.ts'] })
        await gateway.getWorkspaceGitStatus('machine-1', { cwd: '/workspace/project' })
        await gateway.getWorkspaceGitDiffNumstat('machine-1', { cwd: '/workspace/project', staged: true })
        await gateway.getWorkspaceGitDiffFile('machine-1', {
            cwd: '/workspace/project',
            filePath: 'src/index.ts',
            staged: false
        })
        await gateway.runWorkspaceRipgrep('machine-1', {
            args: ['--files'],
            cwd: '/workspace/project',
            fileSearch: { query: '*.ts', limit: 20 }
        })

        expect(calls.map((call) => call.method)).toEqual([
            'machine-1:workspace-read-file',
            'machine-1:workspace-list-directory',
            'machine-1:workspace-stat-files',
            'machine-1:workspace-git-status',
            'machine-1:workspace-git-diff-numstat',
            'machine-1:workspace-git-diff-file',
            'machine-1:workspace-ripgrep'
        ])
        expect(JSON.parse(calls[0].params)).toEqual({
            cwd: '/workspace/project',
            path: 'src/index.ts'
        })
        expect(JSON.parse(calls[5].params)).toEqual({
            cwd: '/workspace/project',
            filePath: 'src/index.ts',
            staged: false
        })
    })
})

// tiann/hapi#916: rpcCall throws a typed `RpcTargetMissingError` when the
// target CLI is unreachable, so syncEngine.archiveSession can narrow on it
// and treat the kill as a benign no-op.
describe('RpcGateway no-target diagnostics (tiann/hapi#916)', () => {
    it('targets an older process alias while the generic session method belongs to a newer wrapper', async () => {
        const registry = new RpcRegistry()
        const calls: string[] = []
        const fixture = (id: string, pid: number) => ({ id, timeout: () => ({ emitWithAck: async (_event: string, request: { params: string }) => {
            calls.push(id)
            const params = JSON.parse(request.params)
            return JSON.stringify({ success: true, pid, machineId: params.expectedMachineId,
                processStartMarker: params.expectedProcessStartMarker, preparationLease: params.preparationLease })
        } }) })
        const old = fixture('old', 42)
        const newer = fixture('new', 43)
        registry.register(old as unknown as Socket, `session-1:${RPC_METHODS.KillSession}`)
        registry.register(newer as unknown as Socket, `session-1:${RPC_METHODS.KillSession}`)
        registry.register(old as unknown as Socket, `session-1:${getSessionStopPreparationMethod('machine-1', 42)}`)
        registry.register(newer as unknown as Socket, `session-1:${getSessionStopPreparationMethod('machine-1', 43)}`)
        const sockets = new Map([['old', old], ['new', newer]])
        const gateway = new RpcGateway({ of: () => ({ sockets }) } as unknown as Server, registry)
        const options = { prepareOnly: true, expectedMachineId: 'machine-1', expectedPid: 42, expectedProcessStartMarker: 'old-generation' }
        expect((await gateway.killSession('session-1', options)).pid).toBe(42)
        registry.unregisterAll(newer as unknown as Socket)
        sockets.delete('new')
        expect((await gateway.killSession('session-1', options)).pid).toBe(42)
        expect(calls).toEqual(['old', 'old'])
    })

    it('does not fall back to the newer generic wrapper when an older process alias is unavailable', async () => {
        const registry = new RpcRegistry()
        const newer = { id: 'new' } as Socket
        registry.register(newer, `session-1:${RPC_METHODS.KillSession}`)
        const gateway = new RpcGateway({ of: () => { throw new Error('must not call generic socket') } } as unknown as Server, registry)
        await expect(gateway.killSession('session-1', { prepareOnly: true, expectedMachineId: 'machine-1',
            expectedPid: 42, expectedProcessStartMarker: 'old-generation' })).rejects.toBeInstanceOf(RpcTargetMissingError)
    })

    it('rejects a KillSession error envelope instead of allowing runner force termination', async () => {
        const io = { of: () => ({ sockets: { get: () => ({ timeout: () => ({
            emitWithAck: async () => JSON.stringify({ error: 'publication drain failed' })
        }) }) } }) } as unknown as Server
        const registry = { getSocketIdForMethod: () => 'socket-1' } as unknown as RpcRegistry
        await expect(new RpcGateway(io, registry).killSession('session-1')).rejects.toThrow('publication drain failed')
    })

    it('throws RpcTargetMissingError(handler-not-registered) when no socket is registered for the method', async () => {
        const io = {
            of() {
                return {
                    sockets: {
                        get() { return undefined }
                    }
                }
            }
        } as unknown as Server
        const rpcRegistry = {
            getSocketIdForMethod() { return undefined }
        } as unknown as RpcRegistry
        const gateway = new RpcGateway(io, rpcRegistry)

        const error = await gateway.killSession('session-1').catch((e: unknown) => e)
        expect(error).toBeInstanceOf(RpcTargetMissingError)
        expect((error as RpcTargetMissingError).code).toBe('handler-not-registered')
    })

    it('throws RpcTargetMissingError(socket-disconnected) when the socket id is registered but no socket exists', async () => {
        const io = {
            of() {
                return {
                    sockets: {
                        get() { return undefined }
                    }
                }
            }
        } as unknown as Server
        const rpcRegistry = {
            getSocketIdForMethod() { return 'socket-1' }
        } as unknown as RpcRegistry
        const gateway = new RpcGateway(io, rpcRegistry)

        const error = await gateway.killSession('session-1').catch((e: unknown) => e)
        expect(error).toBeInstanceOf(RpcTargetMissingError)
        expect((error as RpcTargetMissingError).code).toBe('socket-disconnected')
    })
})

// tiann/hapi#1735: a stale/canceled permission request answer must surface as
// a real error, not resolve as if it had been accepted.
describe('RpcGateway permission RPC error surfacing (tiann/hapi#1735)', () => {
    function createGatewayWithResponse(errorMessage: string) {
        const socket = {
            timeout() {
                return {
                    async emitWithAck() {
                        return JSON.stringify({ error: errorMessage })
                    }
                }
            }
        }
        const io = {
            of() {
                return { sockets: { get() { return socket } } }
            }
        } as unknown as Server
        const rpcRegistry = {
            getSocketIdForMethod() { return 'socket-1' }
        } as unknown as RpcRegistry
        return new RpcGateway(io, rpcRegistry)
    }

    it('throws PermissionRequestNotFoundError when the CLI reports no pending request for approve', async () => {
        const gateway = createGatewayWithResponse(PERMISSION_REQUEST_NOT_FOUND_MESSAGE)
        const error = await gateway.approvePermission('session-1', 'request-1').catch((e: unknown) => e)
        expect(error).toBeInstanceOf(PermissionRequestNotFoundError)
    })

    it('throws PermissionRequestNotFoundError when the CLI reports no pending request for deny', async () => {
        const gateway = createGatewayWithResponse(PERMISSION_REQUEST_NOT_FOUND_MESSAGE)
        const error = await gateway.denyPermission('session-1', 'request-1').catch((e: unknown) => e)
        expect(error).toBeInstanceOf(PermissionRequestNotFoundError)
    })

    it('propagates rejected replies without reporting a stale request', async () => {
        const message = 'Select an option offered by Cursor, or skip the question'
        const gateway = createGatewayWithResponse(message)
        await expect(gateway.approvePermission('session-1', 'request-1')).rejects.toThrow(message)
        await expect(gateway.denyPermission('session-1', 'request-1')).rejects.toThrow(message)
    })

    it('resolves normally when the CLI accepts the answer', async () => {
        const { gateway } = createGateway()
        await expect(gateway.approvePermission('session-1', 'request-1')).resolves.toBeUndefined()
    })
})

describe('RpcGateway preview boundary error surfacing', () => {
    it('surfaces a resolved CLI error envelope as a rejected preview', async () => {
        // RpcHandlerManager serializes a thrown handler error as a RESOLVED
        // {error} envelope; the preview must not mistake it for a cut.
        const socket = {
            timeout() {
                return {
                    async emitWithAck() {
                        return JSON.stringify({ error: 'Native history is ambiguous' })
                    }
                }
            }
        }
        const io = {
            of() {
                return { sockets: { get() { return socket } } }
            }
        } as unknown as Server
        const rpcRegistry = {
            getSocketIdForMethod() { return 'socket-1' }
        } as unknown as RpcRegistry
        const gateway = new RpcGateway(io, rpcRegistry)

        await expect(gateway.previewForkBoundary('session-1', { mode: 'current' }))
            .rejects.toThrow('Native history is ambiguous')
    })

    it('answers the boundary when the CLI reports success', async () => {
        const { gateway } = createGateway()
        await expect(gateway.previewForkBoundary('session-1', { mode: 'current' }))
            .resolves.toEqual({ nativeTurnId: 'turn-2', cutBeforeLocalId: 'u2' })
    })
})

// A machine's methods are registered by whichever socket says so. A call that names the
// namespace it is for is not sent to a socket that authenticated for another one.
describe('RpcGateway machine RPC namespace', () => {
    function gatewayWithRunner(socketNamespace: string) {
        const calls: Array<{ method: string; params: string }> = []
        const socket = {
            id: 'runner-socket',
            data: { namespace: socketNamespace },
            timeout() {
                return {
                    async emitWithAck(_event: string, payload: { method: string; params: string }) {
                        calls.push(payload)
                        return JSON.stringify({ status: 'stopped' })
                    }
                }
            }
        }
        const io = {
            of() {
                return {
                    sockets: {
                        get() { return socket }
                    }
                }
            }
        } as unknown as Server
        const registry = new RpcRegistry()
        registry.register(socket as unknown as Socket, 'machine-1:stop-session')
        return { gateway: new RpcGateway(io, registry), calls }
    }

    it('sends to a Runner that authenticated for the namespace the call names', async () => {
        const { gateway, calls } = gatewayWithRunner('tenant-a')
        expect(await gateway.stopRunnerSession('machine-1', 'session-1', { namespace: 'tenant-a' })).toBe('stopped')
        expect(calls).toHaveLength(1)
    })

    it('does not send to one that authenticated for another namespace', async () => {
        const { gateway, calls } = gatewayWithRunner('tenant-b')
        const error = await gateway.stopRunnerSession('machine-1', 'session-1', { namespace: 'tenant-a' }).catch((e: unknown) => e)
        expect(error).toBeInstanceOf(RpcTargetMissingError)
        expect((error as RpcTargetMissingError).code).toBe('foreign-namespace')
        expect(calls).toEqual([])
    })

    it('sends as before to a call that names no namespace', async () => {
        const { gateway, calls } = gatewayWithRunner('tenant-b')
        await gateway.stopRunnerSession('machine-1', 'session-1')
        expect(calls).toHaveLength(1)
    })
})

describe('RpcGateway with the model catalog', () => {
    // What the catalog says a session starts with: a gateway named, whether this machine holds its key, the models — never a key.
    const launch = {
        catalogRevision: 2,
        claude: { sourceId: 'src_aaaaaaaa', baseUrl: 'https://gw.example.com', env: { ANTHROPIC_MODEL: 'glm-5.4[1m]' }, keyHere: true },
    }

    it('starts a Claude Code or dsh session with what the catalog says, and with the model string the catalog names', async () => {
        const { gateway, calls } = createGateway()
        const planned: unknown[] = []
        gateway.setSpawnLaunchPlanner(async (context) => {
            planned.push(context)
            return { launch, model: 'glm-5.4[1m]', sourceId: 'src_aaaaaaaa', ownGateway: true }
        })

        await gateway.spawnSession('machine-1', '/workspace', 'claude', 'src_aaaaaaaa:glm-5.4[1m]', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'session-9')
        const payload = JSON.parse(calls[calls.length - 1]!.params) as { model?: string; launch?: unknown }
        expect(planned).toEqual([{ machineId: 'machine-1', agent: 'claude', model: 'src_aaaaaaaa:glm-5.4[1m]', sessionId: 'session-9' }])
        expect(payload.model).toBe('glm-5.4[1m]')
        expect(payload.launch).toEqual(launch)

        // Other agents are not the catalog's business.
        calls.length = 0
        await gateway.spawnSession('machine-1', '/workspace', 'codex')
        expect(JSON.parse(calls[calls.length - 1]!.params)).not.toHaveProperty('launch')
        expect(planned).toHaveLength(1)

        // A planner that cannot answer leaves the session as it would have been.
        gateway.setSpawnLaunchPlanner(async () => { throw new Error('catalog unavailable') })
        calls.length = 0
        await gateway.spawnSession('machine-1', '/workspace', 'dsh', '["deepseek-official","glm-5.3"]')
        const plain = JSON.parse(calls[calls.length - 1]!.params) as { model?: string; launch?: unknown }
        expect(plain.model).toBe('["deepseek-official","glm-5.3"]')
        expect(plain.launch).toBeUndefined()
    })

    it('does not start a new session on a model of the catalog it cannot run on just now: it answers model_unavailable with the reason, and sends nothing', async () => {
        const { gateway, calls } = createGateway()
        // A new session names a catalog model; the plan could not start on it (replaced, or a fixed-route model whose gateway is away).
        gateway.setSpawnLaunchPlanner(async () => ({ sourceId: 'src_aaaaaaaa', ownGateway: false, model: 'glm-5.4', fallback: { from: 'src_bbbbbbbb:qwen4-max', to: 'glm-5.4', reasonCode: 'machine-offline' } }))
        const replaced = await gateway.spawnSession('machine-1', '/workspace', 'claude', 'src_bbbbbbbb:qwen4-max')
        expect(replaced).toEqual({ type: 'error', code: 'model_unavailable', reasonCode: 'machine-offline', message: expect.stringContaining('machine-offline'), childStarted: false })

        gateway.setSpawnLaunchPlanner(async () => ({ sourceId: 'src_bbbbbbbb', ownGateway: false, targetUnavailable: { model: 'qwen4-max', reasonCode: 'machine-old-runner' } }))
        const away = await gateway.spawnSession('machine-1', '/workspace', 'claude', 'src_bbbbbbbb:qwen4-max')
        expect(away).toEqual({ type: 'error', code: 'model_unavailable', reasonCode: 'machine-old-runner', message: expect.stringContaining('machine-old-runner'), childStarted: false })
        expect(calls).toHaveLength(0)

        // Not a catalog value (a name Claude Code knows on the machine): replaced as before, not refused.
        gateway.setSpawnLaunchPlanner(async () => ({ sourceId: 'src_aaaaaaaa', ownGateway: true, model: 'glm-5.4', fallback: { from: 'made-up-model', to: 'glm-5.4', reasonCode: 'machine-offline' } }))
        await gateway.spawnSession('machine-1', '/workspace', 'claude', 'made-up-model')
        expect(calls).toHaveLength(1)
    })

    it('sends a launch plan with a session config change only when the caller has one', async () => {
        const { gateway, calls } = createGateway()
        await gateway.requestSessionConfig('session-1', { model: 'glm-5.4[1m]' })
        expect(JSON.parse(calls[calls.length - 1]!.params)).toEqual({ model: 'glm-5.4[1m]' })

        await gateway.requestSessionConfig('session-1', { model: 'glm-5.4[1m]' }, { launch, respawn: true })
        expect(JSON.parse(calls[calls.length - 1]!.params)).toEqual({ model: 'glm-5.4[1m]', launch, respawn: true })

        await gateway.requestSessionConfig('session-1', { effort: 'low' }, { respawn: true })
        expect(JSON.parse(calls[calls.length - 1]!.params)).toEqual({ effort: 'low', respawn: true })
    })

    it('reads a machine strictly, giving it a minute: the keyless answer of a runner of this build, else the answer of an earlier one', async () => {
        // A runner of this build says whether it read a key, never what it is.
        const current = {
            claude: { status: 'managed', baseUrl: 'https://gw.example.com', authEnvName: 'ANTHROPIC_AUTH_TOKEN', hasKey: true, seats: { ANTHROPIC_MODEL: 'glm-5.4[1m]' } },
            dsh: { status: 'unconfigured', baseUrl: null, hasKey: false, defaultModelId: null, models: [] },
        }
        // A runner of the previous build still sends the values; the gateway passes the answer on as it is, and the catalog keeps only whether there is a key.
        const earlier = {
            claude: { status: 'managed', baseUrl: 'https://gw.example.com', authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: 'fake-key-0001', seats: { ANTHROPIC_MODEL: 'glm-5.4[1m]' } },
            dsh: { status: 'unconfigured', baseUrl: null, apiKey: null, defaultModelId: null, models: [] },
        }
        const make = (reply: () => unknown) => {
            const timeouts: number[] = []
            const calls: Array<{ method: string; params: string }> = []
            const socket = {
                timeout(timeoutMs: number) {
                    timeouts.push(timeoutMs)
                    return { async emitWithAck(_event: string, payload: { method: string; params: string }) { calls.push(payload); return JSON.stringify(reply()) } }
                },
            }
            const io = { of: () => ({ sockets: { get: () => socket } }) } as unknown as Server
            const gateway = new RpcGateway(io, { getSocketIdForMethod: () => 'socket-1' } as unknown as RpcRegistry)
            return { gateway, timeouts, calls }
        }

        const good = make(() => current)
        expect(JSON.parse(JSON.stringify(await good.gateway.collectModelSetup('machine-1')))).toEqual(current)
        expect(good.calls[0]).toEqual({ method: 'machine-1:collect-model-setup', params: '{}' })
        expect(good.timeouts[0]).toBe(60_000)
        // Asked for the keyless shape, the request goes out as it was given.
        const shaped = make(() => current)
        await shaped.gateway.collectModelSetup('machine-1', { shape: 2 })
        expect(JSON.parse(shaped.calls[0]!.params)).toEqual({ shape: 2 })
        expect(shaped.timeouts[0]).toBe(60_000)

        // An answer of an earlier build is read as it is.
        const old = make(() => earlier)
        expect(JSON.parse(JSON.stringify(await old.gateway.collectModelSetup('machine-1')))).toEqual(earlier)

        // An answer that carries more than the contract says is refused, not passed on, whichever shape it claims.
        const extra = make(() => ({ ...current, extra: true }))
        await expect(extra.gateway.collectModelSetup('machine-1')).rejects.toThrow()
        const stray = make(() => ({ ...current, claude: { ...current.claude, token: 'x' } }))
        await expect(stray.gateway.collectModelSetup('machine-1')).rejects.toThrow()
        const mixed = make(() => ({ ...current, claude: { ...current.claude, apiKey: 'x' } }))
        await expect(mixed.gateway.collectModelSetup('machine-1')).rejects.toThrow()
        const both = make(() => ({ ...earlier, claude: { ...earlier.claude, hasKey: true } }))
        await expect(both.gateway.collectModelSetup('machine-1')).rejects.toThrow()

        // A probe names the gateways and how to ask them; the key stays on the machine that tries them.
        const request = { sources: [{ id: 'src_aaaaaaaa', baseUrl: 'https://gw.example.com', protocol: 'openai-responses' as const, probeModel: 'gpt-x' }] }
        const probes = make(() => ({ results: [{ id: 'src_aaaaaaaa', claude: { state: 'reachable', reasonCode: 'ok' }, dsh: { state: 'skipped', reasonCode: 'no-key' } }] }))
        expect((await probes.gateway.probeModelSources('machine-1', request)).results[0]?.claude.state).toBe('reachable')
        expect(JSON.parse(probes.calls[0]!.params)).toEqual(request)
        expect(JSON.stringify(request)).not.toContain('Key')
        expect(probes.timeouts[0]).toBe(60_000)
    })
})

describe('RpcGateway OPT-15: lightweight ping watchdog, cancellation propagation & timeout tiers', () => {
    it('tiers timeouts across control ops (10s), large transfers (60s), and model list discovery (60s)', async () => {
        const { gateway, timeouts } = createGateway()
        await gateway.approvePermission('session-1', 'req-1')
        await gateway.denyPermission('session-1', 'req-2')
        await gateway.abortSession('session-1')
        await gateway.switchSession('session-1', 'remote')
        await gateway.readGeneratedImage('session-1', 'img-1')
        await gateway.uploadFile('session-1', 'a.png', 'base64', 'image/png')
        await gateway.listOpencodeModelsForSession('session-1')
        await gateway.listGrokModelsForSession('session-1')

        expect(timeouts).toEqual([10_000, 10_000, 10_000, 10_000, 60_000, 60_000, 60_000, 60_000])
    })

    it('probes session and machine sockets with lightweight :ping first and disconnects wedged session sockets', async () => {
        const probedMethods: string[] = []
        let disconnected = 0
        const socket = {
            id: 'session-socket',
            connected: true,
            disconnect(close?: boolean) {
                if (close) disconnected += 1
            },
            timeout(timeoutMs: number) {
                return {
                    async emitWithAck(_event: string, payload: { method: string; params: string }) {
                        probedMethods.push(payload.method)
                        if (payload.method.endsWith(':ping')) {
                            // Simulate probe hanging past probeTimeoutMs
                            await new Promise((resolve) => setTimeout(resolve, timeoutMs + 20))
                            throw new Error('operation has timed out')
                        }
                        throw new Error('operation has timed out')
                    }
                }
            }
        }
        const registry = new RpcRegistry()
        registry.register(socket as unknown as Socket, `session-1:${RPC_METHODS.Ping}`)
        registry.register(socket as unknown as Socket, `session-1:${RPC_METHODS.ReadGeneratedImage}`)
        const io = { of: () => ({ sockets: new Map([['session-socket', socket]]) }) } as unknown as Server
        const gateway = new RpcGateway(io, registry, { probeTimeoutMs: 30, probeCooldownMs: 0 })

        await expect(gateway.readGeneratedImage('session-1', 'img-1')).rejects.toBeInstanceOf(RpcTimeoutError)
        await new Promise((resolve) => setTimeout(resolve, 80))

        expect(probedMethods).toEqual(['session-1:readGeneratedImage', 'session-1:ping'])
        expect(disconnected).toBe(1)
    })

    it('prefers :ping over :agent-availability on machine sockets and falls back to :agent-availability for legacy runners', async () => {
        const makeWatchdogTest = (registerPing: boolean) => {
            const probed: string[] = []
            const socket = {
                id: 'runner-socket',
                connected: true,
                disconnect() {},
                timeout() {
                    return {
                        async emitWithAck(_event: string, payload: { method: string }) {
                            probed.push(payload.method)
                            if (payload.method.endsWith(':ping') || payload.method.endsWith(':agent-availability')) {
                                return JSON.stringify({ ok: true })
                            }
                            throw new Error('operation has timed out')
                        }
                    }
                }
            }
            const registry = new RpcRegistry()
            if (registerPing) registry.register(socket as unknown as Socket, `machine-1:${RPC_METHODS.Ping}`)
            registry.register(socket as unknown as Socket, `machine-1:${RPC_METHODS.AgentAvailability}`)
            registry.register(socket as unknown as Socket, `machine-1:${RPC_METHODS.ListMachineDirectory}`)
            const io = { of: () => ({ sockets: new Map([['runner-socket', socket]]) }) } as unknown as Server
            return { gateway: new RpcGateway(io, registry, { probeTimeoutMs: 50, probeCooldownMs: 0 }), probed }
        }

        const modern = makeWatchdogTest(true)
        await expect(modern.gateway.listMachineDirectory('machine-1', '/tmp')).rejects.toBeInstanceOf(RpcTimeoutError)
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(modern.probed).toEqual(['machine-1:list-directory', 'machine-1:ping'])

        const legacy = makeWatchdogTest(false)
        await expect(legacy.gateway.listMachineDirectory('machine-1', '/tmp')).rejects.toBeInstanceOf(RpcTimeoutError)
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(legacy.probed).toEqual(['machine-1:list-directory', 'machine-1:agent-availability'])
    })

    it('propagates AbortSignal cancellation by rejecting early and emitting rpc-cancel with callId', async () => {
        const emitted: Array<{ event: string; payload: unknown }> = []
        let capturedCallId: string | undefined
        const socket = {
            id: 'session-socket',
            emit(event: string, payload: unknown) {
                emitted.push({ event, payload })
            },
            timeout() {
                return {
                    emitWithAck(_event: string, payload: { method: string; params: string; callId?: string }) {
                        capturedCallId = payload.callId
                        return new Promise(() => {})
                    }
                }
            }
        }
        const registry = new RpcRegistry()
        registry.register(socket as unknown as Socket, `session-1:${RPC_METHODS.ReadGeneratedImage}`)
        const io = { of: () => ({ sockets: new Map([['session-socket', socket]]) }) } as unknown as Server
        const gateway = new RpcGateway(io, registry)

        const ac = new AbortController()
        const pending = gateway.readGeneratedImage('session-1', 'img-1', { signal: ac.signal })
        ac.abort()
        await expect(pending).rejects.toBeInstanceOf(RpcCancelledError)
        expect(typeof capturedCallId).toBe('string')
        expect(emitted).toEqual([{ event: 'rpc-cancel', payload: { callId: capturedCallId } }])

        // Pre-aborted signal fails immediately without touching the socket.
        const preAborted = new AbortController()
        preAborted.abort()
        emitted.length = 0
        await expect(gateway.readGeneratedImage('session-1', 'img-2', { signal: preAborted.signal })).rejects.toBeInstanceOf(RpcCancelledError)
        expect(emitted).toEqual([])
    })
})
