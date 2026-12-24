import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@/api/types'

const {
    getSessionMock,
    getOrCreateSessionMock,
    getOrCreateMachineMock,
    sessionSyncClientMock,
    notifyRunnerSessionStartedMock,
    readSettingsMock,
    getProcessStartMarkerMock
} = vi.hoisted(() => ({
    getSessionMock: vi.fn(),
    getOrCreateSessionMock: vi.fn(),
    getOrCreateMachineMock: vi.fn(),
    sessionSyncClientMock: vi.fn(),
    notifyRunnerSessionStartedMock: vi.fn(async () => ({})),
    readSettingsMock: vi.fn(),
    getProcessStartMarkerMock: vi.fn<(pid: number) => string | null>(() => null)
}))

vi.mock('@/utils/process', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/utils/process')>()),
    getProcessStartMarker: getProcessStartMarkerMock
}))

vi.mock('@/api/api', () => ({
    ApiClient: {
        create: async () => ({
            getSession: getSessionMock,
            getOrCreateSession: getOrCreateSessionMock,
            getOrCreateMachine: getOrCreateMachineMock,
            sessionSyncClient: sessionSyncClientMock
        })
    }
}))

vi.mock('@/runner/controlClient', () => ({
    notifyRunnerSessionStarted: notifyRunnerSessionStartedMock,
    getInstalledCliMtimeMs: () => 1_700_000_000_000,
}))

vi.mock('@/persistence', () => ({
    readSettings: readSettingsMock
}))

vi.mock('@/configuration', () => ({
    configuration: {
        happyHomeDir: '/tmp/.berry-bot',
        logsDir: '/tmp/.berry-bot/logs',
        isRunnerProcess: false
    }
}))

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn()
    }
}))

import {
    BERRY_SESSION_ID_ENV,
    bootstrapExistingSession,
    bootstrapLazySession,
    bootstrapSession,
    buildMachineMetadata,
    buildSessionMetadata
} from './sessionFactory'

function createSession(): Session {
    return {
        id: 'berry-bot-session-1',
        namespace: 'default',
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: false,
        activeAt: 1,
        metadata: {
            path: '/tmp/project',
            host: 'localhost',
            machineId: 'machine-1',
            flavor: 'codex',
            codexSessionId: 'codex-thread-1'
        },
        metadataVersion: 1,
        agentState: { controlledByUser: false },
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 1,
        todos: [],
        model: null,
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        permissionMode: undefined,
        collaborationMode: undefined
    }
}

describe('bootstrapExistingSession', () => {
    beforeEach(() => {
        getSessionMock.mockReset()
        getOrCreateSessionMock.mockReset()
        getOrCreateMachineMock.mockReset()
        sessionSyncClientMock.mockReset()
        notifyRunnerSessionStartedMock.mockClear()
        readSettingsMock.mockReset()
        getProcessStartMarkerMock.mockClear()
        delete process.env[BERRY_SESSION_ID_ENV]
    })

    it.each([false, true])('refuses unsafe attached session bootstrap before creating a socket (diverged=%s)', async diverged => {
        const session = createSession();
        const codexRuntime = { kind: 'attached', bindingId: '11111111-1111-4111-8111-111111111111', state: 'detached' } as const;
        session.metadata = { ...session.metadata!, codexRuntime, conversationHistoryDiverged: diverged };
        getSessionMock.mockResolvedValue(session);
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' });
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' });
        await expect(bootstrapExistingSession({ sessionId: session.id, flavor: 'codex', workingDirectory: '/tmp/project',
            ...(diverged ? { metadataOverrides: { codexRuntime } } : {}) })).rejects.toThrow(diverged ? 'history changed' : 'berry-bot attach');
        expect(sessionSyncClientMock).not.toHaveBeenCalled();
    });

    it('refuses local Codex resume of a CLI-archived source with a pending fork before creating a socket or changing metadata', async () => {
        const session = createSession()
        session.metadata = { ...session.metadata!, lifecycleState: 'archived', archivedBy: 'cli',
            codexArchivedFork: { operationId: '11111111-1111-4111-8111-111111111111', childSessionId: '22222222-2222-4222-8222-222222222222' } }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })
        await expect(bootstrapExistingSession({ sessionId: session.id, flavor: 'codex', workingDirectory: '/tmp/project' }))
            .rejects.toThrow('pending archived fork')
        expect(sessionSyncClientMock).not.toHaveBeenCalled()
        expect(notifyRunnerSessionStartedMock).not.toHaveBeenCalled()
    })

    it('does not wait for metadata when an existing session has no stale history capabilities', async () => {
        const session = createSession()
        const sessionClient = {
            updateMetadata: vi.fn(),
            flushMetadata: vi.fn(async () => false)
        }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        const result = await bootstrapExistingSession({
            sessionId: 'berry-bot-session-1',
            flavor: 'codex',
            workingDirectory: '/tmp/project',
            requireMetadataFlush: metadata => Boolean(metadata?.capabilities?.conversationHistory)
        })

        expect(result.sessionInfo.id).toBe('berry-bot-session-1')
        expect(process.env[BERRY_SESSION_ID_ENV]).toBe('berry-bot-session-1')
        expect(result.workingDirectory).toBe('/tmp/project')
        // Codex writes each prompt down before sending it and can read the agent's own record back, and says both
        // before the socket connects.
        expect(sessionSyncClientMock).toHaveBeenCalledWith(session, { dispatchJournal: true, agentRecord: true })
        expect(sessionClient.updateMetadata).toHaveBeenCalledOnce()
        expect(sessionClient.flushMetadata).not.toHaveBeenCalled()
        expect(notifyRunnerSessionStartedMock).toHaveBeenCalledWith(
            'berry-bot-session-1',
            expect.objectContaining({
                path: '/tmp/project',
                flavor: 'codex',
                startedBy: 'terminal',
                startedFromRunner: false,
                machineId: 'machine-1'
            })
        )
    })

    it.each([
        ['copilot', { dispatchJournal: true }],
        ['kimi', { dispatchJournal: true }],
        ['grok', { dispatchJournal: true }],
        ['zcode', { dispatchJournal: true }],
        ['hermes', { dispatchJournal: true }],
        // Berry also reads its own record of the prompts it took (`AGENT_RECORD_FLAVORS`), and says so with it.
        ['berry', { dispatchJournal: true, agentRecord: true }],
    ] as const)('says before the socket connects what %s keeps of its prompts', async (flavor, flags) => {
        // These launchers journal since 2026-12-24 (`WRITE_AHEAD_FLAVORS`): the heartbeat the connection opens with is
        // what the hub settles the rows of the previous process by, so it cannot learn it later.
        const session = createSession()
        const sessionClient = { updateMetadata: vi.fn(), flushMetadata: vi.fn(async () => false) }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        await bootstrapExistingSession({ sessionId: session.id, flavor, workingDirectory: '/tmp/project' })

        expect(sessionSyncClientMock).toHaveBeenCalledWith(session, flags)
    })

    it('exports the requested existing session id for Cursor runner resume (#1404)', async () => {
        // Runner passes --existing-session-id (buildCliArgs); child bootstrap must
        // publish that same hub row into BERRY_SESSION_ID for shell `berry-bot job run`.
        const session = createSession()
        session.metadata = {
            ...session.metadata!,
            flavor: 'cursor',
            cursorSessionId: 'cursor-csid-1',
            cursorSessionProtocol: 'acp'
        }
        const sessionClient = { updateMetadata: vi.fn() }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        await bootstrapExistingSession({
            sessionId: 'berry-bot-session-1',
            flavor: 'cursor',
            startedBy: 'runner',
            workingDirectory: '/tmp/project'
        })

        expect(getSessionMock).toHaveBeenCalledWith('berry-bot-session-1')
        expect(process.env[BERRY_SESSION_ID_ENV]).toBe('berry-bot-session-1')
        expect(notifyRunnerSessionStartedMock).toHaveBeenCalledWith(
            'berry-bot-session-1',
            expect.objectContaining({
                flavor: 'cursor',
                startedBy: 'runner',
                startedFromRunner: true
            })
        )
    })

    it('refuses to reopen a hub-archived session (hub-archive resurrection guard)', async () => {
        // #1911 M1 belt: hub-archived only (matches store merge-preserve scope).
        const session = createSession()
        const existing = session.metadata
        if (!existing) throw new Error('expected metadata')
        session.metadata = {
            ...existing,
            lifecycleState: 'archived',
            archivedBy: 'hub',
            archiveReason: 'Archived from hub',
        }
        const sessionClient = { updateMetadata: vi.fn() }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        await expect(bootstrapExistingSession({
            sessionId: 'berry-bot-session-1',
            flavor: 'claude',
            workingDirectory: '/tmp/project',
            startedBy: 'runner',
        })).rejects.toThrow(/hub-archived|archived/)

        expect(sessionClient.updateMetadata).not.toHaveBeenCalled()
        expect(notifyRunnerSessionStartedMock).not.toHaveBeenCalled()
        expect(sessionSyncClientMock).not.toHaveBeenCalled()
    })

    it('allows reopen of CLI self-archived sessions (archivedBy=cli)', async () => {
        const session = createSession()
        const existing = session.metadata
        if (!existing) throw new Error('expected metadata')
        session.metadata = {
            ...existing,
            lifecycleState: 'archived',
            archivedBy: 'cli',
            archiveReason: 'clean exit',
        }
        const sessionClient = { updateMetadata: vi.fn() }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        await expect(bootstrapExistingSession({
            sessionId: 'berry-bot-session-1',
            flavor: 'claude',
            workingDirectory: '/tmp/project',
            startedBy: 'runner',
        })).resolves.toMatchObject({ session: sessionClient })

        expect(sessionClient.updateMetadata).toHaveBeenCalledOnce()
    })

    it('preserves existing native resume metadata when reactivating a session', async () => {
        const checkpoint = { sessionId: 'native-child', messageIds: ['m1'], userMessageIds: ['m1'], localMessageIds: ['m2'], localPublicationPending: true as const }
        const session = createSession()
        const existingMetadata = session.metadata
        if (!existingMetadata) throw new Error('expected test session metadata')

        session.metadata = {
            ...existingMetadata,
            claudeSessionId: 'claude-thread-1',
            codexSessionId: 'codex-thread-1',
            geminiSessionId: 'gemini-thread-1',
            opencodeSessionId: 'opencode-thread-1',
            grokSessionId: 'grok-thread-1',
            cursorSessionId: 'cursor-thread-1',
            cursorSessionProtocol: 'acp',
            piSessionId: 'pi-thread-1',
            dshSessionId: 'dsh-thread-1',
            piResumeAttempt: {
                state: 'resuming',
                machineId: 'machine-1',
                startedAt: 123,
            },
            ptyResumeAttempt: {
                state: 'quarantined',
                machineId: 'machine-1',
                startedAt: 456,
            },
            summary: {
                text: 'resume me',
                updatedAt: 100
            },
            acpManualTitle: true,
            tools: ['read_file'],
            slashCommands: ['/compact'],
            conversationHistoryPoints: { 'local-user-1': true },
            opencodeHistoryCheckpoint: checkpoint,
            opencodeForkPending: true,
            conversationHistoryEntryIds: { 'local-user-1': 'pi-entry-1' },
            capabilities: {
                terminal: true,
                conversationHistory: { forkCurrent: true }
            }
        }
        const sessionClient = {
            updateMetadata: vi.fn(),
            flushMetadata: vi.fn(async () => true)
        }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        const result = await bootstrapExistingSession({
            sessionId: 'berry-bot-session-1',
            flavor: 'codex',
            workingDirectory: '/tmp/project'
        })

        expect(result.metadata).toEqual(expect.objectContaining({
            acpManualTitle: true,
            claudeSessionId: 'claude-thread-1',
            codexSessionId: 'codex-thread-1',
            geminiSessionId: 'gemini-thread-1',
            opencodeSessionId: 'opencode-thread-1',
            grokSessionId: 'grok-thread-1',
            cursorSessionId: 'cursor-thread-1',
            cursorSessionProtocol: 'acp',
            piSessionId: 'pi-thread-1',
            dshSessionId: 'dsh-thread-1',
            piResumeAttempt: {
                state: 'resuming',
                machineId: 'machine-1',
                startedAt: 123,
            },
            ptyResumeAttempt: {
                state: 'quarantined',
                machineId: 'machine-1',
                startedAt: 456,
            },
            summary: {
                text: 'resume me',
                updatedAt: 100
            },
            tools: ['read_file'],
            slashCommands: ['/compact'],
            conversationHistoryPoints: { 'local-user-1': true },
            opencodeHistoryCheckpoint: checkpoint,
            opencodeForkPending: true,
            conversationHistoryEntryIds: { 'local-user-1': 'pi-entry-1' },
            capabilities: {
                terminal: true,
                conversationHistory: { forkCurrent: true }
            }
        }))
        expect(sessionClient.updateMetadata).toHaveBeenCalledOnce()
        const updateHandler = sessionClient.updateMetadata.mock.calls[0][0]
        expect(updateHandler(session.metadata)).toEqual(expect.objectContaining({
            acpManualTitle: true,
            codexSessionId: 'codex-thread-1',
            grokSessionId: 'grok-thread-1',
            conversationHistoryEntryIds: { 'local-user-1': 'pi-entry-1' },
            opencodeHistoryCheckpoint: checkpoint,
            opencodeForkPending: true
        }))
        expect(notifyRunnerSessionStartedMock).toHaveBeenCalledWith(
            'berry-bot-session-1',
            expect.objectContaining({
                acpManualTitle: true,
                codexSessionId: 'codex-thread-1',
                grokSessionId: 'grok-thread-1',
                conversationHistoryEntryIds: { 'local-user-1': 'pi-entry-1' }
            })
        )
    })

    it('preserves a pending claudeRewind intent when reactivating a session', async () => {
        const session = createSession()
        session.metadata = {
            ...session.metadata!,
            claudeSessionId: 'claude-thread-1',
            claudeRewind: {
                targetLocalId: 'local-2',
                truncateFromLocalId: 'local-2',
                keepBoundary: 'keep-boundary-uuid',
                droppedPrompts: ['prompt-uuid-2']
            }
        }
        const sessionClient = {
            updateMetadata: vi.fn(),
            flushMetadata: vi.fn(async () => true)
        }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        await bootstrapExistingSession({
            sessionId: 'berry-bot-session-1',
            flavor: 'claude',
            workingDirectory: '/tmp/project'
        })

        // The durable rewind intent must survive the reopen: runClaude's
        // reconcilePendingRewind() reads it right after bootstrap and re-arms
        // the native boundary. Dropping it here resumes the un-rewound JSONL
        // tail while the hub transcript stays truncated - permanent drift.
        const updateHandler = sessionClient.updateMetadata.mock.calls[0][0]
        expect(updateHandler(session.metadata)).toEqual(expect.objectContaining({
            claudeSessionId: 'claude-thread-1',
            claudeRewind: {
                targetLocalId: 'local-2',
                truncateFromLocalId: 'local-2',
                keepBoundary: 'keep-boundary-uuid',
                droppedPrompts: ['prompt-uuid-2']
            }
        }))
    })

    it('preserves externalRefs when bootstrap rebuild omits them', async () => {
        const session = createSession()
        const existingMetadata = session.metadata
        if (!existingMetadata) throw new Error('expected test session metadata')
        const externalRefs = [{
            kind: 'github_pr' as const,
            repo: 'tiann/hapi',
            number: 1160,
            url: 'https://github.com/tiann/hapi/pull/1160',
            role: 'primary' as const
        }]
        session.metadata = {
            ...existingMetadata,
            externalRefs
        }
        const sessionClient = { updateMetadata: vi.fn() }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        const result = await bootstrapExistingSession({
            sessionId: 'berry-bot-session-1',
            flavor: 'codex',
            workingDirectory: '/tmp/project'
        })

        expect(result.metadata.externalRefs).toEqual(externalRefs)
        const updateHandler = sessionClient.updateMetadata.mock.calls[0][0]
        expect(updateHandler(session.metadata).externalRefs).toEqual(externalRefs)
    })

    it('lets metadataOverrides replace or clear externalRefs on bootstrap', async () => {
        const session = createSession()
        const existingMetadata = session.metadata
        if (!existingMetadata) throw new Error('expected test session metadata')
        session.metadata = {
            ...existingMetadata,
            externalRefs: [{
                kind: 'github_pr',
                repo: 'tiann/hapi',
                number: 1160,
                url: 'https://github.com/tiann/hapi/pull/1160',
                role: 'primary'
            }]
        }
        const replacement = [{
            kind: 'github_pr' as const,
            repo: 'owner/other',
            number: 9,
            url: 'https://github.com/owner/other/pull/9',
            role: 'primary' as const
        }]
        const sessionClient = { updateMetadata: vi.fn() }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        const replaced = await bootstrapExistingSession({
            sessionId: 'berry-bot-session-1',
            flavor: 'codex',
            workingDirectory: '/tmp/project',
            metadataOverrides: { externalRefs: replacement }
        })
        expect(replaced.metadata.externalRefs).toEqual(replacement)

        const cleared = await bootstrapExistingSession({
            sessionId: 'berry-bot-session-1',
            flavor: 'codex',
            workingDirectory: '/tmp/project',
            metadataOverrides: { externalRefs: [] }
        })
        expect(cleared.metadata.externalRefs).toEqual([])
    })

    it('clears stale history capabilities before reporting a Codex session as started', async () => {
        const session = createSession()
        const existingMetadata = session.metadata
        if (!existingMetadata) throw new Error('expected test session metadata')

        session.metadata = {
            ...existingMetadata,
            capabilities: {
                terminal: true,
                conversationHistory: { forkCurrent: true }
            }
        }
        let releaseMetadataFlush: (() => void) | undefined
        let resolveMetadataFlushStarted: (() => void) | undefined
        const metadataFlushStarted = new Promise<void>((resolve) => {
            resolveMetadataFlushStarted = resolve
        })
        const sessionClient = {
            updateMetadata: vi.fn(),
            flushMetadata: vi.fn(async () => {
                resolveMetadataFlushStarted?.()
                await new Promise<void>((resolve) => {
                    releaseMetadataFlush = resolve
                })
                return true
            })
        }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        const bootstrapPromise = bootstrapExistingSession({
            sessionId: 'berry-bot-session-1',
            flavor: 'codex',
            workingDirectory: '/tmp/project',
            metadataOverrides: {
                capabilities: {
                    terminal: true,
                    conversationHistory: undefined
                }
            },
            requireMetadataFlush: metadata => Boolean(metadata?.capabilities?.conversationHistory)
        })
        await metadataFlushStarted
        expect(notifyRunnerSessionStartedMock).not.toHaveBeenCalled()
        releaseMetadataFlush!()
        const result = await bootstrapPromise

        expect(result.metadata.capabilities).toEqual({ terminal: true })
        const updateHandler = sessionClient.updateMetadata.mock.calls[0][0]
        expect(updateHandler(session.metadata).capabilities).toEqual({ terminal: true })
        expect(sessionClient.flushMetadata).toHaveBeenCalledOnce()
        expect(notifyRunnerSessionStartedMock).toHaveBeenCalledWith(
            'berry-bot-session-1',
            expect.objectContaining({
                capabilities: { terminal: true }
            })
        )
    })

    it('advertises remote terminal capability in session metadata', () => {
        const metadata = buildSessionMetadata({
            flavor: 'codex',
            startedBy: 'terminal',
            workingDirectory: '/tmp/project',
            machineId: 'machine-1',
            now: 123
        })

        expect(metadata.capabilities?.terminal).toBe(true)
    })

    it('puts the capabilities a caller hands in next to the terminal flag, so that the first metadata a session is reported with carries them whole; without any it is as it always was', () => {
        const base = { flavor: 'claude', startedBy: 'runner' as const, workingDirectory: '/tmp/project', machineId: 'machine-1', now: 123 }
        // The old call: nothing added.
        expect(buildSessionMetadata(base).capabilities).toEqual({ terminal: true })
        // A wrapper of this build the runner started says in its very first report that it can take the hub's plan.
        expect(buildSessionMetadata({ ...base, metadataOverrides: { capabilities: { modelCatalogLaunch: true, modelRelay: true } } }).capabilities)
            .toEqual({ terminal: true, modelCatalogLaunch: true, modelRelay: true })
        // One started from a terminal says it cannot — the no must reach the hub as it is.
        expect(buildSessionMetadata({ ...base, startedBy: 'terminal', metadataOverrides: { capabilities: { modelCatalogLaunch: false, modelRelay: false } } }).capabilities)
            .toEqual({ terminal: true, modelCatalogLaunch: false, modelRelay: false })
        // A caller that names the terminal flag itself still has its way, and other overrides spread as before.
        expect(buildSessionMetadata({ ...base, metadataOverrides: { name: 'named', capabilities: { terminal: false, concurrentClients: true } } }).capabilities)
            .toEqual({ terminal: false, concurrentClients: true })
        expect(buildSessionMetadata({ ...base, metadataOverrides: { name: 'named' } }).name).toBe('named')
    })

    it('reports the start marker of its own process next to hostPid', () => {
        // The runner compares this against the live PID before adopting an
        // untracked webhook, so a reused PID is never pinned to this session.
        getProcessStartMarkerMock.mockReturnValueOnce('Mon Sep 28 10:00:00 2026')

        const metadata = buildSessionMetadata({
            flavor: 'claude',
            startedBy: 'runner',
            workingDirectory: '/tmp/project',
            machineId: 'machine-1',
            now: 123
        })

        expect(getProcessStartMarkerMock).toHaveBeenCalledWith(process.pid)
        expect(metadata.hostPid).toBe(process.pid)
        expect(metadata.hostStartMarker).toBe('Mon Sep 28 10:00:00 2026')
    })

    it('omits the start marker when the platform probe fails', () => {
        // null from the probe must not reach the hub as a null string.
        getProcessStartMarkerMock.mockReturnValueOnce(null)

        const metadata = buildSessionMetadata({
            flavor: 'claude',
            startedBy: 'runner',
            workingDirectory: '/tmp/project',
            machineId: 'machine-1',
            now: 123
        })

        expect(metadata.hostStartMarker).toBeUndefined()
    })

    it('does not probe the start marker for terminal sessions', () => {
        // The runner only reads the marker of runner-started sessions; the
        // probe is a synchronous process spawn (PowerShell on Windows) that a
        // terminal start must not pay for.
        const metadata = buildSessionMetadata({
            flavor: 'cursor',
            startedBy: 'terminal',
            workingDirectory: '/tmp/project',
            machineId: 'machine-1',
            now: 123
        })

        expect(getProcessStartMarkerMock).not.toHaveBeenCalled()
        expect(metadata.hostPid).toBe(process.pid)
        expect(metadata).not.toHaveProperty('hostStartMarker')
        expect(metadata).not.toHaveProperty('startedCliMtimeMs')
    })

    it('records startedCliMtimeMs on runner-started sessions so the hub can detect older wrapper builds', () => {
        const metadata = buildSessionMetadata({
            flavor: 'dsh',
            startedBy: 'runner',
            workingDirectory: '/tmp/project',
            machineId: 'machine-1',
            now: 123
        })

        expect(metadata.startedCliMtimeMs).toBe(1_700_000_000_000)
    })
})

describe('bootstrapLazySession', () => {
    beforeEach(() => {
        getOrCreateSessionMock.mockReset()
        getOrCreateMachineMock.mockReset()
        sessionSyncClientMock.mockReset()
        notifyRunnerSessionStartedMock.mockClear()
        readSettingsMock.mockReset()
        delete process.env[BERRY_SESSION_ID_ENV]
    })

    it('does not export BERRY_SESSION_ID until the hub row is materialized', async () => {
        const pendingClient = { isPending: () => true }
        sessionSyncClientMock.mockReturnValue(pendingClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        const result = await bootstrapLazySession({
            flavor: 'codex',
            startedBy: 'terminal',
            workingDirectory: '/tmp/project',
            agentState: { controlledByUser: false }
        })

        expect(process.env[BERRY_SESSION_ID_ENV]).toBeUndefined()
        expect(result.sessionInfo.id).toMatch(/^[0-9a-f-]{36}$/)

        const [, options] = sessionSyncClientMock.mock.calls[0]
        const materialized = createSession()
        materialized.id = result.sessionInfo.id
        options.onMaterialized(materialized, {
            metadata: result.metadata,
            agentState: { controlledByUser: false }
        })

        expect(process.env[BERRY_SESSION_ID_ENV]).toBe(result.sessionInfo.id)
    })

    it('does not persist a machine or session until materialization', async () => {
        const pendingClient = { isPending: () => true }
        sessionSyncClientMock.mockReturnValue(pendingClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        const result = await bootstrapLazySession({
            flavor: 'codex',
            startedBy: 'terminal',
            workingDirectory: '/tmp/project',
            agentState: { controlledByUser: false }
        })

        expect(result.session).toBe(pendingClient)
        expect(getOrCreateMachineMock).not.toHaveBeenCalled()
        expect(getOrCreateSessionMock).not.toHaveBeenCalled()
        expect(notifyRunnerSessionStartedMock).not.toHaveBeenCalled()

        const [provisional, options] = sessionSyncClientMock.mock.calls[0]
        expect(provisional.id).toMatch(/^[0-9a-f-]{36}$/)
        expect(provisional.metadata).toEqual(expect.objectContaining({
            machineId: 'machine-1',
            path: '/tmp/project',
            flavor: 'codex'
        }))

        const materialized = createSession()
        materialized.id = provisional.id
        getOrCreateSessionMock.mockResolvedValue(materialized)
        const snapshot = {
            metadata: {
                ...provisional.metadata,
                codexSessionId: 'codex-thread-1'
            },
            agentState: { controlledByUser: true }
        }
        await options.materialize(snapshot, new AbortController().signal)

        expect(getOrCreateSessionMock).toHaveBeenCalledWith(expect.objectContaining({
            id: provisional.id,
            metadata: snapshot.metadata,
            state: snapshot.agentState,
            timeoutMs: 10_000,
            machine: expect.objectContaining({ id: 'machine-1' })
        }))

        options.onMaterialized(materialized, snapshot)
        expect(notifyRunnerSessionStartedMock).toHaveBeenCalledWith(
            provisional.id,
            expect.objectContaining({ codexSessionId: 'codex-thread-1' })
        )
    })
})

describe('bootstrapSession BERRY_SESSION_ID export', () => {
    beforeEach(() => {
        getOrCreateSessionMock.mockReset()
        getOrCreateMachineMock.mockReset()
        sessionSyncClientMock.mockReset()
        notifyRunnerSessionStartedMock.mockClear()
        readSettingsMock.mockReset()
        delete process.env[BERRY_SESSION_ID_ENV]
    })

    it('exports the hub session id so spawned agents inherit it', async () => {
        const session = createSession()
        session.id = 'hub-session-42'
        getOrCreateSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue({ isPending: () => false })
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        const result = await bootstrapSession({
            flavor: 'claude',
            workingDirectory: '/tmp/project'
        })

        expect(result.sessionInfo.id).toBe('hub-session-42')
        expect(process.env[BERRY_SESSION_ID_ENV]).toBe('hub-session-42')
    })

    it('passes reservedSessionId as getOrCreateSession id (adopt-stub, #1911)', async () => {
        const session = createSession()
        session.id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
        getOrCreateSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue({ isPending: () => false })
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        const result = await bootstrapSession({
            flavor: 'claude',
            workingDirectory: '/tmp/project',
            reservedSessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
        })

        expect(getOrCreateSessionMock).toHaveBeenCalledWith(
            expect.objectContaining({
                id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
                adopt: true,
            })
        )
        expect(result.sessionInfo.id).toBe('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
    })

    it('does not bind non-UUID reservedSessionId (reap stamp only; hub rejects non-uuid id)', async () => {
        const session = createSession()
        session.id = 'minted-hub-id'
        getOrCreateSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue({ isPending: () => false })
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        await bootstrapSession({
            flavor: 'claude',
            workingDirectory: '/tmp/project',
            reservedSessionId: 'spawned-test-456'
        })

        expect(getOrCreateSessionMock).toHaveBeenCalledWith(
            expect.not.objectContaining({ id: expect.anything() })
        )
        // Call args should omit `id` entirely:
        const call = getOrCreateSessionMock.mock.calls[0][0] as { id?: string }
        expect(call.id).toBeUndefined()
    })

    it('throws when hub returns a different id than reservedSessionId', async () => {
        const session = createSession()
        session.id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
        getOrCreateSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue({ isPending: () => false })
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        await expect(bootstrapSession({
            flavor: 'claude',
            workingDirectory: '/tmp/project',
            reservedSessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
        })).rejects.toThrow(/unexpected session id/)
    })
})

describe('buildMachineMetadata runner-only capabilities', () => {
    const originalSupervised = process.env.BERRY_RUNNER_SUPERVISED

    afterEach(() => {
        if (originalSupervised === undefined) {
            delete process.env.BERRY_RUNNER_SUPERVISED
        } else {
            process.env.BERRY_RUNNER_SUPERVISED = originalSupervised
        }
    })

    it('omits machine RPC capabilities for terminal bootstrap metadata', () => {
        delete process.env.BERRY_RUNNER_SUPERVISED
        const metadata = buildMachineMetadata()
        expect(metadata.capabilities).toBeUndefined()
        expect(metadata.startedCliMtimeMs).toBeUndefined()
        expect(metadata.installedCliMtimeMs).toBeUndefined()
        expect(metadata.supervisedRestart).toBeUndefined()
    })

    it('advertises capabilities and supervisedRestart only for asRunner', () => {
        process.env.BERRY_RUNNER_SUPERVISED = '1'
        const metadata = buildMachineMetadata({ asRunner: true, startedCliMtimeMs: 42 })
        expect(metadata.capabilities).toEqual(expect.arrayContaining(['cursor-chat-store-status', 'stop-runner', 'workspace-file-access']))
        expect(metadata.startedCliMtimeMs).toBe(42)
        expect(metadata.installedCliMtimeMs).toBe(1_700_000_000_000)
        expect(metadata.supervisedRestart).toBe(true)
    })

    it('always sends supervisedRestart boolean for asRunner so sticky true can clear', () => {
        delete process.env.BERRY_RUNNER_SUPERVISED
        const metadata = buildMachineMetadata({ asRunner: true })
        expect(metadata.capabilities).toEqual(expect.arrayContaining(['stop-runner']))
        expect(metadata.supervisedRestart).toBe(false)
    })
})
