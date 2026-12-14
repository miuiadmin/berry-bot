import chalk from 'chalk'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { catalogModelValue, type CatalogModelValue } from '@/agentModelConfig/catalogResume'
import type { LocalResumeTarget, ResumableSession } from '@berry/protocol'
import type {
    PermissionModeOf,
    Flavors
} from '@berry/protocol/types'
import { ApiClient } from '@/api/api'
import type { ReasoningEffort } from '@/codex/appServerTypes'
import { authAndSetupMachineIfNeeded } from '@/ui/auth'
import { initializeToken } from '@/ui/tokenInit'
import { maybeAutoStartServer } from '@/utils/autoStartServer'
import { getResumeSessionName } from '@/ui/ink/resumeSessionPickerState'
import type { CommandDefinition } from './types'

function formatSessionLine(session: ResumableSession, index: number): string {
    const name = getResumeSessionName(session)
    const state = session.active
        ? session.controlledByUser ? 'local' : 'remote'
        : 'inactive'
    return `${index + 1}. ${session.flavor.padEnd(8)} ${state.padEnd(8)} ${name}  ${session.directory}  ${session.sessionId}`
}

export async function selectResumableSession(sessions: ResumableSession[]): Promise<string> {
    const [{ default: React }, { render }, { ResumeSessionPicker }] = await Promise.all([
        import('react'), import('ink'), import('@/ui/ink/ResumeSessionPicker')
    ])
    return await new Promise<string>((resolve, reject) => {
        let settled = false
        const complete = (callback: () => void) => {
            if (settled) return
            settled = true
            instance.unmount()
            callback()
        }
        const instance = render(React.createElement(ResumeSessionPicker, {
            sessions,
            onSelect: (sessionId: string) => complete(() => resolve(sessionId)),
            onCancel: () => complete(() => reject(new Error('Selection cancelled')))
        }), {
            patchConsole: false,
            exitOnCtrlC: false
        })
    })
}

function assertTargetMachine(target: LocalResumeTarget, machineId: string): void {
    if (!target.machineId) {
        throw new Error('Session metadata missing machine id')
    }
    if (target.machineId !== machineId) {
        throw new Error(`Session belongs to another machine (${target.machineId})`)
    }
}

function assertDirectoryExists(target: LocalResumeTarget): void {
    if (!existsSync(target.directory)) {
        throw new Error(`Session directory does not exist: ${target.directory}`)
    }
}

async function dispatchLocalResume(target: LocalResumeTarget): Promise<void> {
    const base = {
        existingSessionId: target.sessionId,
        workingDirectory: target.directory,
        resumeSessionId: target.agentSessionId,
        startedBy: 'terminal' as const,
        permissionMode: target.permissionMode
    }

    if (target.flavor === 'claude') {
        const { runClaude } = await import('@/claude/runClaude')
        await runClaude({
            existingSessionId: base.existingSessionId,
            workingDirectory: base.workingDirectory,
            resumeSessionId: base.resumeSessionId,
            startedBy: base.startedBy,
            permissionMode: base.permissionMode as PermissionModeOf<typeof Flavors.claude> | undefined,
            startingMode: 'local',
            model: target.model ?? undefined,
            effort: target.effort ?? undefined
        })
        return
    }

    if (target.flavor === 'codex') {
        const { runCodex } = await import('@/codex/runCodex')
        await runCodex({
            existingSessionId: base.existingSessionId,
            workingDirectory: base.workingDirectory,
            resumeSessionId: base.resumeSessionId,
            startedBy: base.startedBy,
            permissionMode: base.permissionMode as PermissionModeOf<typeof Flavors.codex> | undefined,
            model: target.model ?? undefined,
            modelReasoningEffort: (target.modelReasoningEffort ?? undefined) as ReasoningEffort | undefined,
            collaborationMode: target.collaborationMode
        })
        return
    }

    if (target.flavor === 'gemini') {
        throw new Error('Gemini CLI is no longer supported and cannot be resumed (Google sunset the consumer Gemini CLI on 2026-06-18). The session history remains viewable in the web UI.')
    }

    if (target.flavor === 'hermes') {
        const { runHermes } = await import('@/hermes/runHermes')
        await runHermes({
            existingSessionId: base.existingSessionId,
            workingDirectory: base.workingDirectory,
            resumeSessionId: base.resumeSessionId,
            startedBy: base.startedBy,
            permissionMode: base.permissionMode as PermissionModeOf<typeof Flavors.hermes> | undefined,
            startingMode: 'remote'
        })
        return
    }

    if (target.flavor === 'berry') {
        const { runBerry } = await import('@/berry/runBerry')
        await runBerry({
            existingSessionId: base.existingSessionId,
            workingDirectory: base.workingDirectory,
            resumeSessionId: base.resumeSessionId,
            startedBy: base.startedBy,
            permissionMode: base.permissionMode as PermissionModeOf<typeof Flavors.berry> | undefined,
            startingMode: 'remote',
            // Mirror the dsh branch: the stored model re-flows as the
            // spawn-time BERRY_AGENT_MODEL lever (berry reads it only at
            // process start), so a resumed session keeps its model.
            model: target.model ?? undefined
        })
        return
    }

    if (target.flavor === 'zcode') {
        // Late import with a folded template-literal specifier: bundlers
        // resolve '@/zcode/runZcode' and embed it, while tsc leaves the
        // dynamic target unchecked so this shell compiles before the
        // cli/src/zcode internals land (same gating as commands/zcode.ts).
        const { runZcode } = await import(`@/zcode/${'runZcode'}`)
        // ZCode is remote-only (its command parser forces remote mode); the
        // stored permissionMode maps onto ZCODE_ACP_MODE at spawn and the
        // stored model re-flows through the config-options rail, so a resumed
        // session keeps both levers (berry branch pattern).
        await runZcode({
            existingSessionId: base.existingSessionId,
            workingDirectory: base.workingDirectory,
            resumeSessionId: base.resumeSessionId,
            startedBy: base.startedBy,
            permissionMode: base.permissionMode as PermissionModeOf<typeof Flavors.zcode> | undefined,
            startingMode: 'remote',
            model: target.model ?? undefined
        })
        return
    }

    if (target.flavor === 'opencode') {
        const { runOpencode } = await import('@/opencode/runOpencode')
        await runOpencode({
            existingSessionId: base.existingSessionId,
            workingDirectory: base.workingDirectory,
            resumeSessionId: base.resumeSessionId,
            startedBy: base.startedBy,
            permissionMode: base.permissionMode as PermissionModeOf<typeof Flavors.opencode> | undefined,
            startingMode: 'local',
            model: target.model ?? undefined
        })
        return
    }

    if (target.flavor === 'grok') {
        const { runGrok } = await import('@/grok/runGrok')
        await runGrok({
            existingSessionId: base.existingSessionId,
            workingDirectory: base.workingDirectory,
            resumeSessionId: base.resumeSessionId,
            startedBy: base.startedBy,
            permissionMode: base.permissionMode as PermissionModeOf<typeof Flavors.grok> | undefined,
            startingMode: 'local',
            model: target.model ?? undefined,
            effort: target.effort ?? undefined
        })
        return
    }

    if (target.flavor === 'kimi') {
        const { runKimi } = await import('@/kimi/runKimi')
        await runKimi({
            existingSessionId: base.existingSessionId,
            workingDirectory: base.workingDirectory,
            resumeSessionId: base.resumeSessionId,
            startedBy: base.startedBy,
            permissionMode: base.permissionMode as PermissionModeOf<typeof Flavors.kimi> | undefined,
            startingMode: 'local',
            model: target.model ?? undefined,
            effort: target.effort ?? undefined
        })
        return
    }

    if (target.flavor === 'agy') {
        const { runAgy } = await import('@/agy/runAgy')
        await runAgy({
            existingSessionId: base.existingSessionId,
            workingDirectory: base.workingDirectory,
            resumeSessionId: base.resumeSessionId,
            startedBy: base.startedBy,
            permissionMode: base.permissionMode as PermissionModeOf<typeof Flavors.agy> | undefined,
            startingMode: 'remote',
            model: target.model ?? undefined,
            effort: target.effort ?? undefined,
        })
        return
    }

    if (target.flavor === 'copilot') {
        const { runCopilot } = await import('@/copilot/runCopilot')
        await runCopilot({
            existingSessionId: base.existingSessionId,
            workingDirectory: base.workingDirectory,
            resumeSessionId: base.resumeSessionId,
            startedBy: base.startedBy,
            permissionMode: base.permissionMode as PermissionModeOf<typeof Flavors.copilot> | undefined,
            startingMode: 'local',
            model: target.model ?? undefined,
            effort: target.effort ?? undefined,
            copilotAgentMode: target.copilotAgentMode
        })
        return
    }

    if (target.flavor === 'pi') {
        const { runPi } = await import('@/pi/runPi')
        await runPi({
            existingSessionId: base.existingSessionId,
            workingDirectory: base.workingDirectory,
            resumeSessionId: base.resumeSessionId,
            startedBy: base.startedBy,
            // Pi runs as `pi --mode rpc` with piped stdio and no local TUI input
            // path, so 'local' would advertise local-control that cannot be used
            // and hide/reject remote-only controls until a web switch.
            startingMode: 'remote',
            model: target.model ?? undefined,
            effort: target.effort ?? undefined,
        })
        return
    }

    if (target.flavor === 'dsh') {
        const { runDsh } = await import('@/dsh/runDsh')
        // dsh is remote-only (its command parser forces remote mode); the
        // stored mode and model flow through the shared ACP launch path.
        await runDsh({
            existingSessionId: base.existingSessionId,
            workingDirectory: base.workingDirectory,
            resumeSessionId: base.resumeSessionId,
            startedBy: base.startedBy,
            permissionMode: base.permissionMode as PermissionModeOf<typeof Flavors.dsh> | undefined,
            model: target.model ?? undefined,
            // Seed the stored reasoning effort like the web reopen path does
            // (the launcher adopts the agent's live level when none is stored).
            modelReasoningEffort: target.modelReasoningEffort ?? undefined
        })
        return
    }

    const { runCursor } = await import('@/cursor/runCursor')
    await runCursor({
        existingSessionId: base.existingSessionId,
        workingDirectory: base.workingDirectory,
        resumeSessionId: base.resumeSessionId,
        startedBy: base.startedBy,
        permissionMode: base.permissionMode as PermissionModeOf<typeof Flavors.cursor> | undefined,
        model: target.model ?? undefined
    })
}

async function resolveSessionId(api: ApiClient, machineId: string, args: string[]): Promise<string> {
    const explicit = args[0]
    if (explicit) {
        return explicit
    }

    const sessions = await api.listResumableSessions(machineId)
    if (sessions.length === 0) {
        throw new Error('No resumable sessions found for this machine')
    }

    if (!process.stdin.isTTY) {
        for (const [index, session] of sessions.entries()) {
            console.log(formatSessionLine(session, index))
        }
        throw new Error('Run: berry-bot resume <session-id>')
    }

    return await selectResumableSession(sessions)
}

/**
 * Checks and control handoff shared by `berry-bot resume` and `berry-bot claude --resume`
 * before the local launcher reopens `target.sessionId`. Rejects targets that
 * cannot be reopened here; hands an active remote session over to this
 * terminal so only one process ever drives the conversation.
 */
/**
 * Why a session cannot be resumed on this machine at all, whoever answers
 * whatever: said before anything else is said or asked about it (such as
 * whether to resume a session that is on a model of the hub's catalog).
 * Asks for nothing and changes nothing — the handoff and the unarchiving
 * stay with `prepareLocalResume`.
 */
export function assertSessionResumableHere(target: LocalResumeTarget, machineId: string): void {
    assertTargetMachine(target, machineId)
    assertDirectoryExists(target)

    // Gemini CLI is no longer launchable (Google sunset the consumer
    // Gemini CLI on 2026-06-18). Reject BEFORE the handoff below so an
    // active Gemini session is left running/readable rather than being
    // stopped by handoffSessionToLocal and then failing locally.
    if (target.flavor === 'gemini') {
        throw new Error('Gemini CLI is no longer supported and cannot be resumed (Google sunset the consumer Gemini CLI on 2026-06-18). The session history remains viewable in the web UI.')
    }

    // Shared Codex sessions support concurrent clients; no ownership handoff.
    if (target.flavor === 'codex') {
        return
    }

    if (target.active && target.controlledByUser) {
        throw new Error(`Session is already controlled by a local terminal (/sessions/${target.sessionId})`)
    }

    // AGY is remote-only with per-turn spawns: an in-flight turn cannot
    // be handed off (the whole-session abort would discard the prompt
    // without the interrupt handler's consume+restore recovery). Reject
    // while ACTIVE, not just thinking: keepalive-delivered thinking is a
    // volatile snapshot, and a turn can start (or its update be missed)
    // between the fetch above and the handoff request below.
    if (target.flavor === 'agy' && target.active) {
        throw new Error('Antigravity is active. Stop it before resuming.')
    }
}

export async function prepareLocalResume(api: ApiClient, target: LocalResumeTarget, machineId: string): Promise<void> {
    assertSessionResumableHere(target, machineId)

    // Shared Codex sessions support concurrent clients; no ownership handoff.
    if (target.flavor === 'codex') {
        return
    }

    if (target.active) {
        await api.handoffSessionToLocal(target.sessionId)
    } else {
        // An inactive row may carry a hub archive that existing-session
        // bootstrap refuses; the hub clears it for this intentional revive.
        await api.prepareSessionForLocalResume(target.sessionId)
    }
}

/** The flags that say "do not ask" (Claude Code's permission bypass): a session resumed with one of them is not asked about its model either. */
export const RESUME_DONT_ASK_FLAGS: ReadonlySet<string> = new Set(['--yolo', '--dangerously-skip-permissions'])

/** What is said of a session that is on a model of the hub's catalog before a terminal resumes it. */
export function catalogModelNotice(sessionId: string, value: CatalogModelValue): string {
    return `Session ${sessionId} is on "${value.model}", a model of the hub's catalog (gateway ${value.sourceId}; recorded as ${value.stored}). `
        + 'A terminal cannot start it the way the catalog means it: resumed here, that model goes to this machine\'s own '
        + `${value.agent} as it is written, which does not know it. `
        + 'Open the session from Berry Bot\'s web or mobile app instead, or switch its model to one of this machine\'s own first.'
}

/**
 * Ask on the terminal whether to go on anyway; anything but a yes is a no.
 * That includes the question ending without an answer — Ctrl+D at the
 * prompt (the input ends), the input closing, Ctrl+C — which must not leave
 * the command waiting for an answer that cannot come.
 */
export function askToResumeAnyway(
    input: NodeJS.ReadableStream = process.stdin,
    output: NodeJS.WritableStream = process.stdout
): Promise<boolean> {
    return new Promise((resolve) => {
        const rl = createInterface({ input, output })
        let settled = false
        const answerWith = (answer: boolean): void => {
            if (settled) return
            settled = true
            rl.close()
            resolve(answer)
        }
        rl.question('Resume it here anyway? [y/N] ', (answer) => answerWith(/^y(es)?$/i.test(answer.trim())))
        rl.on('close', () => answerWith(false))
        rl.on('SIGINT', () => answerWith(false))
    })
}

/**
 * Whether a session on a catalog model is resumed here anyway: a flag that
 * says not to ask says yes; where nobody can be asked (no terminal) the
 * answer is no. `asked` says whether the question was put at all.
 */
export async function confirmCatalogModelResume(
    args: readonly string[],
    ask: () => Promise<boolean> = askToResumeAnyway,
    dontAsk: boolean = args.some((arg) => RESUME_DONT_ASK_FLAGS.has(arg))
): Promise<{ confirmed: boolean; asked: boolean }> {
    if (dontAsk) return { confirmed: true, asked: false }
    if (!process.stdin.isTTY) return { confirmed: false, asked: false }
    return { confirmed: await ask(), asked: true }
}

export interface CatalogModelResumeOptions {
    /**
     * Whether the flags that say not to ask were given. By default that is
     * read from `args`; a command that consumes those flags itself says so.
     */
    dontAsk?: boolean
    /** The command that resumes the session here without asking: said when nobody could be asked. */
    wayOn?: string
}

/** The flags that say not to ask among what a command was given — only what came before `--`, since what follows is another program's. */
export function dontAskFlagGiven(commandArgs: readonly string[]): boolean {
    const separator = commandArgs.indexOf('--')
    const own = separator === -1 ? commandArgs : commandArgs.slice(0, separator)
    return own.some((arg) => RESUME_DONT_ASK_FLAGS.has(arg))
}

/**
 * Say it when the session to be resumed here is on a model of the hub's
 * catalog, and say whether to go on: only once that is confirmed. Without a
 * terminal to confirm on the session is not resumed, and the way on is said.
 */
export async function checkCatalogModelBeforeLocalResume(target: LocalResumeTarget, args: readonly string[], options: CatalogModelResumeOptions = {}): Promise<boolean> {
    const onCatalog = catalogModelValue(target.flavor, target.model)
    if (!onCatalog) return true
    console.log(chalk.yellow(catalogModelNotice(target.sessionId, onCatalog)))
    const { confirmed, asked } = await confirmCatalogModelResume(args, askToResumeAnyway, options.dontAsk ?? dontAskFlagGiven(args))
    if (confirmed) return true
    if (asked) {
        console.log(chalk.gray('Not resumed.'))
        return false
    }
    throw new Error(`Not resumed: no terminal to confirm on. To resume it here anyway: ${options.wayOn ?? `berry-bot resume ${target.sessionId} --yolo`}`)
}

export const resumeCommand: CommandDefinition = {
    name: 'resume',
    requiresRuntimeAssets: true,
    run: async ({ commandArgs }) => {
        try {
            await initializeToken()
            await maybeAutoStartServer()
            const { machineId } = await authAndSetupMachineIfNeeded()
            const api = await ApiClient.create()
            const sessionId = await resolveSessionId(api, machineId, commandArgs)
            const target = await api.getLocalResumeTarget(sessionId)
            // What keeps it from being resumed here at all is said first; the model it is on, next.
            assertSessionResumableHere(target, machineId)

            if (!(await checkCatalogModelBeforeLocalResume(target, commandArgs))) return
            await prepareLocalResume(api, target, machineId)
            await dispatchLocalResume(target)
        } catch (error) {
            console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
            if (process.env.DEBUG) {
                console.error(error)
            }
            process.exit(1)
        }
    }
}
