import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PassThrough } from 'node:stream'

const {
    initializeTokenMock,
    maybeAutoStartServerMock,
    authAndSetupMachineIfNeededMock,
    listResumableSessionsMock,
    getLocalResumeTargetMock,
    handoffSessionToLocalMock,
    prepareSessionForLocalResumeMock,
    renderMock,
    runCodexMock,
    runClaudeMock,
    runGrokMock,
    runPiMock,
    runAgyMock,
    runDshMock,
    runCursorMock,
    assertCodexLocalSupportedMock,
    existsSyncMock
} = vi.hoisted(() => ({
    initializeTokenMock: vi.fn(async () => {}),
    maybeAutoStartServerMock: vi.fn(async () => {}),
    authAndSetupMachineIfNeededMock: vi.fn(async () => ({ machineId: 'machine-1' })),
    listResumableSessionsMock: vi.fn(),
    getLocalResumeTargetMock: vi.fn(),
    handoffSessionToLocalMock: vi.fn(async () => {}),
    prepareSessionForLocalResumeMock: vi.fn(async () => {}),
    renderMock: vi.fn(),
    runCodexMock: vi.fn(async () => {}),
    runClaudeMock: vi.fn(async () => {}),
    runGrokMock: vi.fn(async () => {}),
    runPiMock: vi.fn(async () => {}),
    runAgyMock: vi.fn(async () => {}),
    runDshMock: vi.fn(async () => {}),
    runCursorMock: vi.fn(async () => {}),
    assertCodexLocalSupportedMock: vi.fn(),
    existsSyncMock: vi.fn(() => true)
}))

vi.mock('@/ui/tokenInit', () => ({ initializeToken: initializeTokenMock }))
vi.mock('@/utils/autoStartServer', () => ({ maybeAutoStartServer: maybeAutoStartServerMock }))
vi.mock('@/ui/auth', () => ({ authAndSetupMachineIfNeeded: authAndSetupMachineIfNeededMock }))
vi.mock('@/api/api', () => ({
    ApiClient: {
        create: async () => ({
            listResumableSessions: listResumableSessionsMock,
            getLocalResumeTarget: getLocalResumeTargetMock,
            handoffSessionToLocal: handoffSessionToLocalMock,
            prepareSessionForLocalResume: prepareSessionForLocalResumeMock
        })
    }
}))
vi.mock('ink', () => ({ render: renderMock }))
vi.mock('@/ui/ink/ResumeSessionPicker', () => ({
    ResumeSessionPicker: 'ResumeSessionPicker'
}))
vi.mock('@/codex/runCodex', () => ({ runCodex: runCodexMock }))
vi.mock('@/claude/runClaude', () => ({ runClaude: runClaudeMock }))
vi.mock('@/grok/runGrok', () => ({ runGrok: runGrokMock }))
vi.mock('@/pi/runPi', () => ({ runPi: runPiMock }))
vi.mock('@/agy/runAgy', () => ({ runAgy: runAgyMock }))
vi.mock('@/dsh/runDsh', () => ({ runDsh: runDshMock }))
vi.mock('@/cursor/runCursor', () => ({ runCursor: runCursorMock }))
vi.mock('@/codex/utils/codexVersion', () => ({ assertCodexLocalSupported: assertCodexLocalSupportedMock }))
vi.mock('node:fs', () => ({ existsSync: existsSyncMock }))

import { askToResumeAnyway, resumeCommand } from './resume'

function createContext(commandArgs: string[]) {
    return {
        args: ['resume'].concat(commandArgs),
        subcommand: 'resume',
        commandArgs
    }
}

describe('resumeCommand', () => {
    beforeEach(() => {
        initializeTokenMock.mockClear()
        maybeAutoStartServerMock.mockClear()
        authAndSetupMachineIfNeededMock.mockClear()
        listResumableSessionsMock.mockReset()
        getLocalResumeTargetMock.mockReset()
        handoffSessionToLocalMock.mockClear()
        prepareSessionForLocalResumeMock.mockClear()
        renderMock.mockReset()
        renderMock.mockImplementation((element: { props?: { onSelect?: (sessionId: string) => void } }) => {
            queueMicrotask(() => element.props?.onSelect?.('picked-session'))
            return { unmount: vi.fn() }
        })
        runCodexMock.mockClear()
        runClaudeMock.mockClear()
        runGrokMock.mockClear()
        runPiMock.mockClear()
        runAgyMock.mockClear()
        runDshMock.mockClear()
        runCursorMock.mockClear()
        assertCodexLocalSupportedMock.mockClear()
        existsSyncMock.mockReturnValue(true)
    })

    it('resumes a Codex target by Berry Bot session id', async () => {
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'berry-bot-session-1',
            flavor: 'codex',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: true,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'codex-thread-1',
            model: 'gpt-5.4',
            modelReasoningEffort: 'xhigh',
            permissionMode: 'default',
            collaborationMode: 'default'
        })

        await resumeCommand.run(createContext(['berry-bot-session-1']))

        expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
        expect(runCodexMock).toHaveBeenCalledWith({
            existingSessionId: 'berry-bot-session-1',
            workingDirectory: '/tmp/project',
            resumeSessionId: 'codex-thread-1',
            startedBy: 'terminal',
            permissionMode: 'default',
            model: 'gpt-5.4',
            modelReasoningEffort: 'xhigh',
            collaborationMode: 'default'
        })
    })

    it('dispatches a DSH target to runDsh instead of the cursor fall-through', async () => {
        // Without an explicit branch the dsh flavor fell through to runCursor,
        // bootstrapping the row with flavor 'cursor' and the ACP id.
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'berry-bot-session-dsh',
            flavor: 'dsh',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'acp-session-1',
            permissionMode: 'default'
        })

        await resumeCommand.run(createContext(['berry-bot-session-dsh']))

        expect(runDshMock).toHaveBeenCalledWith({
            existingSessionId: 'berry-bot-session-dsh',
            workingDirectory: '/tmp/project',
            resumeSessionId: 'acp-session-1',
            startedBy: 'terminal',
            permissionMode: 'default',
            model: undefined
        })
        expect(runCursorMock).not.toHaveBeenCalled()
    })

    it('forwards the stored permission mode and model to the resumed DSH session', async () => {
        // Without forwarding, a yolo DSH session resumed as default silently
        // downgraded permissions and dropped the stored model.
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'berry-bot-session-dsh',
            flavor: 'dsh',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'acp-session-1',
            permissionMode: 'yolo',
            model: 'deepseek-v4-pro'
        })

        await resumeCommand.run(createContext(['berry-bot-session-dsh']))

        expect(runDshMock).toHaveBeenCalledWith({
            existingSessionId: 'berry-bot-session-dsh',
            workingDirectory: '/tmp/project',
            resumeSessionId: 'acp-session-1',
            startedBy: 'terminal',
            permissionMode: 'yolo',
            model: 'deepseek-v4-pro'
        })
    })

    it('seeds the stored reasoning effort into the resumed DSH session', async () => {
        // The web reopen path forwards session.modelReasoningEffort; the CLI
        // resume path must agree with it or the launcher starts untracked.
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'berry-bot-session-dsh',
            flavor: 'dsh',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'acp-session-1',
            permissionMode: 'default',
            modelReasoningEffort: 'max'
        })

        await resumeCommand.run(createContext(['berry-bot-session-dsh']))

        expect(runDshMock).toHaveBeenCalledWith(expect.objectContaining({
            resumeSessionId: 'acp-session-1',
            modelReasoningEffort: 'max'
        }))
    })

    it('hands off an active DSH target to the local terminal before dispatching to runDsh', async () => {
        // Active targets are stopped via the HandoffLocal RPC first; runDsh
        // must register that handler, and resume must await the handoff before
        // dispatching locally so the running copy archives cleanly.
        let dispatchedBeforeHandoffCompleted = false
        handoffSessionToLocalMock.mockImplementation(async () => {
            dispatchedBeforeHandoffCompleted = runDshMock.mock.calls.length > 0
        })
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'berry-bot-session-dsh',
            flavor: 'dsh',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: true,
            thinking: true,
            controlledByUser: false,
            agentSessionId: 'acp-session-1',
            permissionMode: 'default'
        })

        await resumeCommand.run(createContext(['berry-bot-session-dsh']))

        expect(handoffSessionToLocalMock).toHaveBeenCalledWith('berry-bot-session-dsh')
        expect(dispatchedBeforeHandoffCompleted).toBe(false)
        expect(runDshMock).toHaveBeenCalledWith({
            existingSessionId: 'berry-bot-session-dsh',
            workingDirectory: '/tmp/project',
            resumeSessionId: 'acp-session-1',
            startedBy: 'terminal',
            permissionMode: 'default',
            model: undefined
        })
    })

    it('rejects resuming an active AGY session (turn could start before handoff)', async () => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)

        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'berry-bot-session-agy',
            flavor: 'agy',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: true,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'agy-brain-1',
            model: 'gemini-3.1-pro',
            permissionMode: 'default'
        })

        try {
            await expect(resumeCommand.run(createContext(['berry-bot-session-agy']))).rejects.toThrow('process.exit:1')
            expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
            expect(runAgyMock).not.toHaveBeenCalled()
            expect(consoleErrorSpy).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('is active'))
        } finally {
            consoleErrorSpy.mockRestore()
            exitSpy.mockRestore()
        }
    })

    it('resumes an AGY target in remote mode instead of falling through to Cursor', async () => {
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'berry-bot-session-agy',
            flavor: 'agy',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'agy-brain-1',
            model: 'gemini-3.1-pro',
            effort: 'high',
            permissionMode: 'default'
        })

        await resumeCommand.run(createContext(['berry-bot-session-agy']))

        expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
        expect(runAgyMock).toHaveBeenCalledWith({
            existingSessionId: 'berry-bot-session-agy',
            workingDirectory: '/tmp/project',
            resumeSessionId: 'agy-brain-1',
            startedBy: 'terminal',
            permissionMode: 'default',
            startingMode: 'remote',
            model: 'gemini-3.1-pro',
            effort: 'high'
        })
    })

    it('resumes a DSH target through the DSH launcher instead of falling through to Cursor', async () => {
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'berry-bot-session-dsh',
            flavor: 'dsh',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'dsh-session-1',
        })

        await resumeCommand.run(createContext(['berry-bot-session-dsh']))

        expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
        expect(runDshMock).toHaveBeenCalledWith({
            existingSessionId: 'berry-bot-session-dsh',
            workingDirectory: '/tmp/project',
            resumeSessionId: 'dsh-session-1',
            startedBy: 'terminal',
            permissionMode: undefined,
            model: undefined
        })
    })

    it('hands off an active DSH target before starting its remote launcher', async () => {
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'berry-bot-session-dsh-active',
            flavor: 'dsh',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: true,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'dsh-session-active'
        })

        await resumeCommand.run(createContext(['berry-bot-session-dsh-active']))

        expect(handoffSessionToLocalMock).toHaveBeenCalledWith('berry-bot-session-dsh-active')
        expect(runDshMock).toHaveBeenCalledWith({
            existingSessionId: 'berry-bot-session-dsh-active',
            workingDirectory: '/tmp/project',
            resumeSessionId: 'dsh-session-active',
            startedBy: 'terminal',
            permissionMode: undefined,
            model: undefined
        })
    })

    it('resumes an inactive Claude target without handoff', async () => {
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'berry-bot-session-2',
            flavor: 'claude',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: '11111111-1111-4111-8111-111111111111',
            model: 'sonnet',
            effort: 'high',
            permissionMode: 'default'
        })

        await resumeCommand.run(createContext(['berry-bot-session-2']))

        expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
        // The hub clears a hub-authored archive before the reopen (#1911 guard).
        expect(prepareSessionForLocalResumeMock).toHaveBeenCalledWith('berry-bot-session-2')
        expect(prepareSessionForLocalResumeMock.mock.invocationCallOrder[0])
            .toBeLessThan(runClaudeMock.mock.invocationCallOrder[0]!)
        expect(runClaudeMock).toHaveBeenCalledWith({
            existingSessionId: 'berry-bot-session-2',
            workingDirectory: '/tmp/project',
            resumeSessionId: '11111111-1111-4111-8111-111111111111',
            startedBy: 'terminal',
            startingMode: 'local',
            permissionMode: 'default',
            model: 'sonnet',
            effort: 'high'
        })
    })

    it('resumes a Grok target in the native local TUI', async () => {
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'berry-bot-session-grok',
            flavor: 'grok',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'grok-session-1',
            model: 'grok-4.5',
            effort: 'low',
            permissionMode: 'plan'
        })

        await resumeCommand.run(createContext(['berry-bot-session-grok']))

        expect(runGrokMock).toHaveBeenCalledWith({
            existingSessionId: 'berry-bot-session-grok',
            workingDirectory: '/tmp/project',
            resumeSessionId: 'grok-session-1',
            startedBy: 'terminal',
            permissionMode: 'plan',
            startingMode: 'local',
            model: 'grok-4.5',
            effort: 'low'
        })
    })

    it('rejects an active Gemini target before handoff (no longer supported, leaves running session alone)', async () => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)

        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'berry-bot-session-gemini',
            flavor: 'gemini',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: true,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'gemini-conv-1',
            model: 'gemini-2.5-pro',
            permissionMode: 'default'
        })

        try {
            await expect(resumeCommand.run(createContext(['berry-bot-session-gemini']))).rejects.toThrow('process.exit:1')
            // Regression (#953): the gemini guard must fire BEFORE handoff so an
            // active Gemini session is not stopped and then left failing locally.
            expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
            expect(consoleErrorSpy).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('no longer supported'))
        } finally {
            consoleErrorSpy.mockRestore()
            exitSpy.mockRestore()
        }
    })

    it('fails before launching when the target belongs to another machine', async () => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)

        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'berry-bot-session-3',
            flavor: 'codex',
            directory: '/tmp/project',
            machineId: 'machine-2',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'codex-thread-1'
        })

        try {
            await expect(resumeCommand.run(createContext(['berry-bot-session-3']))).rejects.toThrow('process.exit:1')
            expect(runCodexMock).not.toHaveBeenCalled()
            expect(consoleErrorSpy).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('another machine'))
        } finally {
            consoleErrorSpy.mockRestore()
            exitSpy.mockRestore()
        }
    })

    it('resumes an inactive local target even when controlledByUser is sticky', async () => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)

        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'berry-bot-session-4',
            flavor: 'claude',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: true,
            agentSessionId: '11111111-1111-4111-8111-111111111111',
            permissionMode: 'default'
        })

        try {
            await resumeCommand.run(createContext(['berry-bot-session-4']))

            expect(exitSpy).not.toHaveBeenCalled()
            expect(consoleErrorSpy).not.toHaveBeenCalled()
            expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
            expect(runClaudeMock).toHaveBeenCalledWith(expect.objectContaining({
                existingSessionId: 'berry-bot-session-4',
                resumeSessionId: '11111111-1111-4111-8111-111111111111'
            }))
        } finally {
            consoleErrorSpy.mockRestore()
            exitSpy.mockRestore()
        }
    })

    it('uses the interactive picker when no session id is provided on a TTY', async () => {
        const originalIsTTY = process.stdin.isTTY
        Object.defineProperty(process.stdin, 'isTTY', {
            configurable: true,
            value: true
        })
        listResumableSessionsMock.mockResolvedValue([
            {
                sessionId: 'picked-session',
                flavor: 'codex',
                directory: '/tmp/project',
                machineId: 'machine-1',
                active: false,
                thinking: false,
                controlledByUser: false,
                agentSessionId: 'codex-thread-1',
                updatedAt: 2,
                name: 'Picked'
            }
        ])
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'picked-session',
            flavor: 'codex',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'codex-thread-1'
        })

        try {
            await resumeCommand.run(createContext([]))

            expect(renderMock).toHaveBeenCalledOnce()
            expect(getLocalResumeTargetMock).toHaveBeenCalledWith('picked-session')
            expect(runCodexMock).toHaveBeenCalledWith(expect.objectContaining({
                existingSessionId: 'picked-session',
                resumeSessionId: 'codex-thread-1'
            }))
        } finally {
            Object.defineProperty(process.stdin, 'isTTY', {
                configurable: true,
                value: originalIsTTY
            })
        }
    })

    it('resumes a Pi target with effort', async () => {
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'berry-bot-session-pi',
            flavor: 'pi',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'pi-session-123',
            model: 'deepseek-v3',
            effort: 'high',
            permissionMode: 'yolo'
        })

        await resumeCommand.run(createContext(['berry-bot-session-pi']))

        expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
        expect(runPiMock).toHaveBeenCalledWith({
            existingSessionId: 'berry-bot-session-pi',
            workingDirectory: '/tmp/project',
            resumeSessionId: 'pi-session-123',
            startedBy: 'terminal',
            // Pi has no local TUI input path, so resume defaults to remote control.
            startingMode: 'remote',
            model: 'deepseek-v3',
            effort: 'high'
        })
    })

    it('keeps the non-TTY fallback and asks for an explicit session id', async () => {
        const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)
        const originalIsTTY = process.stdin.isTTY
        Object.defineProperty(process.stdin, 'isTTY', {
            configurable: true,
            value: false
        })
        listResumableSessionsMock.mockResolvedValue([
            {
                sessionId: 'berry-bot-session-1',
                flavor: 'claude',
                directory: '/tmp/project',
                machineId: 'machine-1',
                active: false,
                thinking: false,
                controlledByUser: false,
                agentSessionId: 'claude-session-1',
                updatedAt: 1,
                promptTitle: 'Fix a redirect',
                firstUserMessage: 'Look at my browser'
            }
        ])

        try {
            await expect(resumeCommand.run(createContext([]))).rejects.toThrow('process.exit:1')
            expect(renderMock).not.toHaveBeenCalled()
            expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Fix a redirect  /tmp/project  berry-bot-session-1'))
            expect(consoleErrorSpy).toHaveBeenCalledWith(expect.any(String), 'Run: berry-bot resume <session-id>')
        } finally {
            Object.defineProperty(process.stdin, 'isTTY', {
                configurable: true,
                value: originalIsTTY
            })
            consoleLogSpy.mockRestore()
            consoleErrorSpy.mockRestore()
            exitSpy.mockRestore()
        }
    })

    describe('a session on a model of the hub\'s catalog', () => {
        const onCatalog = {
            sessionId: 'berry-bot-session-catalog',
            flavor: 'claude',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'claude-session-1',
            model: 'src_bbbbbbbb:made-up-model',
            permissionMode: 'default'
        }
        const originalStdin = Object.getOwnPropertyDescriptor(process, 'stdin')

        function stubStdin(isTTY: boolean): InstanceType<typeof PassThrough> {
            const stream = new PassThrough() as InstanceType<typeof PassThrough> & { isTTY?: boolean }
            stream.isTTY = isTTY
            Object.defineProperty(process, 'stdin', { value: stream, writable: true, configurable: true })
            return stream
        }

        beforeEach(() => {
            getLocalResumeTargetMock.mockResolvedValue(onCatalog)
            vi.spyOn(console, 'log').mockImplementation(() => {})
            vi.spyOn(console, 'error').mockImplementation(() => {})
            vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
                throw new Error(`process.exit:${code ?? 'undefined'}`)
            }) as never)
        })

        afterEach(() => {
            vi.restoreAllMocks()
            Object.defineProperty(process, 'stdin', originalStdin!)
        })

        function whatWasSaid(): { out: string; err: string } {
            return {
                out: vi.mocked(console.log).mock.calls.map((call) => call.join(' ')).join('\n'),
                err: vi.mocked(console.error).mock.calls.map((call) => call.join(' ')).join('\n'),
            }
        }

        it('is not resumed from a terminal without one saying so: it says what the session is on, why, and the way on', async () => {
            stubStdin(false)
            await expect(resumeCommand.run(createContext(['berry-bot-session-catalog']))).rejects.toThrow('process.exit:1')

            expect(runClaudeMock).not.toHaveBeenCalled()
            expect(prepareSessionForLocalResumeMock).not.toHaveBeenCalled()
            expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
            const { out, err } = whatWasSaid()
            // What it is on and why, then the way on.
            expect(out).toContain('src_bbbbbbbb:made-up-model')
            expect(out).toContain("a model of the hub's catalog")
            expect(out).toContain("Berry Bot's web or mobile app")
            expect(err).toContain('Not resumed')
            expect(err).toContain('berry-bot resume berry-bot-session-catalog --yolo')
        })

        it('is resumed with a flag that says not to ask (--yolo), as before otherwise', async () => {
            stubStdin(false)
            await resumeCommand.run(createContext(['berry-bot-session-catalog', '--yolo']))

            expect(runClaudeMock).toHaveBeenCalledWith(expect.objectContaining({ existingSessionId: 'berry-bot-session-catalog', startedBy: 'terminal', model: 'src_bbbbbbbb:made-up-model' }))
            expect(prepareSessionForLocalResumeMock).toHaveBeenCalledWith('berry-bot-session-catalog')
            // Said all the same, so that what happens next is no surprise.
            expect(whatWasSaid().out).toContain("a model of the hub's catalog")
        })

        it('is asked on a terminal: a no leaves it, a yes goes on', async () => {
            const no = stubStdin(true)
            no.end('n\n')
            await resumeCommand.run(createContext(['berry-bot-session-catalog']))
            expect(runClaudeMock).not.toHaveBeenCalled()
            expect(whatWasSaid().out).toMatch(/Not resumed\./)

            runClaudeMock.mockClear()
            const yes = stubStdin(true)
            yes.end('yes\n')
            await resumeCommand.run(createContext(['berry-bot-session-catalog']))
            expect(runClaudeMock).toHaveBeenCalledTimes(1)
            expect(prepareSessionForLocalResumeMock).toHaveBeenCalledTimes(1)
        })

        it('the question alone: an input that ends without an answer (Ctrl+D at the prompt, an input that closes) is answered no, not left waiting', async () => {
            const input = new PassThrough()
            input.end()
            const output = new PassThrough()
            output.resume()
            const outcome = await Promise.race([
                askToResumeAnyway(input as unknown as NodeJS.ReadableStream, output as unknown as NodeJS.WritableStream).then(
                    (answer) => `answered ${answer}`, (error) => `threw ${String(error)}`
                ),
                new Promise<string>((resolve) => setTimeout(() => resolve('still waiting for an answer that cannot come'), 1_500)),
            ])
            expect(outcome).toBe('answered false')
        })

        it('Ctrl+D at the question leaves the session not resumed and the command finished', async () => {
            // What Ctrl+D is on a terminal: the input ends while the question stands.
            stubStdin(true).end()
            const outcome = await Promise.race([
                resumeCommand.run(createContext(['berry-bot-session-catalog'])).then(() => 'finished', (error) => `finished with: ${String(error)}`),
                new Promise<string>((resolve) => setTimeout(() => resolve('still running'), 1_500)),
            ])
            expect(outcome).toBe('finished')
            expect(runClaudeMock).not.toHaveBeenCalled()
            expect(prepareSessionForLocalResumeMock).not.toHaveBeenCalled()
            expect(whatWasSaid().out).toMatch(/Not resumed\./)
        })

        it('is resumed without a word when its model is one of this machine\'s own', async () => {
            stubStdin(false)
            getLocalResumeTargetMock.mockResolvedValue({ ...onCatalog, sessionId: 'berry-bot-session-own', model: 'made-up-model' })
            await resumeCommand.run(createContext(['berry-bot-session-own']))
            expect(runClaudeMock).toHaveBeenCalledTimes(1)
            getLocalResumeTargetMock.mockResolvedValue({ ...onCatalog, sessionId: 'berry-bot-session-own-dsh', flavor: 'dsh', model: '["deepseek-official","m1"]' })
            await resumeCommand.run(createContext(['berry-bot-session-own-dsh']))
            expect(runDshMock).toHaveBeenCalledTimes(1)
            getLocalResumeTargetMock.mockResolvedValue({ ...onCatalog, sessionId: 'berry-bot-session-legacy', model: null })
            await resumeCommand.run(createContext(['berry-bot-session-legacy']))
            expect(runClaudeMock).toHaveBeenCalledTimes(2)
            expect(whatWasSaid()).toEqual({ out: '', err: '' })
        })

        it('a session that cannot be resumed here anyway (it belongs to another machine) is told that, not asked about its model first', async () => {
            stubStdin(false)
            getLocalResumeTargetMock.mockResolvedValue({ ...onCatalog, sessionId: 'berry-bot-session-elsewhere', machineId: 'machine-2' })
            await expect(resumeCommand.run(createContext(['berry-bot-session-elsewhere']))).rejects.toThrow('process.exit:1')
            // The refusal that was always there, and no question about a model that cannot be used from here either way.
            const { out, err } = whatWasSaid()
            expect(err).toContain('Session belongs to another machine (machine-2)')
            expect(out).not.toMatch(/a model of the hub's catalog/)
            expect(err).not.toMatch(/Resume it here anyway|berry-bot resume berry-bot-session-elsewhere --yolo/)
            expect(runClaudeMock).not.toHaveBeenCalled()
        })

        it('nor is one whose directory is gone, nor one already in the hands of a local terminal', async () => {
            stubStdin(false)
            existsSyncMock.mockReturnValue(false)
            getLocalResumeTargetMock.mockResolvedValue({ ...onCatalog, sessionId: 'berry-bot-session-gone-dir' })
            await expect(resumeCommand.run(createContext(['berry-bot-session-gone-dir']))).rejects.toThrow('process.exit:1')
            expect(whatWasSaid().err).toContain('Session directory does not exist')
            expect(whatWasSaid().out).not.toMatch(/a model of the hub's catalog/)
            existsSyncMock.mockReturnValue(true)

            getLocalResumeTargetMock.mockResolvedValue({ ...onCatalog, sessionId: 'berry-bot-session-taken', active: true, controlledByUser: true })
            await expect(resumeCommand.run(createContext(['berry-bot-session-taken']))).rejects.toThrow('process.exit:1')
            expect(whatWasSaid().err).toContain('already controlled by a local terminal')
            expect(whatWasSaid().out).not.toMatch(/a model of the hub's catalog/)
            expect(runClaudeMock).not.toHaveBeenCalled()
        })

        it('a dsh session on a route of the catalog is said so too, and not resumed without one saying so', async () => {
            stubStdin(false)
            getLocalResumeTargetMock.mockResolvedValue({ ...onCatalog, sessionId: 'berry-bot-session-dsh-catalog', flavor: 'dsh', model: '["berry-bbbbbbbb","m1"]' })
            await expect(resumeCommand.run(createContext(['berry-bot-session-dsh-catalog']))).rejects.toThrow('process.exit:1')
            expect(runDshMock).not.toHaveBeenCalled()
            expect(whatWasSaid().out).toContain('berry-bbbbbbbb')
        })
    })
})
