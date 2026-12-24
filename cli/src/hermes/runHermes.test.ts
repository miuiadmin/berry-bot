import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RPC_METHODS } from '@berry/protocol'

const harness = vi.hoisted(() => {
    const session = {
        rpcHandlerManager: { registerHandler: vi.fn() },
        keepAlive: vi.fn(),
        emitMessagesConsumed: vi.fn(),
        updateMetadata: vi.fn(),
        onUserMessage: vi.fn(),
        onCancelQueuedMessage: vi.fn(),
        onRetryQueuedMessage: vi.fn(),
        onBeforeReuseLocalId: vi.fn()
    }
    const lifecycleOptions: { stopKeepAlive?: () => void; onBeforeClose?: () => void | Promise<void> } = {}
    const lifecycle = {
        registerProcessHandlers: vi.fn(),
        cleanupAndExit: vi.fn(async () => {
            lifecycleOptions.stopKeepAlive?.()
        }),
        markCrash: vi.fn(),
        setSessionEndReason: vi.fn(),
        setArchiveReason: vi.fn()
    }

    return {
        session,
        lifecycle,
        lifecycleOptions,
        bootstrapExistingSession: vi.fn(),
        bootstrapSession: vi.fn(),
        setControlledByUser: vi.fn(),
        createRunnerLifecycle: vi.fn((options: typeof lifecycleOptions) => {
            lifecycleOptions.stopKeepAlive = options.stopKeepAlive
            lifecycleOptions.onBeforeClose = options.onBeforeClose
            return lifecycle
        }),
        registerKillSessionHandler: vi.fn(),
        registerSessionConfigRpc: vi.fn(),
        launcherLaunch: vi.fn(async () => {}),
        launcherConstructor: vi.fn()
    }
})

vi.mock('@/agent/sessionFactory', () => ({
    bootstrapExistingSession: harness.bootstrapExistingSession,
    bootstrapSession: harness.bootstrapSession
}))
vi.mock('@/agent/runnerLifecycle', () => ({
    createRunnerLifecycle: harness.createRunnerLifecycle,
    setControlledByUser: harness.setControlledByUser
}))
vi.mock('@/claude/registerKillSessionHandler', () => ({
    registerKillSessionHandler: harness.registerKillSessionHandler
}))
vi.mock('@/agent/sessionConfigRpc', () => ({
    registerSessionConfigRpc: harness.registerSessionConfigRpc
}))
vi.mock('@/ui/logger', () => ({
    logger: {
        getLogPath: vi.fn(() => '/tmp/hermes-test/berry-bot.log'),
        debug: vi.fn()
    }
}))
vi.mock('./hermesRemoteLauncher', () => ({
    HermesRemoteLauncher: class {
        constructor(...args: unknown[]) {
            harness.launcherConstructor(...args)
        }

        async launch(): Promise<void> {
            await harness.launcherLaunch()
        }

        async kill(): Promise<void> {}
    }
}))

import { runHermes } from './runHermes'

describe('runHermes', () => {
    beforeEach(() => {
        harness.session.rpcHandlerManager.registerHandler.mockClear()
        harness.session.onUserMessage.mockClear()
        harness.session.onCancelQueuedMessage.mockClear()
        harness.lifecycleOptions.stopKeepAlive = undefined
        harness.lifecycleOptions.onBeforeClose = undefined
        harness.bootstrapExistingSession.mockReset()
        harness.bootstrapSession.mockReset()
        harness.setControlledByUser.mockClear()
        harness.createRunnerLifecycle.mockClear()
        harness.registerKillSessionHandler.mockClear()
        harness.registerSessionConfigRpc.mockClear()
        harness.launcherLaunch.mockClear()
        harness.launcherConstructor.mockClear()
        harness.bootstrapExistingSession.mockResolvedValue({
            api: {},
            session: harness.session,
            sessionInfo: {
                id: 'berry-bot-session-hermes',
                metadata: { hermesSessionId: 'hermes-session-1' }
            }
        })
    })

    it('registers the local handoff RPC for an active Hermes resume', async () => {
        await runHermes({
            existingSessionId: 'berry-bot-session-hermes',
            resumeSessionId: 'hermes-session-1',
            startedBy: 'terminal',
            startingMode: 'remote',
            workingDirectory: '/tmp/project'
        })

        expect(harness.session.rpcHandlerManager.registerHandler).toHaveBeenCalledWith(
            RPC_METHODS.HandoffLocal,
            expect.any(Function)
        )
    })

    it('registers the session config RPC with nullable models and reasoning efforts', async () => {
        await runHermes({
            existingSessionId: 'berry-bot-session-hermes',
            startedBy: 'terminal',
            workingDirectory: '/tmp/project'
        })

        expect(harness.registerSessionConfigRpc).toHaveBeenCalledWith(expect.objectContaining({
            flavor: 'hermes',
            modelMode: 'nullable',
            modelReasoningEffortMode: 'nullable',
            effortMode: 'ignore'
        }))
    })

    it('hands the stored hermesSessionId to the launcher when no explicit resume id is given', async () => {
        await runHermes({
            existingSessionId: 'berry-bot-session-hermes',
            startedBy: 'terminal',
            workingDirectory: '/tmp/project'
        })

        // The launcher's first constructor argument is the HermesSession; its
        // native id is seeded from metadata.hermesSessionId.
        const sessionArg = harness.launcherConstructor.mock.calls[0]?.[0] as { sessionId?: string | null }
        expect(sessionArg.sessionId).toBe('hermes-session-1')
    })

    it('seeds the spawn permission mode into the session state', async () => {
        await runHermes({
            existingSessionId: 'berry-bot-session-hermes',
            startedBy: 'terminal',
            startingMode: 'remote',
            permissionMode: 'yolo',
            workingDirectory: '/tmp/project'
        })

        const sessionArg = harness.launcherConstructor.mock.calls[0]?.[0] as {
            getPermissionMode?: () => string | undefined
        }
        expect(sessionArg.getPermissionMode?.()).toBe('yolo')
    })

    it('routes image attachments onto the queued mode and excludes them from the text form', async () => {
        await runHermes({
            existingSessionId: 'berry-bot-session-hermes',
            startedBy: 'terminal',
            startingMode: 'remote',
            workingDirectory: '/tmp/project'
        })

        const onUserMessage = harness.session.onUserMessage.mock.calls.at(-1)?.[0] as
            | ((message: {
                content: { text: string; attachments?: Array<{ id: string; filename: string; mimeType: string; size: number; path: string }> }
              }, localId?: string) => void)
            | undefined
        expect(onUserMessage).toBeInstanceOf(Function)
        onUserMessage!({
            content: {
                text: 'look at this',
                attachments: [
                    { id: 'a1', filename: 'shot.png', mimeType: 'image/png', size: 4, path: '/uploads/shot.png' },
                    { id: 'a2', filename: 'notes.txt', mimeType: 'text/plain', size: 10, path: '/uploads/notes.txt' }
                ]
            }
        }, 'local-1')

        // Images ride the mode (inline blocks are built at prompt time);
        // only the non-image attachment keeps the @path text reference.
        const sessionArg = harness.launcherConstructor.mock.calls[0]?.[0] as {
            queue: { queue: Array<{ message: string; mode: Record<string, unknown> }> }
        }
        const item = sessionArg.queue.queue.at(-1)
        expect(item?.message).toBe('@/uploads/notes.txt\n\nlook at this')
        expect(item?.mode.imageAttachments).toEqual([
            { path: '/uploads/shot.png', mimeType: 'image/png', size: 4, filename: 'shot.png' }
        ])
    })

    it('keeps plain text turns free of image mode metadata', async () => {
        await runHermes({
            existingSessionId: 'berry-bot-session-hermes',
            startedBy: 'terminal',
            startingMode: 'remote',
            workingDirectory: '/tmp/project'
        })

        const onUserMessage = harness.session.onUserMessage.mock.calls.at(-1)?.[0] as
            | ((message: { content: { text: string } }, localId?: string) => void)
            | undefined
        onUserMessage!({ content: { text: 'plain hello' } })

        const sessionArg = harness.launcherConstructor.mock.calls[0]?.[0] as {
            queue: { queue: Array<{ message: string; mode: Record<string, unknown> }> }
        }
        const item = sessionArg.queue.queue.at(-1)
        expect(item?.message).toBe('plain hello')
        expect('imageAttachments' in (item?.mode ?? {})).toBe(false)
    })
})
