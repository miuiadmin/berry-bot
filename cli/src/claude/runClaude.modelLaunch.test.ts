import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { spawnSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { RPC_METHODS } from '@berry/protocol/rpcMethods'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import { configuration } from '@/configuration'
import { BERRY_HUB_ENTRY_ENV, BERRY_MODEL_LAUNCH_ENV, BERRY_MODEL_LAUNCH_VIA_STDIN_ENV } from '@/agentModelConfig/sessionLaunch'
import { BERRY_HUB_ENTRIES_ENV } from '@/agentModelConfig/launchResolution'
import { SessionModelProxy, type SessionModelProxyOptions } from '@/agentModelConfig/sessionProxy'
import { generateHookSettingsFile, rewriteHookSettingsEnv } from '@/modules/common/hooks/generateHookSettings'
import { runClaude } from './runClaude'
import { Session } from './session'
import { buildSessionMetadata } from '@/agent/sessionFactory'
import type { Metadata } from '@/api/types'
import type { EnhancedMode } from './loop'

const harness = vi.hoisted(() => {
    const rpcHandlers = new Map<string, (payload: unknown) => Promise<unknown>>()
    let userMessageHandler: ((message: unknown, localId?: string) => void) | null = null
    const generatedCalls: Array<{ options: Record<string, unknown>; path: string }> = []
    /** What each start handed the bootstrap: the first metadata a session is reported with is built from it. */
    const bootstrapOptions: Array<Record<string, unknown>> = []
    const metadataWrites: unknown[] = []
    // Mirrors ApiSessionClient.updateMetadata: mutators run in order against the local metadata.
    const state = { metadata: {} as Record<string, unknown> }
    const sessionStub: any = {
        rpcHandlerManager: {
            registerHandler: (method: string, handler: (payload: unknown) => Promise<unknown>) => {
                rpcHandlers.set(method, handler)
            }
        },
        updateMetadata: (mutator: (metadata: Record<string, unknown>) => Record<string, unknown>) => {
            state.metadata = mutator(structuredClone(state.metadata)) ?? state.metadata
            metadataWrites.push(structuredClone(state.metadata))
        },
        updateAgentState: () => {},
        getMetadata: () => state.metadata,
        flushMetadata: async () => true,
        refreshMetadata: async () => true,
        onReconnect: () => {},
        onMetadataApplied: () => {},
        keepAlive: () => {},
        sendSessionEvent: () => {},
        sendAgentMessage: () => {},
        sendClaudeSessionMessage: () => {},
        sendSessionDeath: () => {},
        flush: async () => true,
        close: async () => {},
        emitMessagesConsumed: () => {},
        notePendingHubPromptEcho: () => {},
        discardPendingHubPromptEcho: () => {},
        discardPendingHubPromptEchoText: () => {},
        onUserMessage: (handler: (message: unknown, localId?: string) => void) => {
            userMessageHandler = handler
        },
        onCancelQueuedMessage: () => {},
    }
    return {
        rpcHandlers,
        sessionStub,
        state,
        metadataWrites,
        bootstrapOptions,
        getUserMessageHandler: () => userMessageHandler,
        resetUserMessageHandler: () => { userMessageHandler = null },
        generatedCalls,
        loopOpts: [] as any[],
        runError: null as unknown,
    }
})

// The wrapper tells the runner on its standard error once it has read its plan; in these tests nobody listens.
vi.mock('@/agentModelConfig/sessionLaunch', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/agentModelConfig/sessionLaunch')>()
    return {
        ...actual,
        readSessionLaunch: (source: Parameters<typeof actual.readSessionLaunch>[0] = {}) => actual.readSessionLaunch({ ...source, planRead: () => undefined }),
    }
})

vi.mock('@/agent/sessionFactory', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/agent/sessionFactory')>()
    return {
        ...actual,
        bootstrapSession: async (options: Record<string, unknown>) => {
            harness.bootstrapOptions.push(options)
            return { api: {}, session: harness.sessionStub, sessionInfo: { id: 'berry-bot-claude-launch-test', metadata: {} } }
        },
        bootstrapExistingSession: async (options: Record<string, unknown>) => {
            harness.bootstrapOptions.push(options)
            return { api: {}, session: harness.sessionStub, sessionInfo: { id: 'berry-bot-claude-launch-test', metadata: {} } }
        },
    }
})

vi.mock('@/claude/loop', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/claude/loop')>()
    return {
        ...actual,
        // The real loop runs for the session's lifetime, and letting it return
        // makes runClaude's cleanup call process.exit(); the test drives the
        // handlers directly instead.
        loop: async (opts: any) => {
            harness.loopOpts.push(opts)
            await new Promise<void>(() => {})
        },
    }
})

vi.mock('@/claude/utils/startHappyServer', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/claude/utils/startHappyServer')>()
    return {
        ...actual,
        startHappyServer: async () => ({ url: 'http://127.0.0.1:4999', toolNames: [], stop: async () => {} }),
        toClaudeAllowedBerryMcpTools: (names: string[]) => names,
    }
})

vi.mock('@/claude/utils/startHookServer', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/claude/utils/startHookServer')>()
    return {
        ...actual,
        startHookServer: async () => ({ port: 4998, token: 'hook-tok', stop: async () => {} }),
    }
})

vi.mock('@/claude/sdk/metadataExtractor', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/claude/sdk/metadataExtractor')>()
    return {
        ...actual,
        extractSDKMetadata: async () => ({ slashCommands: undefined }),
    }
})

vi.mock('./sdk/utils', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./sdk/utils')>()
    return {
        ...actual,
        getDefaultClaudeCodePath: () => '/nonexistent/claude',
    }
})

vi.mock('@/modules/common/hooks/generateHookSettings', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/modules/common/hooks/generateHookSettings')>()
    return {
        ...actual,
        generateHookSettingsFile: (port: number, token: string, options: any) => {
            const path = actual.generateHookSettingsFile(port, token, options)
            harness.generatedCalls.push({ options, path })
            return path
        },
        rewriteHookSettingsEnv: vi.fn((filepath: string, env: Record<string, string>) => {
            actual.rewriteHookSettingsEnv(filepath, env)
        }),
    }
})

describe('runClaude model catalog launch plan', () => {
    const dirs: string[] = []
    let previousLoopCount = 0
    let previousConfigDir: string | undefined
    let previousHubEntry: string | undefined
    const originalStdin = Object.getOwnPropertyDescriptor(process, 'stdin')
    /** What the runner starts a wrapper with: the mark in the environment, and the plan on its standard input, then the end of it. */
    const stubStdin = (chunks: string[]) => {
        process.env[BERRY_MODEL_LAUNCH_VIA_STDIN_ENV] = '1'
        Object.defineProperty(process, 'stdin', { value: Readable.from(chunks), writable: true, configurable: true })
    }

    beforeEach(() => {
        harness.rpcHandlers.clear()
        harness.resetUserMessageHandler()
        harness.generatedCalls.length = 0
        harness.metadataWrites.length = 0
        // What bootstrap hands over for a runner-started session (sessionFactory).
        harness.state.metadata = { capabilities: { terminal: true }, flavor: 'claude' }
        previousLoopCount = harness.loopOpts.length
        harness.runError = null
        delete process.env[BERRY_MODEL_LAUNCH_ENV]
        previousConfigDir = process.env.CLAUDE_CONFIG_DIR
        previousHubEntry = process.env[BERRY_HUB_ENTRY_ENV]
        vi.mocked(rewriteHookSettingsEnv).mockClear()
    })

    afterEach(async () => {
        Object.defineProperty(process, 'stdin', originalStdin!)
        delete process.env[BERRY_MODEL_LAUNCH_VIA_STDIN_ENV]
        delete process.env[BERRY_HUB_ENTRY_ENV]
        delete process.env[BERRY_HUB_ENTRIES_ENV]
        if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
        if (previousHubEntry === undefined) delete process.env[BERRY_HUB_ENTRY_ENV]
        else process.env[BERRY_HUB_ENTRY_ENV] = previousHubEntry
        while (dirs.length > 0) {
            rmSync(dirs.pop()!, { recursive: true, force: true })
        }
    })

    /** Starts runClaude and waits until this instance reached the loop (identified by a fresh loop opts object). */
    async function startWrapper(options: NonNullable<Parameters<typeof runClaude>[0]>) {
        const runPromise = runClaude(options)
        runPromise.catch((error) => { harness.runError = error })
        await vi.waitFor(() => {
            if (harness.runError) throw harness.runError
            expect(harness.loopOpts.length).toBeGreaterThan(previousLoopCount)
            // The session-wide RPC handlers of THIS run are registered after the hook files exist.
            expect(harness.rpcHandlers.get(RPC_METHODS.SetSessionConfig)).toBeDefined()
        }, { timeout: 10_000, interval: 25 })
        const loopOpts = harness.loopOpts[harness.loopOpts.length - 1]

        // User messages stay deferred until the launcher reported a live
        // session (the mocked loop never does), so announce one and let the
        // catalog load settle.
        const liveSession = new Session({
            api: {} as never,
            client: harness.sessionStub,
            path: options.workingDirectory!,
            logPath: '/tmp/berry-bot-claude-launch-test.log',
            sessionId: null,
            claudeEnvVars: {},
            mcpServers: {},
            messageQueue: new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode)),
            onModeChange: () => {},
            allowedTools: [],
            mode: 'remote',
            startedBy: 'runner',
            startingMode: 'remote',
            hookSettingsPath: '/tmp/berry-bot-claude-launch-test-hooks.json',
            permissionMode: 'default'
        })
        liveSession.stopKeepAlive()
        loopOpts.onSessionReady(liveSession)
        await vi.waitFor(() => {
            // The first message is handled synchronously once the pipeline is ready.
            harness.getUserMessageHandler()!({ content: { text: 'probe', attachments: [] } }, 'local-probe')
            expect(loopOpts.messageQueue.queue.length).toBeGreaterThan(0)
        }, { timeout: 5_000, interval: 10 })
        loopOpts.messageQueue.queue.length = 0
        return loopOpts
    }

    it('reads the plan from its standard input, writes env into both 0600 hook files, and rewrites + bumps launchRevision on set-session-config', async () => {
        const workDir = mkdtempSync(join(tmpdir(), 'berry-bot-claude-launch-'))
        dirs.push(workDir)
        stubStdin([JSON.stringify({
            catalogRevision: 1,
            claude: {
                sourceId: 'src_aaaaaaaa',
                env: {
                    ANTHROPIC_BASE_URL: 'https://gw-a.example.com',
                    ANTHROPIC_AUTH_TOKEN: 'sk-gw-a-secret',
                    ANTHROPIC_MODEL: 'glm-5.4[1m]',
                    UNALLOWED_KEY: 'must-be-filtered',
                },
            },
        })])

        const loopOpts = await startWrapper({
            workingDirectory: workDir,
            startedBy: 'runner',
            startingMode: 'remote',
            model: 'glm-5.4[1m]',
        })

        // Nothing of the plan is in the environment any child would inherit — nor the mark that told this wrapper to read it.
        expect(BERRY_MODEL_LAUNCH_ENV in process.env).toBe(false)
        expect(BERRY_MODEL_LAUNCH_VIA_STDIN_ENV in process.env).toBe(false)
        expect(JSON.stringify(process.env)).not.toContain('sk-gw-a-secret')

        // Both remote and local hook settings files point at the per-session loopback proxy
        // (mode 0600) and NEVER write the real gateway secret key to disk.
        expect(harness.generatedCalls).toHaveLength(2)
        const remotePath = harness.generatedCalls[0].path
        const localPath = harness.generatedCalls[1].path
        let proxyUrl = ''
        let proxyToken = ''
        for (const filepath of [remotePath, localPath]) {
            if (process.platform !== 'win32') {
                expect(statSync(filepath).mode & 0o777).toBe(0o600)
            }
            const raw = readFileSync(filepath, 'utf8')
            expect(raw).not.toContain('sk-gw-a-secret')
            expect(raw).not.toContain('must-be-filtered')
            const parsed = JSON.parse(raw)
            expect(parsed.hooks.SessionStart).toHaveLength(1)
            expect(parsed.env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/claude$/)
            expect(parsed.env.ANTHROPIC_AUTH_TOKEN).toMatch(/^berry-proxy-[a-f0-9]{48}$/)
            expect(parsed.env.ANTHROPIC_API_KEY).toBe('')
            expect(parsed.env.ANTHROPIC_MODEL).toBe('glm-5.4[1m]')
            proxyUrl = parsed.env.ANTHROPIC_BASE_URL
            proxyToken = parsed.env.ANTHROPIC_AUTH_TOKEN
        }

        // First user turn carries launchRevision: 1.
        harness.getUserMessageHandler()!({ content: { text: 'turn 1', attachments: [] } }, 'local-1')
        expect(loopOpts.messageQueue.queue[0].mode.launchRevision).toBe(1)

        // Switch gateway via set-session-config with the same model string.
        const setConfig = harness.rpcHandlers.get(RPC_METHODS.SetSessionConfig)!
        const rpcResult = await setConfig({
            model: 'glm-5.4[1m]',
            launch: {
                catalogRevision: 2,
                claude: {
                    sourceId: 'src_bbbbbbbb',
                    env: {
                        ANTHROPIC_BASE_URL: 'https://gw-b.example.com',
                        ANTHROPIC_API_KEY: 'sk-gw-b-secret',
                        ANTHROPIC_MODEL: 'glm-5.4[1m]',
                        CLAUDE_CODE_USE_BEDROCK: '',
                    },
                },
            },
            respawn: true,
        })

        // RPC response never echoes the secret key.
        expect(JSON.stringify(rpcResult)).not.toContain('sk-gw-b-secret')

        // Both hook settings files were atomically rewritten, still pointing at the same
        // per-session loopback proxy with zero real keys on disk and preserving blankers.
        expect(rewriteHookSettingsEnv).toHaveBeenCalledTimes(2)
        for (const filepath of [remotePath, localPath]) {
            const raw = readFileSync(filepath, 'utf8')
            expect(raw).not.toContain('sk-gw-b-secret')
            const parsed = JSON.parse(raw)
            expect(parsed.env).toEqual({
                ANTHROPIC_BASE_URL: proxyUrl,
                ANTHROPIC_AUTH_TOKEN: proxyToken,
                ANTHROPIC_API_KEY: '',
                ANTHROPIC_MODEL: 'glm-5.4[1m]',
                CLAUDE_CODE_USE_BEDROCK: '',
            })
        }

        // Next user turn carries launchRevision: 2, forcing a relaunch even though model stayed 'glm-5.4[1m]'.
        harness.getUserMessageHandler()!({ content: { text: 'turn 2', attachments: [] } }, 'local-2')
        expect(loopOpts.messageQueue.queue[1].mode.launchRevision).toBe(2)
    })

    it('keeps sessions started without a plan unchanged (no env block, no launchRevision)', async () => {
        const workDir = mkdtempSync(join(tmpdir(), 'berry-bot-claude-legacy-'))
        dirs.push(workDir)

        const loopOpts = await startWrapper({
            workingDirectory: workDir,
            startedBy: 'runner',
            startingMode: 'remote',
        })

        expect(harness.generatedCalls).toHaveLength(2)
        for (const call of harness.generatedCalls) {
            expect(call.options.env).toBeUndefined()
            expect(JSON.parse(readFileSync(call.path, 'utf8')).env).toBeUndefined()
        }

        harness.getUserMessageHandler()!({ content: { text: 'legacy turn', attachments: [] } }, 'local-legacy')
        expect(loopOpts.messageQueue.queue[0].mode).not.toHaveProperty('launchRevision')

        // A set-session-config without a launch plan changes nothing about the hook files.
        const setConfig = harness.rpcHandlers.get(RPC_METHODS.SetSessionConfig)!
        await setConfig({ model: 'opus' })
        expect(rewriteHookSettingsEnv).not.toHaveBeenCalled()
        harness.getUserMessageHandler()!({ content: { text: 'legacy turn 2', attachments: [] } }, 'local-legacy-2')
        expect(loopOpts.messageQueue.queue[1].mode).not.toHaveProperty('launchRevision')
    })

    it('advertises modelCatalogLaunch and modelRelay in the session capabilities before any turn when the runner started it, keeping the other flags', async () => {
        const workDir = mkdtempSync(join(tmpdir(), 'berry-bot-claude-cap-'))
        dirs.push(workDir)
        stubStdin([JSON.stringify({
            catalogRevision: 1,
            claude: { sourceId: 'src_aaaaaaaa', env: { ANTHROPIC_MODEL: 'made-up-model' } },
        })])

        await startWrapper({
            workingDirectory: workDir,
            startedBy: 'runner',
            startingMode: 'remote',
        })

        // The very first metadata write carries the flags, before the loop (and so
        // before the SetSessionConfig handler) exists.
        const first = harness.metadataWrites[0] as { capabilities: Record<string, unknown> }
        expect(first.capabilities.modelCatalogLaunch).toBe(true)
        expect(first.capabilities.modelRelay).toBe(true)
        expect(first.capabilities.terminal).toBe(true)

        // The later startup write (version probe -> conversationHistory) spreads
        // the existing capabilities instead of rebuilding them.
        const last = harness.state.metadata as { capabilities: Record<string, unknown> }
        expect(last.capabilities.modelCatalogLaunch).toBe(true)
        expect(last.capabilities.modelRelay).toBe(true)
        expect(last.capabilities.terminal).toBe(true)
        expect(last.capabilities.conversationHistory).toBeDefined()
    })

    it('the very first metadata it reports a session with already says whether it can take the hub\'s plan — by who started it — so that the hub never takes a wrapper of this build for one from before the catalog', async () => {
        // The hub reads the first report at once: a wrapper that said "here I am" and nothing about the two
        // flags yet looked like a wrapper from before the catalog, and a switch to another machine's gateway
        // was refused for good (session-started-before-catalog) a few milliseconds after the session opened.
        const fromRunner = mkdtempSync(join(tmpdir(), 'berry-bot-claude-first-report-'))
        dirs.push(fromRunner)
        harness.bootstrapOptions.length = 0
        await startWrapper({ workingDirectory: fromRunner, startedBy: 'runner', startingMode: 'remote' })
        expect(harness.bootstrapOptions).toHaveLength(1)
        const firstReport = buildSessionMetadata({
            flavor: 'claude',
            startedBy: 'runner',
            workingDirectory: fromRunner,
            machineId: 'machine-1',
            now: 1,
            metadataOverrides: harness.bootstrapOptions[0]!.metadataOverrides as Partial<Metadata> | undefined,
        })
        expect(firstReport.capabilities).toEqual({ terminal: true, modelCatalogLaunch: true, modelRelay: true })

        // Reopened by the runner: the same, on the first write too.
        harness.bootstrapOptions.length = 0
        await startWrapper({ workingDirectory: fromRunner, startedBy: 'runner', startingMode: 'remote', existingSessionId: 'berry-bot-claude-launch-test' })
        expect(harness.bootstrapOptions[0]!.metadataOverrides).toEqual({ capabilities: { modelCatalogLaunch: true, modelRelay: true } })

        // Started from a terminal (`berry-bot resume`): it cannot, from the first report.
        harness.bootstrapOptions.length = 0
        const fromTerminal = mkdtempSync(join(tmpdir(), 'berry-bot-claude-first-report-terminal-'))
        dirs.push(fromTerminal)
        await startWrapper({ workingDirectory: fromTerminal, startedBy: 'terminal', startingMode: 'remote' })
        expect(harness.bootstrapOptions[0]!.metadataOverrides).toEqual({ capabilities: { modelCatalogLaunch: false, modelRelay: false } })
    })

    describe('a model picked for a Claude session', () => {
        /** Starts runClaude and waits for its handlers, before any Claude Code is there (the launcher reports a live session later). */
        async function startBeforeClaudeCode(workDir: string, model?: string): Promise<{ loopOpts: any; announce: (spawnModel?: string) => Promise<Session> }> {
            const runPromise = runClaude({ workingDirectory: workDir, startedBy: 'runner', startingMode: 'remote', ...(model ? { model } : {}) })
            runPromise.catch((error) => { harness.runError = error })
            await vi.waitFor(() => {
                if (harness.runError) throw harness.runError
                expect(harness.loopOpts.length).toBeGreaterThan(previousLoopCount)
                expect(harness.rpcHandlers.get(RPC_METHODS.SetSessionConfig)).toBeDefined()
            }, { timeout: 10_000, interval: 25 })
            const loopOpts = harness.loopOpts[harness.loopOpts.length - 1]
            const announce = async (spawnModel?: string): Promise<Session> => {
                // What the launcher does when Claude Code is up: a session object carrying the model it was started with.
                const liveSession = new Session({
                    api: {} as never,
                    client: harness.sessionStub,
                    path: workDir,
                    logPath: '/tmp/berry-bot-claude-picked-model.log',
                    sessionId: null,
                    claudeEnvVars: {},
                    mcpServers: {},
                    messageQueue: new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode)),
                    onModeChange: () => {},
                    allowedTools: [],
                    mode: 'remote',
                    startedBy: 'runner',
                    startingMode: 'remote',
                    hookSettingsPath: '/tmp/berry-bot-claude-picked-model-hooks.json',
                    permissionMode: 'default',
                    ...(spawnModel !== undefined ? { model: spawnModel } : {}),
                })
                liveSession.stopKeepAlive()
                loopOpts.onSessionReady(liveSession)
                // User messages stay deferred until the pipeline is ready: prove it with a probe, then drop the probe.
                await vi.waitFor(() => {
                    harness.getUserMessageHandler()!({ content: { text: 'probe', attachments: [] } }, 'local-probe')
                    expect(loopOpts.messageQueue.queue.length).toBeGreaterThan(0)
                }, { timeout: 5_000, interval: 10 })
                loopOpts.messageQueue.queue.length = 0
                return liveSession
            }
            return { loopOpts, announce }
        }
        const turn = (text: string): Record<string, unknown> => {
            const push = vi.spyOn(MessageQueue2.prototype, 'push')
            try {
                harness.getUserMessageHandler()!({ content: { text, attachments: [] } }, `local-${text}`)
                return push.mock.calls[0]![1] as Record<string, unknown>
            } finally {
                push.mockRestore()
            }
        }

        it('picked before Claude Code was started stays for the turn after and the keepalive: what the session reports when it comes up does not replace it', async () => {
            // Create a session, pick a model, send the first turn: Claude Code starts on that turn.
            const workDir = mkdtempSync(join(tmpdir(), 'berry-bot-claude-picked-'))
            dirs.push(workDir)
            const { loopOpts, announce } = await startBeforeClaudeCode(workDir)
            const setConfig = harness.rpcHandlers.get(RPC_METHODS.SetSessionConfig)!
            await setConfig({ model: 'made-up-model-b' })
            // Claude Code comes up (on nothing in particular: no model was named at the spawn) and the session object says so.
            const liveSession = await announce()
            expect(liveSession.getModel()).toBe('made-up-model-b')
            expect(turn('first').model).toBe('made-up-model-b')
            expect(turn('second').model).toBe('made-up-model-b')
            expect(liveSession.getModel()).toBe('made-up-model-b')
            void loopOpts
        })

        it('picked after Claude Code was up is what the next turns run on', async () => {
            const workDir = mkdtempSync(join(tmpdir(), 'berry-bot-claude-picked-later-'))
            dirs.push(workDir)
            const { announce } = await startBeforeClaudeCode(workDir)
            const liveSession = await announce()
            const setConfig = harness.rpcHandlers.get(RPC_METHODS.SetSessionConfig)!
            await setConfig({ model: 'made-up-model-c' })
            expect(turn('first').model).toBe('made-up-model-c')
            expect(turn('second').model).toBe('made-up-model-c')
            expect(liveSession.getModel()).toBe('made-up-model-c')
        })

        it('a later pick is not replaced by the model named at the spawn when Claude Code comes up on it', async () => {
            const workDir = mkdtempSync(join(tmpdir(), 'berry-bot-claude-picked-over-spawn-'))
            dirs.push(workDir)
            const { announce } = await startBeforeClaudeCode(workDir, 'made-up-model-at-spawn')
            const setConfig = harness.rpcHandlers.get(RPC_METHODS.SetSessionConfig)!
            await setConfig({ model: 'made-up-model-d' })
            // Claude Code comes up on the spawn-time model — the session object is created with it.
            const liveSession = await announce('made-up-model-at-spawn')
            expect(turn('first').model).toBe('made-up-model-d')
            expect(turn('second').model).toBe('made-up-model-d')
            expect(liveSession.getModel()).toBe('made-up-model-d')
        })
    })

    it('without the runner\'s mark on its environment, a wrapper does not read its standard input: one started by the runner with a pipe that never ends there starts as before', async () => {
        // The mark is how the runner says the plan is on standard input. Without it — a wrapper started by
        // anything else, or a test — standard input is nobody's to read, however it is shaped. (The three
        // wrapper suites that start runClaude with startedBy 'runner' and never touch standard input rely on this.)
        const neverEnding = new PassThrough()
        neverEnding.write('{"catalogRevision": 3,')
        Object.defineProperty(process, 'stdin', { value: neverEnding, writable: true, configurable: true })
        expect(BERRY_MODEL_LAUNCH_VIA_STDIN_ENV in process.env).toBe(false)
        const workDir = mkdtempSync(join(tmpdir(), 'berry-bot-claude-nomark-'))
        dirs.push(workDir)

        const loopOpts = await startWrapper({ workingDirectory: workDir, startedBy: 'runner', startingMode: 'remote' })

        expect(harness.generatedCalls).toHaveLength(2)
        for (const call of harness.generatedCalls) expect(call.options.env).toBeUndefined()
        harness.getUserMessageHandler()!({ content: { text: 'turn', attachments: [] } }, 'local-1')
        expect(loopOpts.messageQueue.queue[0].mode).not.toHaveProperty('launchRevision')
        // Nothing was attached to the pipe and nothing consumed.
        expect(neverEnding.listenerCount('data')).toBe(0)
        expect(neverEnding.listenerCount('readable')).toBe(0)
        expect(neverEnding.destroyed).toBe(false)
    })

    it('a wrapper the runner started sweeps what killed wrappers left behind; one started from a terminal leaves them', async () => {
        // The runner state dir is the suite's own temporary home, shared by every test file of the run — and
        // every wrapper another file starts sweeps it. So this test keeps its own: what it leaves there is
        // removed by the wrapper it starts and by nobody else.
        const home = mkdtempSync(join(tmpdir(), 'berry-bot-claude-sweep-home-'))
        dirs.push(home)
        const originalHome = Object.getOwnPropertyDescriptor(configuration, 'happyHomeDir')
        Object.defineProperty(configuration, 'happyHomeDir', { value: home, writable: true, configurable: true })
        // What a wrapper that was killed leaves: its hook settings files, named with its pid.
        const gone = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid!
        const hooksDir = join(configuration.happyHomeDir, 'tmp', 'hooks')
        mkdirSync(hooksDir, { recursive: true })
        const hookFile = join(hooksDir, `session-hook-${gone}.json`)
        const localHookFile = join(hooksDir, `session-hook-local-${gone}.json`)
        writeFileSync(hookFile, '{}')
        writeFileSync(localHookFile, '{}')
        try {
            const fromTerminal = mkdtempSync(join(tmpdir(), 'berry-bot-claude-sweep-terminal-'))
            dirs.push(fromTerminal)
            await startWrapper({ workingDirectory: fromTerminal, startedBy: 'terminal', startingMode: 'remote' })
            // Long enough for a sweep that should not have been asked for to have finished.
            await new Promise((resolve) => setTimeout(resolve, 500))
            expect(existsSync(hookFile)).toBe(true)
            expect(existsSync(localHookFile)).toBe(true)

            const fromRunner = mkdtempSync(join(tmpdir(), 'berry-bot-claude-sweep-runner-'))
            dirs.push(fromRunner)
            await startWrapper({ workingDirectory: fromRunner, startedBy: 'runner', startingMode: 'remote' })
            await vi.waitFor(() => {
                expect(existsSync(hookFile)).toBe(false)
                expect(existsSync(localHookFile)).toBe(false)
            }, { timeout: 5_000 })
        } finally {
            Object.defineProperty(configuration, 'happyHomeDir', originalHome!)
        }
    })

    it('a wrapper the runner started says it can take the hub\'s plan even when none came at the start (the hub may send one later); one started from a terminal says it cannot — and what the hub row remembers is replaced', async () => {
        // A runner-started session does not always get a plan at the start (the catalog is off for this machine, the plan could not be resolved, Claude's env is empty).
        // Its wrapper still takes one the hub pushes later, and must keep the right to be switched.
        harness.state.metadata = { capabilities: { terminal: true, modelCatalogLaunch: false, modelRelay: false }, flavor: 'claude' }
        const fromRunner = mkdtempSync(join(tmpdir(), 'berry-bot-claude-noplan-'))
        dirs.push(fromRunner)
        await startWrapper({ workingDirectory: fromRunner, startedBy: 'runner', startingMode: 'remote' })
        // A terminal's wrapper (`berry-bot resume`) has no plan and never will: it runs on what the machine has.
        harness.state.metadata = { capabilities: { terminal: true, modelCatalogLaunch: true, modelRelay: true }, flavor: 'claude' }
        const fromTerminal = mkdtempSync(join(tmpdir(), 'berry-bot-claude-terminal-'))
        dirs.push(fromTerminal)
        await startWrapper({ workingDirectory: fromTerminal, startedBy: 'terminal', startingMode: 'remote' })

        // Each wrapper said it in its first metadata write; what was remembered is replaced, not left standing.
        const said = harness.metadataWrites
            .map((entry) => (entry as { capabilities?: Record<string, unknown> }).capabilities)
            .filter((capabilities) => capabilities?.modelRelay !== undefined)
        const [runnerSaid, terminalSaid] = [said[0]!, said.at(-1)!]
        expect(runnerSaid).toMatchObject({ modelCatalogLaunch: true, modelRelay: true, terminal: true })
        expect(terminalSaid).toMatchObject({ modelCatalogLaunch: false, modelRelay: false, terminal: true })
    })

    describe('a plan of this build (no key in it)', () => {
        const TOKEN = 'sess-token-0123456789abcdef'

        /** A port nobody listens on (a connection is refused at once), and a stand-in for the hub's entry that answers plainly and remembers each call. */
        async function hubEntries(): Promise<{ dead: string; live: string; seen: Array<{ path: string; auth?: string }>; close: () => Promise<void> }> {
            const refusal = createServer()
            await new Promise<void>((resolve) => refusal.listen(0, '127.0.0.1', () => resolve()))
            const dead = `http://127.0.0.1:${(refusal.address() as AddressInfo).port}`
            await new Promise<void>((resolve) => refusal.close(() => resolve()))
            const seen: Array<{ path: string; auth?: string }> = []
            const liveServer = createServer((req, res) => {
                req.on('data', () => {})
                req.on('end', () => {
                    seen.push({ path: req.url ?? '', auth: req.headers.authorization })
                    res.writeHead(200, { 'content-type': 'application/json' })
                    res.end('{}')
                })
            })
            await new Promise<void>((resolve) => liveServer.listen(0, '127.0.0.1', () => resolve()))
            const live = `http://127.0.0.1:${(liveServer.address() as AddressInfo).port}`
            return { dead, live, seen, close: () => new Promise<void>((resolve) => liveServer.close(() => resolve())) }
        }

        it('a session started without a plan, the runner on a fallback entry, that is switched later to a gateway of another machine: its calls go on to the next entry when the one they are built on cannot be connected to', async () => {
            // The runner named its entry and the whole table when it started this wrapper — with no plan to hand over.
            const entries = await hubEntries()
            process.env[BERRY_HUB_ENTRY_ENV] = entries.dead
            process.env[BERRY_HUB_ENTRIES_ENV] = JSON.stringify([entries.dead, entries.live])
            const proxies: SessionModelProxy[] = []
            const realStart = SessionModelProxy.start.bind(SessionModelProxy)
            const startSpy = vi.spyOn(SessionModelProxy, 'start').mockImplementation(async (options) => {
                const instance = await realStart(options)
                proxies.push(instance)
                return instance
            })
            try {
                const workDir = mkdtempSync(join(tmpdir(), 'berry-bot-claude-later-plan-'))
                dirs.push(workDir)
                await startWrapper({ workingDirectory: workDir, startedBy: 'runner', startingMode: 'remote' })
                // No plan came at the start: nothing is up yet.
                expect(proxies).toEqual([])

                // Later the hub's catalog is on, and the session is switched to a model on another machine's gateway: a plan with a relay.
                const setConfig = harness.rpcHandlers.get(RPC_METHODS.SetSessionConfig)!
                await setConfig({
                    model: 'made-up-model',
                    launch: {
                        catalogRevision: 2,
                        claude: { sourceId: 'src_bbbbbbbb', baseUrl: 'https://gw-b.example.com', env: { ANTHROPIC_API_KEY: '', ANTHROPIC_MODEL: 'made-up-model' }, keyHere: false },
                        relay: { token: TOKEN, sources: ['src_bbbbbbbb'] },
                    },
                })
                expect(proxies).toHaveLength(1)
                const proxy = proxies[0]!
                // Built on the entry the runner was on (it refuses just now), with the whole table to fall back on.
                expect(proxy.entriesSetAsideUntil()).toEqual(new Map())
                const response = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
                    body: '{"model":"made-up-model"}',
                })
                expect(response.status).toBe(200)
                expect(entries.seen).toEqual([{ path: '/cli/model-call/claude/src_bbbbbbbb/v1/messages', auth: `Bearer ${TOKEN}` }])
                expect([...proxy.entriesSetAsideUntil().keys()]).toEqual([entries.dead])
            } finally {
                startSpy.mockRestore()
                for (const proxy of proxies) await proxy.close()
                await entries.close()
            }
        })

        /** Starts the wrapper with `plan` on its standard input; returns what the session proxy was started with and what each hook settings file says. */
        async function startWithPlan(plan: unknown) {
            const workDir = mkdtempSync(join(tmpdir(), 'berry-bot-claude-launch-'))
            dirs.push(workDir)
            stubStdin([JSON.stringify(plan)])
            const startCalls: SessionModelProxyOptions[] = []
            const realStart = SessionModelProxy.start.bind(SessionModelProxy)
            const startSpy = vi.spyOn(SessionModelProxy, 'start').mockImplementation(async (options) => {
                startCalls.push(options ?? {})
                return await realStart(options)
            })
            try {
                await startWrapper({ workingDirectory: workDir, startedBy: 'runner', startingMode: 'remote', model: 'glm-5.4[1m]' })
            } finally {
                startSpy.mockRestore()
            }
            expect(BERRY_MODEL_LAUNCH_ENV in process.env).toBe(false)
            return {
                startCalls,
                hookFiles: harness.generatedCalls.map((call) => readFileSync(call.path, 'utf8')),
                hookEnvs: harness.generatedCalls.map((call) => (JSON.parse(readFileSync(call.path, 'utf8')).env ?? undefined) as Record<string, string> | undefined),
            }
        }

        it('a Claude gateway this machine holds the key for: the key is read from Claude Code\'s own settings here into the proxy\'s memory, and never written or given to a child', async () => {
            const configDir = mkdtempSync(join(tmpdir(), 'berry-bot-claude-config-'))
            dirs.push(configDir)
            writeFileSync(join(configDir, 'settings.json'), JSON.stringify({
                env: { ANTHROPIC_BASE_URL: 'https://gw-a.example.com', ANTHROPIC_AUTH_TOKEN: 'sk-read-on-this-machine' },
            }), { mode: 0o600 })
            process.env.CLAUDE_CONFIG_DIR = configDir

            const { startCalls, hookFiles, hookEnvs } = await startWithPlan({
                catalogRevision: 1,
                claude: {
                    sourceId: 'src_aaaaaaaa',
                    baseUrl: 'https://gw-a.example.com',
                    env: { ANTHROPIC_API_KEY: '', ANTHROPIC_MODEL: 'glm-5.4[1m]', CLAUDE_CODE_USE_BEDROCK: '' },
                    keyHere: true,
                },
            })

            // The proxy talks to the gateway itself, with this machine's key where Claude Code reads it.
            expect(startCalls).toHaveLength(1)
            expect(startCalls[0].claude).toEqual({ baseUrl: 'https://gw-a.example.com', authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: 'sk-read-on-this-machine' })
            // Without a table from the runner the proxy is given none.
            expect(startCalls[0]).not.toHaveProperty('hubEntries')
            // Claude Code gets the loopback proxy and its one-off token; the blank is kept. The key is in no file.
            expect(hookEnvs).toHaveLength(2)
            for (const env of hookEnvs) {
                expect(env).toMatchObject({ ANTHROPIC_AUTH_TOKEN: expect.stringMatching(/^berry-proxy-[a-f0-9]{48}$/), ANTHROPIC_API_KEY: '', ANTHROPIC_MODEL: 'glm-5.4[1m]', CLAUDE_CODE_USE_BEDROCK: '' })
                expect(env!.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/claude$/)
            }
            for (const file of hookFiles) expect(file).not.toContain('sk-read-on-this-machine')
            expect(JSON.stringify(process.env)).not.toContain('sk-read-on-this-machine')
        })

        it('a gateway whose key is elsewhere: the proxy talks to the hub\'s entry with the session token, which reaches neither the files nor the environment', async () => {
            process.env[BERRY_HUB_ENTRY_ENV] = 'https://hub.example.com/'
            process.env[BERRY_HUB_ENTRIES_ENV] = JSON.stringify(['https://hub.example.com', 'https://hub2.example.com'])

            const { startCalls, hookFiles, hookEnvs } = await startWithPlan({
                catalogRevision: 1,
                claude: {
                    sourceId: 'src_aaaaaaaa',
                    baseUrl: 'https://gw-a.example.com',
                    env: { ANTHROPIC_API_KEY: '', ANTHROPIC_MODEL: 'glm-5.4[1m]' },
                    keyHere: false,
                },
                relay: { token: TOKEN, sources: ['src_aaaaaaaa'] },
            })

            expect(startCalls).toHaveLength(1)
            expect(startCalls[0].claude).toEqual({ baseUrl: 'https://hub.example.com/cli/model-call/claude/src_aaaaaaaa', authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: TOKEN })
            // The proxy is given the hub's entries as the runner named them: the one this plan is built on first.
            expect(startCalls[0].hubEntries).toEqual(['https://hub.example.com', 'https://hub2.example.com'])
            for (const env of hookEnvs) {
                expect(env).toMatchObject({ ANTHROPIC_AUTH_TOKEN: expect.stringMatching(/^berry-proxy-[a-f0-9]{48}$/), ANTHROPIC_API_KEY: '', ANTHROPIC_MODEL: 'glm-5.4[1m]' })
            }
            for (const file of hookFiles) {
                expect(file).not.toContain(TOKEN)
                expect(file).not.toContain('hub.example.com')
            }
            expect(JSON.stringify(process.env)).not.toContain(TOKEN)
            // The entry is no secret and stays for the plans a model switch brings; the table was read once and is gone.
            expect(process.env[BERRY_HUB_ENTRY_ENV]).toBe('https://hub.example.com/')
            expect(BERRY_HUB_ENTRIES_ENV in process.env).toBe(false)
        })

        it('a second plan with another session token for the same gateway, sent by set-session-config: what the proxy sends on carries the new token, and the old one is used no more', async () => {
            // A stand-in for the hub's entry: it remembers the token each call carried.
            const seen: string[] = []
            const entry: Server = createServer((req, res) => {
                req.on('data', () => {})
                req.on('end', () => {
                    seen.push(req.headers.authorization ?? '')
                    res.writeHead(200, { 'content-type': 'application/json' })
                    res.end('{}')
                })
            })
            await new Promise<void>((resolve) => entry.listen(0, '127.0.0.1', () => resolve()))
            const entryUrl = `http://127.0.0.1:${(entry.address() as AddressInfo).port}`
            process.env[BERRY_HUB_ENTRY_ENV] = entryUrl
            const TOKEN_B = 'sess-token-bbbbbbbbbbbbbbbb'
            const plan = (token: string) => ({
                catalogRevision: 1,
                claude: { sourceId: 'src_aaaaaaaa', baseUrl: 'https://gw-a.example.com', env: { ANTHROPIC_API_KEY: '', ANTHROPIC_MODEL: 'glm-5.4[1m]' }, keyHere: false },
                relay: { token, sources: ['src_aaaaaaaa'] },
            })
            stubStdin([JSON.stringify(plan(TOKEN))])
            const proxies: SessionModelProxy[] = []
            const realStart = SessionModelProxy.start.bind(SessionModelProxy)
            const startSpy = vi.spyOn(SessionModelProxy, 'start').mockImplementation(async (options) => {
                const instance = await realStart(options)
                proxies.push(instance)
                return instance
            })
            try {
                await startWrapper({ workingDirectory: mkdtempSync(join(tmpdir(), 'berry-bot-claude-token-')), startedBy: 'runner', startingMode: 'remote', model: 'glm-5.4[1m]' })
                dirs.push(harness.generatedCalls[0].path.slice(0, harness.generatedCalls[0].path.lastIndexOf('/')))
                const proxy = proxies[0]!
                // What Claude Code sends: a call to the session's proxy, with the proxy's own token.
                const through = () => fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
                    body: '{"model":"glm-5.4[1m]"}',
                })
                expect((await through()).status).toBe(200)
                expect(seen).toEqual([`Bearer ${TOKEN}`])

                // The hub sends a second plan: same gateway, another session token (a renewed one).
                const setConfig = harness.rpcHandlers.get(RPC_METHODS.SetSessionConfig)!
                await setConfig({ launch: plan(TOKEN_B) })

                expect((await through()).status).toBe(200)
                expect((await through()).status).toBe(200)
                expect(seen).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN_B}`, `Bearer ${TOKEN_B}`])
            } finally {
                startSpy.mockRestore()
                for (const proxy of proxies) await proxy.close()
                await new Promise<void>((resolve) => entry.close(() => resolve()))
            }
        })

        it('a plan this machine cannot start as asked means no plan: the session runs on what the machine has, with no env block at all', async () => {
            const configDir = mkdtempSync(join(tmpdir(), 'berry-bot-claude-config-'))
            dirs.push(configDir)
            writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ env: {} }), { mode: 0o600 })
            process.env.CLAUDE_CONFIG_DIR = configDir

            const { startCalls, hookEnvs } = await startWithPlan({
                catalogRevision: 1,
                claude: { sourceId: 'src_aaaaaaaa', baseUrl: 'https://gw-a.example.com', env: { ANTHROPIC_MODEL: 'glm-5.4[1m]' }, keyHere: true },
            })

            expect(startCalls).toEqual([])
            expect(hookEnvs).toHaveLength(2)
            for (const env of hookEnvs) expect(env).toBeUndefined()
        })
    })
})
