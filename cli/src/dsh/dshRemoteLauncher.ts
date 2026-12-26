import React from 'react'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { DshResumeProbe, DshResumeProof } from '@berry/protocol/rpcMethods'
import { DeleteMessagesRpcRequestSchema, RPC_METHODS } from '@berry/protocol'
import { runDshNativeDelete } from './utils/dshNativeDeleteHelper'
import { logger } from '@/ui/logger'
import { configuration } from '@/configuration'
import { convertAgentMessage } from '@/agent/messageConverter'
import type { AgentMessage, McpServerStdio, PromptContent } from '@/agent/types'
import {
    RemoteLauncherBase,
    type RemoteLauncherDisplayContext,
    type RemoteLauncherExitReason
} from '@/modules/common/remote/RemoteLauncherBase'
import { RemoteModeDisplay } from '@/ui/ink/RemoteModeDisplay'
import { AcpPermissionHandler } from '@/modules/common/permission/AcpPermissionHandler'
import type { PermissionMode } from '@berry/protocol/types'
import { isAcpIndeterminateError, isAcpNotDispatchedError } from '@/agent/backends/acp/AcpStdioTransport'
import type { AcpConfigOptionDescriptor } from '@/agent/backends/acp'
import type { DeliveryAssertionOutcome } from '@/api/deliveryAssertions'
import { buildBerryMcpBridge } from '@/codex/utils/buildBerryMcpBridge'
import { isPeerToolsDisabled, withPeerToolsPreference } from '@/modules/common/peerTools'
import { createDshBackend } from './utils/dshBackend'
import { shouldUseDshNativeQuestions, startDshQuestionBridge, type DshQuestionBridge } from './utils/dshQuestionBridge'
import {
    shouldUseDshAssistantStream,
    startDshAssistantStreamBridge,
    type DshAssistantStreamBridge,
    type DshAssistantStreamEvent,
    type DshAssistantStreamNotice
} from './utils/dshAssistantStreamBridge'
import {
    managedDshOverlayPath,
    withCatalogDshOverlayEnv,
    withDshManagedModelConfigEnv,
} from '@/agentModelConfig/dshEnv'
import { buildDshPromptContent } from './utils/dshPromptContent'
import { DshReloadGate } from './utils/dshReloadGate'
import { readDshLaunchFingerprint } from './utils/dshProfileFingerprint'
import { preflightCatalogOverlayBeforeHandoff, readCatalogOverlayInfo } from './utils/dshOverlayPreflight'
import {
    classifyDshTurnFailure,
    delayUnlessAborted,
    DSH_DEFAULT_TURN_RETRIES,
    describeDshTurnFailure,
    dshTurnFailureHint,
    DSH_TURN_RETRY_MAX_ATTEMPT_MS,
    resolveDshTurnRetries,
    turnRetryDelayMs
} from './utils/dshTurnFailure'
import type { DshSession } from './session'
import { recordText } from '@/api/agentRecordFile';
import {
    PROMPT_NOT_RECORDED_NOTICE,
    PromptDelivery,
    PromptSendSettler,
    promptNotSentNotice,
    promptOutcomeUnknownNotice
} from '@/api/promptDelivery';
import type { CollectedQueueBatch } from '@/utils/MessageQueue2';
import type { PromptHandBack } from '@/api/promptDelivery';
import type { DshMode } from './types'

/**
 * Readiness handshake for the ListDshModels catalog RPC (registered once per
 * launcher in runMainLoop). A pending placeholder is armed BEFORE the
 * awaited bridge build and again at the top of every respawn, so a picker
 * query that arrives in those windows parks instead of eating a terminal
 * error (or stale metadata off a dying backend); each establishment adopts
 * the pending handshake, rebinds it to its own backend, and settles it —
 * and a respawn that fails settles it with the failure instead of hanging
 * forever. The backend of the establishment that resolves the promise
 * travels with it: the handler must query metadata on the backend that
 * captured that session, which a respawn swap keeps visible to parked
 * queries.
 */
type DshModelsReadiness = {
    /** Backend of the establishment that settles `promise`; null while the
     * handshake is a pre-establishment placeholder (establishBackend rebinds
     * it before the promise can ever resolve). */
    backend: ReturnType<typeof createDshBackend> | null
    promise: Promise<string>
    resolve: (acpSessionId: string) => void
    reject: (error: unknown) => void
    /** True once resolve/reject ran: a settled handshake can never re-arm,
     * so the next establishment replaces the object instead of adopting it. */
    settled: boolean
}

type DshPreparedBackend = {
    backend: ReturnType<typeof createDshBackend>
    fingerprint: string
    catalogSeq: number
    catalogFixedProxy: boolean
    generation: string
    catalogRevision: number | null
}

/**
 * A hub reservation that could not be confirmed is retried only with
 * evidence (the hub positively moved the row back to 'queued' on this
 * connection) and only this many times, with these backoff delays, inside
 * the same batch: no requeue, so sibling messages never merge into the
 * retry and the budget never resets. Each retry re-asks the hub before any
 * native write, so a row the hub no longer holds is never re-sent. After
 * the budget the row is marked indeterminate — explicitly cancellable and
 * retryable from the hub — instead of being dropped un-ACKed, which would
 * orphan it there.
 */
const DSH_RESERVE_RETRY_DELAYS_MS = [1_000, 4_000, 15_000]

/**
 * A prompt that could not be written down before sending is handed back and brought again on every heartbeat; while
 * the cause lasts (a full disk) each attempt fails the same way. The transcript is told this often, and no more.
 */

/** The hub did not confirm this turn's reservation; nothing was written to
 * the native session. Marked with a private symbol, not matched by text: a
 * provider's own error prose must never read as this signal. */
const DSH_RESERVE_REFUSED_SYMBOL = Symbol('dsh-reserve-refused')

function markReserveRefused(error: Error): Error {
    Object.defineProperty(error, DSH_RESERVE_REFUSED_SYMBOL, { value: true })
    return error
}

function isReserveRefused(error: unknown): boolean {
    return typeof error === 'object' && error !== null && DSH_RESERVE_REFUSED_SYMBOL in error
}

/** Said where a session is opened before its id could be written down for good. */
const DSH_BINDING_UNSAVED = 'DSH session ID was not saved to Berry Bot; refusing to send messages without a durable session binding'

/** Marks that error, so the launcher tells it from any other its first establishment fails with (`dropUnopenedBackend`). */
const DSH_BINDING_UNSAVED_SYMBOL = Symbol('dsh-binding-unsaved')

function bindingUnsavedError(): Error {
    return Object.defineProperty(new Error(DSH_BINDING_UNSAVED), DSH_BINDING_UNSAVED_SYMBOL, { value: true })
}

function isBindingUnsaved(error: unknown): boolean {
    return typeof error === 'object' && error !== null && DSH_BINDING_UNSAVED_SYMBOL in error
}

export class DshRemoteLauncher extends RemoteLauncherBase {
    private backend: ReturnType<typeof createDshBackend> | null = null
    private permissionHandler: AcpPermissionHandler | null = null
    private abortController = new AbortController()
    /** Set when abort closed the ACP session (close-path cancels only — the
     * standard session/cancel notification keeps the session alive), or when
     * a terminal session-gone rejection for the current binding is detected as
     * an implicit session end (see the prompt catch in runMainLoop). */
    private acpSessionEnded = false
    /** A session/cancel was issued on the current ACP session's life and no
     * (re)establishment has happened since. Custom dsh wrappers may CLOSE the
     * session on session/cancel without exiting; this flag is what makes the
     * next session-gone prompt rejection attributable to that cancel. */
    private cancelSinceEstablishment = false
    /** In-flight abort; queued prompts await it so none races the session close. */
    private abortCompletion: Promise<void> | null = null
    /** Bumped at the top of every handleAbort; lets the respawn branch detect
     *  an abort that landed while the replacement session was being created. */
    private abortGeneration = 0
    private currentBackendModel: string | null = null
    /** Live reasoning-effort preference ('' = Provider default); re-applied on respawn. */
    private currentReasoningEffort: string | null = null
    /** 上一次请求的档位（收敛前）：模型不支持 `max` 时，请求每轮都是 `max`，用它对账避免每轮重发一次。 */
    private lastRequestedEffort: string | null = null
    /** True after a model switch: dsh records the new route as a bare
     * `{provider, model}` selection, which drops the session's reasoning
     * effort back to the new model's default — so the next effort apply must
     * hit the wire even when the preference itself is unchanged. */
    private effortResetByModelSwitch = false
    /** Server default captured at session creation, before any override. */
    private initialBackendModel: string | null = null
    /** ACP session id on the CURRENT backend — swapped by every respawn so
     * the main loop, abort path, and catalog RPC never act on a stale one. */
    private acpSessionId: string | null = null
    private modelsReadiness: DshModelsReadiness | null = null
    /** Guards against concurrent backend rebuilds. Every caller awaits its
     * own rebuild inside the main loop, so nothing races it today; the flag
     * only tells `kill()` whether a rebuild is on the wire. */
    private respawnInProgress = false
    /** True while no establishment of this launcher has seen the session's id written down for good: a respawn
     * must not go on without it (`establishBackend`, `dropUnopenedBackend`). */
    private bindingUnconfirmed = false
    /** Serializes active-session message deletion with turns and respawns. */
    private deleteInFlight = false
    /** Berry Bot MCP bridge HTTP server; mounted into every (re)established session. */
    private happyServer: { stop: () => void } | null = null
    private questionBridge: DshQuestionBridge | null = null
    private readonly questionTokens = new WeakMap<NonNullable<DshRemoteLauncher['backend']>, string>()
    /** DSH live-stream sidecar bridge (`agent/assistant-stream` + retry/compaction notices). */
    private assistantStreamBridge: DshAssistantStreamBridge | null = null
    private readonly assistantStreamTokens = new WeakMap<NonNullable<DshRemoteLauncher['backend']>, string>()
    /** Minimum-interval pacing for the sidecar's progress notices (retry can fire per backoff step). */
    private readonly streamNoticeSaidAt = new Map<string, number>()
    /** ACP form of the berry-bot MCP bridge servers (name/command/args/env). */
    private acpMcpServers: McpServerStdio[] = []
    /** Answers, right before a message is dispatched, whether the dsh child
     * must be replaced first (its profile changed on disk, or dsh asked for
     * a restart); see utils/dshReloadGate. Null outside a launch. */
    private reloadGate: DshReloadGate | null = null
    /** A failed cutover must not reconnect by silently creating a blank DSH session. */
    private pendingHandoffSessionId: string | null = null
    /** The current child can only restore the pinned id through legacy
     * `session/load` (a planned handoff accepted a load-only candidate);
     * crash recovery must try load before assuming resume. */
    /** The child being retired by an in-flight planned handoff: it already
     * received session/close, and kill()/teardown must still reach it while
     * `backend` is temporarily null. */
    private retiringBackend: ReturnType<typeof createDshBackend> | null = null
    private retiringPermissionHandler: AcpPermissionHandler | null = null
    /** Path to the model catalog's DSH route overlay when a launch plan is active. */
    private catalogOverlayPath: string | null = null
    /** `llm-pi-ai` provider names present in the overlay that started the current backend. */
    private launchedPiAiRoutes: Set<string> = new Set()
    /** Bumped whenever `set-session-config` supplies a new DSH launch plan
     * (the route table and keys on disk/env changed); a dsh process started
     * before that does not know the new routes. */
    private catalogLaunchSeq = 0
    /** Value of `catalogLaunchSeq` when the current backend was spawned. */
    private unconfirmedRetirement: ReturnType<typeof createDshBackend> | null = null
    private launchedCatalogSeq = 0
    private pendingCatalogFixedProxy = false
    private launchedCatalogFixedProxy = false
    /** The catalog revisions of the pending plan and of the one the current
     * backend was started with (diagnostics only). */
    private pendingCatalogRevision: number | null = null
    private launchedCatalogRevision: number | null = null
    /** How many times a turn that failed before issuing any tool call is sent
     * again when the failure reads as transient (see utils/dshTurnFailure). */
    private readonly turnRetries: number
    private readonly waitBeforeTurnRetry: (ms: number, signal: AbortSignal) => Promise<void>
    /** Clock for how long a prompt attempt ran (tests pass their own). */
    private readonly now: () => number
    /** A tool call went out during the prompt attempt in flight. A failed
     * attempt that issued one did something in the world, so it is never sent
     * again — only the model's own request is, and that is dsh's retry. */
    private attemptIssuedToolCall = false
    /** How a prompt that did not end in DSH having it is accounted for (`PromptDelivery`), and what is said of it. */
    private readonly promptSends: PromptSendSettler

    constructor(
        private readonly session: DshSession,
        private readonly opts: {
            /** Spawn-time model override (opaque ACP config-option value). */
            model?: string
            /** Spawn-time permission mode — pinned into the child env as
             * DSH_PERMISSION_MODE (read-only / danger-full-access); the dsh
             * server reads it only at spawn and has no runtime mode RPC. */
            permissionMode?: string
            /** Catalog route-table overlay path written before the launcher was built. */
            catalogOverlayPath?: string
            catalogFixedProxy?: boolean
            /** Catalog revision of that overlay. */
            catalogRevision?: number
            /** Times a transiently failed turn is sent again (default
             * DSH_DEFAULT_TURN_RETRIES, or BERRY_DSH_TURN_RETRIES; 0 = never). */
            turnRetries?: number
            /** The wait before each re-send (default: a timer that a stop cuts
             * short through the signal). */
            waitBeforeTurnRetry?: (ms: number, signal: AbortSignal) => Promise<void>
            /** Clock for how long an attempt ran (default: Date.now). */
            now?: () => number
            onModelRollback?: (model: string | null) => void
            onConfigDiscovered?: (model: string | null) => void
            hostStartMarker?: string
            onReady?: () => void
            /** A reasoning-effort switch failed (or the model exposes no
             * thought_level option): the argument is the live effort
             * preference in the picker's domain — undefined = none tracked,
             * null = "Default"/provider default, string = a concrete value.
             * The host resets its tracking and re-syncs so the hub picker
             * stops showing the failed value and later turns stop
             * re-requesting it (mirror of onModelRollback). */
            onEffortRollback?: (effort: string | null | undefined) => void
        /** A session was established with no effort preference tracked: the
         * argument is the level the agent actually runs with (from its live
         * `reasoning_effort` option). The host adopts it so the picker shows
         * the real level — dsh has no "unset" to fall back to. */
        onEffortDiscovered?: (effort: string) => void
        } = {}
    ) {
        super(process.env.DEBUG ? session.logPath : undefined)
        this.catalogOverlayPath = opts.catalogOverlayPath ?? null
        this.pendingCatalogFixedProxy = opts.catalogFixedProxy ?? false
        this.pendingCatalogRevision = opts.catalogRevision ?? null
        if (opts.catalogOverlayPath !== undefined) this.catalogLaunchSeq = 1
        this.turnRetries = opts.turnRetries ?? resolveDshTurnRetries(process.env.BERRY_DSH_TURN_RETRIES, DSH_DEFAULT_TURN_RETRIES)
        this.waitBeforeTurnRetry = opts.waitBeforeTurnRetry ?? delayUnlessAborted
        this.now = opts.now ?? Date.now
        this.promptSends = new PromptSendSettler({
            agent: 'DSH',
            say: (message) => {
                this.session.sendSessionEvent({ type: 'message', message })
                this.messageBuffer.addMessage(message, 'status')
            },
            now: this.now,
            wait: (ms, signal) => this.waitBeforeTurnRetry(ms, signal ?? new AbortController().signal)
        })
    }

    /**
     * A `set-session-config` wrote a new catalog overlay and route keys
     * (pending until the next dsh start). Models the live process already
     * knows keep switching live; a turn asking for one it does not know
     * restarts the process first (see the main loop).
     */
    updateCatalogLaunch(update: { overlayPath: string; revision: number; fixedProxy?: boolean }): void {
        this.pendingCatalogFixedProxy = update.fixedProxy ?? false
        this.catalogOverlayPath = update.overlayPath
        this.pendingCatalogRevision = update.revision
        this.catalogLaunchSeq += 1
    }

    async launch(): Promise<RemoteLauncherExitReason> {
        return this.start({ onExit: () => this.handleExitFromUi() })
    }

    async kill(): Promise<void> {
        // A reload in progress holds no backend yet, but the loop is alive and
        // may be holding a batch: the abort below must reach it all the same.
        // The retirement marker covers the close window of a planned handoff,
        // when the live child is temporarily off `backend` but must still be
        // torn down rather than abandoned with a queued prompt.
        if (!this.backend && !this.respawnInProgress && !this.retiringBackend) return
        // A kill tears the pending queue down like an exit, but — unlike the
        // exit path — leaves the launcher loop alive for the next message.
        await this.runAbortUnderBarrier(() => this.handleAbort(true))
    }

    protected createDisplay(context: RemoteLauncherDisplayContext): React.ReactElement {
        return React.createElement(RemoteModeDisplay, {
            ...context,
            agentLabel: 'DeepSeek Harness'
        })
    }

    protected async runMainLoop(): Promise<void> {
        // Seed a pending placeholder BEFORE the awaited bridge build: the
        // handler below is registered immediately, and a picker query that
        // lands while the bridge HTTP server is still being built must park
        // on the placeholder — not get a terminal "not available" answer —
        // and be answered by the first establishment (which adopts it).
        this.armModelsReadiness()
        // Register the catalog RPC before initialization: a client that opens
        // the model picker while initialize/session/new is still pending
        // would otherwise hit an unregistered-method rejection, and the
        // picker has no retry path — it would stay empty until remounted.
        // The handler parks on readiness and answers once the session exists
        // and model discovery has settled, using the backend of whichever
        // establishment resolved it — a respawn swap is always visible.
        this.session.client.rpcHandlerManager.registerHandler(RPC_METHODS.ListDshModels, async () => {
            const readiness = this.modelsReadiness
            if (!readiness) {
                return { success: false, error: 'DSH session is not available' }
            }
            let acpSessionId: string
            try {
                acpSessionId = await readiness.promise
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                return { success: false, error: `DSH session is not available: ${message}` }
            }
            const backend = readiness.backend
            const metadata = backend?.getSessionModelsMetadata(acpSessionId)
            if (!backend || !metadata) {
                return { success: false, error: 'DSH model metadata is not available' }
            }
            // The live `reasoning_effort` config option (category
            // thought_level) of the session's CURRENT model: the in-chat
            // effort picker prefers these discovered options and falls back
            // to its static presets only on a runner that predates the key.
            const thoughtLevel = backend.getConfigOptionByCategory(acpSessionId, 'thought_level')
            return {
                success: true,
                availableModels: metadata.availableModels,
                currentModelId: this.currentBackendModel ?? metadata.currentModelId,
                // An EMPTY effort list is a positive answer — the catalog is
                // in and this model has no thought levels, so there is
                // nothing to pick; the key is never absent once a session
                // answered.
                effortOptions: thoughtLevel ? effortChoices(thoughtLevel) : [],
                currentEffortId: thoughtLevel?.currentValue ?? null
            }
        })

        this.session.client.rpcHandlerManager.registerHandler(RPC_METHODS.DeleteMessages, async (raw: unknown) => {
            const parsed = DeleteMessagesRpcRequestSchema.safeParse(raw)
            if (!parsed.success) {
                return { ok: false as const, code: 'failed' as const, error: 'Invalid delete-messages request' }
            }
            if (this.shouldExit) {
                return { ok: false as const, code: 'unavailable' as const, error: 'DSH session is closing' }
            }
            if (this.session.thinking || this.respawnInProgress || this.abortCompletion || this.deleteInFlight) {
                return { ok: false as const, code: 'busy' as const, error: 'DSH session is busy' }
            }
            const nativeSessionId = this.acpSessionId ?? this.session.sessionId
            if (!nativeSessionId) {
                return { ok: false as const, code: 'unavailable' as const, error: 'DSH native session id is not ready' }
            }
            this.deleteInFlight = true
            try {
                const liveBackend = this.backend
                const liveSessionId = this.acpSessionId
                if (!liveBackend || !liveSessionId) {
                    return await runDshNativeDelete(
                        { ...parsed.data, nativeSessionId, directory: this.session.path },
                        { strategy: 'on-disk' }
                    )
                }

                // Safely close and fully exit the live DSH child to release its
                // writer flock before the Node worker appends the surfaceOp replace.
                this.retiringBackend = liveBackend
                this.retiringPermissionHandler = this.permissionHandler
                this.acpSessionEnded = true
                this.backend = null
                this.acpSessionId = null
                this.permissionHandler = null
                this.armModelsReadiness()

                try {
                    await liveBackend.closeSessionForHandoff(liveSessionId)
                } catch (error) {
                    logger.warn('[dsh-acp] session/close before delete-messages did not confirm', error)
                } finally {
                    try {
                        await this.retiringPermissionHandler?.cancelAll('DSH session reloading for message deletion')
                    } catch {
                        // best effort
                    }
                    try {
                        await liveBackend.disconnect({ waitForTransport: true, requireAgentExit: true })
                    } catch (error) {
                        logger.debug('[dsh-acp] disconnect before delete-messages failed', error)
                    } finally {
                        this.retiringBackend = null
                        this.retiringPermissionHandler = null
                    }
                }

                let deleteResult: Awaited<ReturnType<typeof runDshNativeDelete>>
                try {
                    deleteResult = await runDshNativeDelete(
                        { ...parsed.data, nativeSessionId: liveSessionId, directory: this.session.path },
                        { strategy: 'restarted' }
                    )
                } finally {
                    if (!this.shouldExit) {
                        await this.respawnBackend({ quiet: true }).catch((respawnError) => {
                            logger.warn('[dsh-acp] respawn after delete-messages failed', respawnError)
                        })
                    }
                }
                return deleteResult
            } finally {
                this.deleteInFlight = false
            }
        })

        // DSH 0.2.2 mounts client MCP servers at session/new (stdio absolute
        // path, names ^[A-Za-z0-9_-]{1,32}$) — the old `mcpServers: []` sites
        // pinned a stale claim that it rejected non-empty mounts. Bridge the
        // berry-bot MCP tools exactly like the kimi/copilot/grok ACP flavors; the
        // bridge is built once and remounted by every (re)establishment.
        // Peer-tools gating matches the other flavors: the backend env gets
        // the session's captured preference, and buildBerryMcpBridge itself
        // drops list_peers from the auto-approved shortlist when disabled.
        if (shouldUseDshNativeQuestions(process.env)) {
            try {
                this.questionBridge = await startDshQuestionBridge({
                    authorize: (token, sessionId) => !!this.backend && !!this.permissionHandler && !this.shouldExit
                        && !this.abortController.signal.aborted && !this.abortCompletion
                        && this.questionTokens.get(this.backend) === token
                        && (sessionId === undefined || sessionId === this.acpSessionId),
                    ask: (input, signal, toolCallId) => this.permissionHandler!.askUserUntilCancelled(input, signal, toolCallId),
                }, {
                    // 放在 runner 的 state 目录下，而不是系统临时目录：临时目录被清理后
                    // DSH 再启动会读不到 patch.yml（「could not recover the existing session」）。
                    baseDir: join(configuration.happyHomeDir, 'dsh-question-bridge'),
                })
            } catch (error) {
                if (process.env.BERRY_DSH_NATIVE_QUESTIONS?.trim() === '1') throw new Error('Failed to start the required native DSH question bridge', { cause: error })
                logger.warn('[dsh-acp] native question bridge unavailable; using the MCP fallback', error)
                this.session.sendSessionEvent({ type: 'message', message: 'Native DSH questions are unavailable in this session; fallback question cards may time out.' })
            }
        }
        if (shouldUseDshAssistantStream(process.env)) {
            try {
                this.assistantStreamBridge = await startDshAssistantStreamBridge({
                    authorize: (token, sessionId) => !!this.backend && !this.shouldExit
                        && !this.abortController.signal.aborted && !this.abortCompletion
                        && this.assistantStreamTokens.get(this.backend) === token
                        && (sessionId === undefined || sessionId === this.acpSessionId),
                    onEvent: (event) => this.handleDshAssistantStreamEvent(event),
                }, {
                    // Same stable-state-directory lesson as the question bridge:
                    // system tmp cleanup must not delete patch.yml mid-session.
                    baseDir: join(configuration.happyHomeDir, 'dsh-assistant-stream'),
                })
            } catch (error) {
                logger.warn('[dsh-acp] assistant stream bridge unavailable; live token streaming stays off', error)
            }
        }
        const { server: happyServer, mcpServers } = await buildBerryMcpBridge(this.session.client, {
            enableChangeTitle: false,
            skillLookup: { workingDirectory: this.session.path, flavor: 'dsh' },
            // Keep the old bridge only for explicitly configured ACP adapters
            // that do not use the official DSH Cordis profile.
            ...(!this.questionBridge ? { askUserTool: {
                escalate: async (input: unknown) => {
                    const handler = this.permissionHandler
                    if (!handler) {
                        return { status: 'canceled' as const, reason: 'DSH session is not established' }
                    }
                    return await handler.askUser(input)
                }
            } } : {})
        })
        this.happyServer = happyServer
        this.acpMcpServers = toAcpMcpServers(mcpServers)

        // The dsh child reads its profile only when it starts (the ACP bundle
        // runs with live reload off). The gate remembers the profile each
        // child was started with, so the main loop can replace the child
        // right before a message when the profile changed in the meantime.
        this.reloadGate = new DshReloadGate({ resolveEnv: () => this.resolveBackendEnv(false) })

        // The first establishment is not a reason to end the process. A DSH that could not open the session
        // used to throw from here into an unhandled rejection: the process went down as "Session crashed"
        // with nothing said to the hub, the session was archived as a crashed one — which nothing wakes — and
        // every prompt queued for it waited for a session nobody would open (2026-12-25). The failure is said
        // in the session instead, and the main loop's own recovery opens the session before the next batch
        // (`recoverBackendBeforeDispatch`), as after any lost backend.
        try {
            await this.establishBackend({ respawn: false })
        } catch (error) {
            await this.dropUnopenedBackend(error)
        }

        this.setupAbortHandlers(this.session.client.rpcHandlerManager, {
            onAbort: () => this.handleAbort(),
            onSwitch: () => this.handleExitFromUi()
        }, () => this.abortController.abort(),
        // A rejected cancel must not leave the loop on the aborted signal.
        () => { if (this.abortController.signal.aborted) this.abortController = new AbortController() })

        while (!this.shouldExit) {
            await this.waitForAbortBarrier();
            if (this.shouldExit) break
            // Capture the signal per iteration: handleAbort swaps in a fresh
            // AbortController right after aborting, so re-reading
            // this.abortController.signal below would see the replacement
            // (never aborted) and mistake an aborted wait for a closed queue,
            // exiting the loop. The captured signal stays aborted forever.
            const signal = this.abortController.signal
            // A prompt that never reached DSH waits here before it goes again (`PromptSendSettler`), with no turn open
            // over the wait. A stop ends it; a launcher that is exiting has nothing to wait for.
            await this.promptSends.awaitRetry(this.shouldExit ? undefined : signal)
            if (this.shouldExit) break
            // Defer hub ack until the dispatch commit point below: a batch
            // dropped by a concurrent teardown must not be stamped `invoked`.
            const batch = await this.session.queue.waitForDeferredBatch(signal)
            if (!batch) {
                if (signal.aborted && !this.shouldExit) continue
                break
            }
            let batchSettled = false
            let batchDeliverySettled = false
            /** Set when the batch was settled without DSH having it in a way that leaves the turn's `finally` nothing to
             * release: `'unknown'` — kept as indeterminate (`PromptDelivery.markIndeterminate`); `'launcher-queue'` — back
             * in this launcher's own queue for after a wait (`giveBackUnsent`). */
            let settledWithoutRelease: 'unknown' | 'launcher-queue' | null = null
            const localIds = batch.items.flatMap(({ localId }) => localId ? [localId] : [])
            try {
            if (this.shouldExit) {
                // Terminal teardown flipped while this batch sat in the wait:
                // the queue was already reset and the batch was never
                // hub-ACKed — drop it un-ACKed and end instead of
                // reconnecting or applying its model on a closing backend.
                break
            }

            // Snapshot before any await in this iteration: a user stop that
            // lands while the dequeued batch waits for a pending close (or for
            // the respawn) resets the queue, but a batch already removed by
            // waitForMessagesAndGetAsString cannot be discarded that way — the
            // generation mismatch is what drops it.
            const generationAtDequeue = this.abortGeneration


            if (this.abortCompletion) {
                // The close may still be in flight after this batch was
                // collected. The initiating caller owns any rejection; the
                // loop waits for settlement, then checks whether it can dispatch.
                const pending = this.abortCompletion
                this.abortCompletion = null
                await pending.catch(() => {})
                if (generationAtDequeue !== this.abortGeneration) {
                    // A user stop landed while this batch waited for the pending
                    // close: the user saw 'Session aborted' and the queue was
                    // reset, so this already-dequeued message must not run on
                    // whatever session comes next.
                    this.messageBuffer.addMessage('Aborted while waiting for the DSH session close; dropping the queued message', 'status')
                    continue
                }
            }

            // The profile may have changed since this child was started (a
            // settings edit on disk, a plugin installed, or dsh itself asking
            // for a restart). The child only reads it at startup, so replace
            // the child first: this message then runs against what is on disk
            // now. Decided here, with the batch in hand and inside the loop,
            // a reload never lands under a message the launcher is holding —
            // and an idle session is never restarted at all.
            const canSwitch = () => !signal.aborted && generationAtDequeue === this.abortGeneration && !this.shouldExit
            let attemptedUpdate = false
            const candidate = this.backend && this.acpSessionId && !this.acpSessionEnded
                ? await this.reloadGate?.getCandidate() : null
            if (candidate) {
                // The batch stays unacknowledged while the candidate is checked.
                attemptedUpdate = true
                this.session.onThinkingChange(true)
                try {
                    await this.handoffBackend(signal, canSwitch, candidate)
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error)
                    const status = this.backend ? 'Continuing on the previous DSH process.' : 'Kept the DSH session ID; reconnect will retry that same session.'
                    logger.warn('[dsh-acp] reload after a profile change failed', { message })
                    const notice = `DSH reload after a profile change failed: ${message}. ${status}`
                    this.session.sendSessionEvent({ type: 'message', message: notice })
                    this.messageBuffer.addMessage(notice, 'status')
                    this.session.onThinkingChange(false)
                    if (!this.backend) {
                        // The notice above said why; this says what becomes of the prompt, then once a minute while it lasts.
                        if (canSwitch()) settledWithoutRelease = (await this.reportUndispatched(batch, signal, 'DSH could not recover the existing session.')) === 'queue' ? 'launcher-queue' : null
                        continue
                    }
                }
            }

            if (attemptedUpdate && generationAtDequeue !== this.abortGeneration) {
                // Preserve the existing reload/Stop contract: don't invoke or
                // ACK a batch the user stopped while the handoff was in flight.
                this.messageBuffer.addMessage('Stopped while the DSH session was reloading; dropping the queued message', 'status')
                this.session.onThinkingChange(false)
                if (this.session.queue.size() === 0 && !this.shouldExit) {
                    this.session.sendSessionEvent({ type: 'ready' })
                }
                continue
            }

            // A respawn that failed on an earlier batch leaves no backend
            // behind: rebuild before touching this batch. One fresh attempt
            // per message — a permanently down dsh binary surfaces one error
            // per message instead of wedging or exiting the loop.
            if (!this.backend || !this.acpSessionId) {
                const reconnectFailure = await this.recoverBackendBeforeDispatch(canSwitch)
                if (reconnectFailure !== null) {
                    if (canSwitch()) settledWithoutRelease = (await this.reportUndispatched(batch, signal, `DSH could not recover the existing session. (${reconnectFailure})`)) === 'queue' ? 'launcher-queue' : null
                    continue
                }
                if (generationAtDequeue !== this.abortGeneration) {
                    // A stopped batch stays uninvoked; do not automatically resend it.
                    this.messageBuffer.addMessage('Aborted while reconnecting the DSH session; dropping the queued message', 'status')
                    if (this.session.queue.size() === 0 && !this.shouldExit) {
                        this.session.sendSessionEvent({ type: 'ready' })
                    }
                    continue
                }
            }

            // Reference the CURRENT backend/session per iteration (not a
            // const captured at loop start): a respawn swaps both.
            let backend = this.backend!
            let acpSessionId = this.acpSessionId!

            if (this.acpSessionEnded) {
                // An abort may end the ACP session but leave its process live.
                // Restore that same durable session, or retire the failed
                // process before the next batch tries again.
                const generationBeforeRespawn = this.abortGeneration

                try {
                    acpSessionId = await this.restorePinnedSession(backend, acpSessionId)
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error)
                    logger.warn('[dsh-acp] session restart failed; the backend will be rebuilt for the next message', { message })
                    const failureMessage = `DSH session restart failed: ${message}`
                    this.session.sendSessionEvent({ type: 'message', message: failureMessage })
                    this.messageBuffer.addMessage(failureMessage, 'status')
                    this.backend = null
                    this.acpSessionId = null
                    const permissionHandler = this.permissionHandler
                    this.permissionHandler = null
                    await permissionHandler?.cancelAll('DSH session recovery failed').catch(error => logger.debug('[dsh-acp] cancelAll after recovery failed', error))
                    await backend.disconnect({ waitForTransport: true }).catch(error => logger.debug('[dsh-acp] disconnect after recovery failed', error))
                    // The line above has said why; what happens to the prompt is said by the retry notice, once a minute.
                    if (canSwitch()) settledWithoutRelease = (await this.reportUndispatched(batch, signal)) === 'queue' ? 'launcher-queue' : null
                    this.session.onThinkingChange(false)
                    continue
                }
                const modelOption = backend.getConfigOptionByCategory(acpSessionId, 'model')
                if (this.currentBackendModel && modelOption && modelOption.currentValue !== this.currentBackendModel) {
                    await this.applyModelSwitch(backend, acpSessionId, this.currentBackendModel)
                }
                if (this.currentReasoningEffort !== null) {
                    const reapplied = await this.applyEffortValue(backend, acpSessionId, this.currentReasoningEffort)
                    if (reapplied === null) {
                        this.currentReasoningEffort = null
                        this.opts.onEffortRollback?.(undefined)
                    }
                }
                if (generationBeforeRespawn !== this.abortGeneration) {
                    // A stopped batch stays uninvoked; do not automatically resend it.
                    this.acpSessionEnded = true
                    this.messageBuffer.addMessage('Aborted while restarting the DSH session; dropping the queued message', 'status')
                    // kill() drops are sibling drop branches too: an empty
                    // queue still owes the idle 'ready' signal.
                    if (this.session.queue.size() === 0 && !this.shouldExit) {
                        this.session.sendSessionEvent({ type: 'ready' })
                    }
                    continue
                }
                this.acpSessionEnded = false
                // The replacement session is live: a later session-gone
                // rejection cannot be attributed to the earlier cancel.
                this.cancelSinceEstablishment = false
                this.messageBuffer.addMessage('DSH session resumed after abort', 'status')
            }

            // Changing the fixed route from direct to proxied (or back) is a
            // boot-time change even if the selected model ID is unchanged.
            if (this.launchedCatalogFixedProxy !== this.pendingCatalogFixedProxy) {
                let activated = false
                try {
                    activated = await this.handoffBackend(signal, canSwitch)
                } catch (error) {
                    logger.warn('[dsh-acp] fixed route activation failed', error)
                    this.noteFailedReload('DSH reload for fixed route failed', error)
                }
                if (activated && canSwitch()) {
                    backend = this.backend!
                    acpSessionId = this.acpSessionId!
                } else if (this.backend && canSwitch()) {
                    // The previous process is still there: the reload was refused before anything was closed (the
                    // route table it was to start with would have made the next process go at once), or its
                    // candidate could not start. This message runs on that process as any other does, with the
                    // fixed route as it is; the change is tried again when the hub sends the next plan, not
                    // in front of every message.
                    this.pendingCatalogFixedProxy = this.launchedCatalogFixedProxy
                } else {
                    if (canSwitch()) settledWithoutRelease = (await this.reportUndispatched(batch, signal, 'DSH could not activate the requested fixed route.')) === 'queue' ? 'launcher-queue' : null
                    this.session.onThinkingChange(false)
                    continue
                }
            }

            const requestedModel = batch.mode.model
            if (requestedModel === null) {
                // Explicit "Default": switch back to the server default captured
                // at session creation. The web picker resets the session model
                // to null and the next queued turn carries it here.
                if (this.initialBackendModel && this.initialBackendModel !== this.currentBackendModel) {
                    const applied = await this.applyModelSwitch(backend, acpSessionId, this.initialBackendModel)
                    if (applied) {
                        batch.mode.model = applied
                    } else {
                        batch.mode.model = this.currentBackendModel ?? undefined
                        this.opts.onModelRollback?.(this.currentBackendModel)
                    }
                    if (generationAtDequeue !== this.abortGeneration) {
                        this.messageBuffer.addMessage('Aborted while switching the DSH model; dropping the queued message', 'status')
                        if (this.session.queue.size() === 0 && !this.shouldExit) {
                            this.session.sendSessionEvent({ type: 'ready' })
                        }
                        continue
                    }
                } else if (!this.initialBackendModel) {
                    // Nothing captured to go back to — keep the running model and
                    // report it back so the picker does not claim "Default".
                    batch.mode.model = this.currentBackendModel ?? undefined
                    this.opts.onModelRollback?.(this.currentBackendModel)
                    this.session.sendSessionEvent({
                        type: 'message',
                        message: 'Cannot reset the DSH model: the agent did not report a default model.'
                    })
                } else {
                    // Already running the default.
                    batch.mode.model = this.currentBackendModel ?? undefined
                }
            } else if (requestedModel && requestedModel !== this.currentBackendModel) {
                const availableModels = backend.getSessionModelsMetadata(acpSessionId)?.availableModels ?? []
                const modelKnown = availableModels.some((entry) => entry.modelId === requestedModel)
                if (!modelKnown && this.catalogLaunchSeq > this.launchedCatalogSeq) {
                    let reloaded = false
                    try {
                        reloaded = await this.handoffBackend(signal, canSwitch)
                    } catch (error) {
                        logger.warn('[dsh-acp] model routes reload failed', error)
                        this.noteFailedReload('DSH model reload failed', error)
                    }
                    if (reloaded && canSwitch()) {
                        backend = this.backend!
                        acpSessionId = this.acpSessionId!
                        const applied = await this.applyModelSwitch(backend, acpSessionId, requestedModel)
                        if (!applied) {
                            this.opts.onModelRollback?.(this.currentBackendModel)
                            settledWithoutRelease = (await this.reportUndispatched(batch, signal, 'DSH could not select the requested model after loading its routes.')) === 'queue' ? 'launcher-queue' : null
                            continue
                        }
                        batch.mode.model = applied
                    } else if (this.backend && canSwitch()) {
                        // The previous process is still there and does not have that model: the message runs on the
                        // model the session is on, as a switch the live process refused does, and the hub is told.
                        batch.mode.model = this.currentBackendModel ?? undefined
                        this.opts.onModelRollback?.(this.currentBackendModel)
                    } else {
                        if (canSwitch()) settledWithoutRelease = (await this.reportUndispatched(batch, signal, 'DSH could not activate the requested model routes.')) === 'queue' ? 'launcher-queue' : null
                        continue
                    }
                } else {
                    const applied = await this.applyModelSwitch(backend, acpSessionId, requestedModel)
                    if (applied) {
                        batch.mode.model = applied
                    } else {
                        batch.mode.model = this.currentBackendModel ?? undefined
                        this.opts.onModelRollback?.(this.currentBackendModel)
                    }
                }
                if (generationAtDequeue !== this.abortGeneration) {
                    this.messageBuffer.addMessage('Aborted while switching the DSH model; dropping the queued message', 'status')
                    if (this.session.queue.size() === 0 && !this.shouldExit) {
                        this.session.sendSessionEvent({ type: 'ready' })
                    }
                    continue
                }
            }

            // DSH surfaces reasoning effort as the 'reasoning_effort' config
            // option (category thought_level; '' = Provider default). The web
            // reasoning-effort picker drives this via the queued turn's mode.
            const requestedEffort = batch.mode.modelReasoningEffort
            // A model switch in this batch (or the spawn-time override) reset
            // the agent-side effort: when the batch names none, re-assert the
            // tracked preference so the picker keeps telling the truth.
            const effortToApply = requestedEffort !== undefined
                ? requestedEffort
                : (this.effortResetByModelSwitch && this.currentReasoningEffort !== null
                    ? this.currentReasoningEffort
                    : undefined)
            if (effortToApply !== undefined) {
                const appliedEffort = await this.applyReasoningEffort(backend, acpSessionId, effortToApply)
                if (appliedEffort === null) {
                    // Same contract as the model switch: the failed
                    // preference never took, so the host's tracking (and
                    // through it the hub picker) is corrected back to the
                    // live value — later turns stop re-requesting the failed
                    // one, and the respawn below skips it too.
                    this.opts.onEffortRollback?.(this.liveEffortPreference())
                }
                if (generationAtDequeue !== this.abortGeneration) {
                    this.messageBuffer.addMessage('Aborted while switching the DSH reasoning effort; dropping the queued message', 'status')
                    if (this.session.queue.size() === 0 && !this.shouldExit) {
                        this.session.sendSessionEvent({ type: 'ready' })
                    }
                    continue
                }
            }

            // Image attachments are read once here (authorized per session)
            // and the built content is reused verbatim by the respawn retry,
            // so a reconnect never re-reads or re-orders the batch's images.
            // Per-image failures are handled inside (status notice + skip);
            // this guard only catches unexpected preparation errors so they
            // degrade to a text-only turn instead of killing the loop.
            let prompt: PromptContent[]
            try {
                prompt = await buildDshPromptContent(
                    backend,
                    batch.message,
                    batch.mode.imageAttachments,
                    {
                        sessionId: this.session.client.sessionId,
                        onNotice: (message) => this.session.sendSessionEvent({ type: 'message', message })
                    }
                )
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                logger.warn('[dsh-acp] prompt preparation failed', { message })
                prompt = [{ type: 'text', text: batch.message }]
            }
            if (generationAtDequeue !== this.abortGeneration) {
                // A stopped batch stays uninvoked; do not automatically resend it.
                this.messageBuffer.addMessage('Aborted while preparing the DSH prompt; dropping the queued message', 'status')
                this.session.onThinkingChange(false)
                await this.permissionHandler?.cancelAll('Prompt finished')
                if (this.session.queue.size() === 0 && !this.shouldExit) {
                    this.session.sendSessionEvent({ type: 'ready' })
                }
                continue
            }
            this.session.onThinkingChange(true)

            const stopped = () => signal.aborted || generationAtDequeue !== this.abortGeneration || this.shouldExit
            const observePrompt = (event: import('@/api/observe').ObservationInput) => {
                for (const localId of localIds.slice(0, 32)) this.session.client.observer?.record({ ...event,
                    count: localIds.length, queueDepth: this.session.queue.size() }, localId)
            }
            /** The latest send's account of the prompt (`PromptDelivery`); `null` until one was made. */
            let attempt: PromptDelivery | null = null
            /** Positive hub ACK that it moved this batch's rows back to
             * 'queued' on this connection — the only evidence a retry may
             * run on (nothing was written to the native session). */
            let reserveRestoreEvidence = false
            /** What the hub answered about putting the rows back; `null` until it was asked. */
            let restoreOutcome: DeliveryAssertionOutcome | null = null
            /**
             * DSH has the prompt — it showed it working on the prompt, or it answered for the turn (`AcpSdkBackend`
             * `timing.onTaken`) — and the batch is committed, which is where the hub's "consumed" goes out.
             *
             * Not when the request was written to DSH's stdin. That is Berry Bot having handed the prompt over, not DSH
             * having it: until 2026-12-24 the batch was committed there, so a crash in the window left the hub sure of a
             * prompt DSH may never have read.
             */
            const takeBatch = (delivery: PromptDelivery): void => {
                if (batchSettled) return
                delivery.noteTaken()
                batchSettled = true
                this.messageBuffer.addMessage(batch.message, 'user')
                // A prompt reached DSH, so a record was written: a later failure to write one is news again.
                this.promptSends.noteDelivered()
            }
            /**
             * Nothing reached DSH, and this launcher is staying: the batch goes back to the head of its own queue, to go
             * again after a wait (`PromptSendSettler`) — to the hub only when this launcher is exiting (`giveBackUnsent`).
             */
            const giveBackUnsent = async (notice?: string): Promise<void> => {
                const handedTo = await this.giveBackUnsent(batch, signal, attempt, notice)
                if (handedTo === 'queue') settledWithoutRelease = 'launcher-queue'
            }
            /**
             * The send ended without DSH having the prompt. What that means is `PromptDelivery.outcomeOf`, and each has
             * one answer; `reserved` says whether the hub's rows were reserved for this send (`beforeHandlerSwap`), which
             * is what a prompt that never left has to be released from.
             */
            const settleNotTaken = async (delivery: PromptDelivery, error: unknown | undefined, reserved: boolean): Promise<void> => {
                const outcome = error === undefined ? 'not-sent' : delivery.outcomeOf(error)
                if (outcome === 'taken') return
                if (outcome === 'failed') {
                    // DSH answered the request with an error and showed no sign of the prompt. It had the request, so
                    // the prompt is accounted for like a taken one; whether the turn goes again is the turn's own policy.
                    takeBatch(delivery)
                    return
                }
                if (outcome === 'unknown') {
                    // It may have reached the agent: the one fact here worth keeping, and the hub has to hear it.
                    delivery.markIndeterminate()
                    settledWithoutRelease = 'unknown'
                    return
                }
                if (!reserved) return
                batchDeliverySettled = true
                // Nothing reached the agent — stopped on the way, or the record that has to be written down
                // first could not be — so there is no unknown outcome to keep. The rows are the hub's to hand
                // over again. What the hub made of the restore is read in three, not two: it put them back
                // (`confirmed`), it says they are not this batch's to take again (`denied`), or it never
                // answered (`unknown`) — and the last of those is not a fact about the hub's rows.
                // Treating it as one marked the batch "outcome unknown" and refused every later replay of
                // it, while the hub — still holding the rows as plain `queued` — kept replaying: on
                // 2026-12-22 a task prompt sat between the two for 3h27m after the line dropped.
                const restored = await this.session.client.restoreSteerDelivery(localIds)
                restoreOutcome = restored
                reserveRestoreEvidence = restored === 'confirmed'
                this.session.queue.finishBatchDispatch(batch, restored === 'denied')
                if (restored === 'denied') this.session.client.emitSteerIndeterminate(localIds)
            }
            const sendPrompt = async (target: NonNullable<typeof this.backend>, id: string) => {
                let guarded = false
                // One account per send: the turn's own retry sends the batch again under a new one.
                const delivery = new PromptDelivery({
                    client: this.session.client,
                    queue: this.session.queue,
                    batch,
                    record: { text: recordText(prompt) ?? undefined }
                })
                attempt = delivery
                try {
                    observePrompt({kind:'prompt_started',outcome:'waiting'})
                    const sent = await target.prompt(id, prompt, message => this.handleAgentMessage(message), {
                        beforeHandlerSwap: async () => {
                            if (stopped() || batchSettled || localIds.length === 0) return
                            this.session.queue.markBatchDispatched(batch)
                            guarded = true
                            // Persist before touching stdin: a wrapper crash between
                            // the write and ACK must not turn the row into plain queued.
                            if (!await this.session.client.reserveDshPromptDelivery(localIds)) {
                                throw markReserveRefused(new Error('Could not confirm the queued message is reserved for DSH; not sending'))
                            }
                        },
                        shouldSend: () => {
                            if (stopped()) return false
                            // Written down before the fact (`DispatchJournal`): the process that comes after a crash
                            // tells "this never left for the agent" from "it may have" by this record, and by nothing
                            // else. A record that cannot be made stops the send — a prompt sent without it is a prompt
                            // no later process could account for.
                            return delivery.shouldSend()
                        },
                        timing: {
                            onSent: () => { delivery.noteSent() },
                            // Where the batch is committed and the hub told "consumed" (`takeBatch`).
                            onTaken: () => takeBatch(delivery),
                            // DSH has taken the prompt and then sends nothing for minutes: said, not left to a spinner
                            // (2026-12-24: a turn left open for hours on a tool call that never came back).
                            onStall: this.promptSends.onStall
                        },
                    })
                    if (sent === false) {
                        if (!batchSettled) await settleNotTaken(delivery, undefined, guarded)
                        return false
                    }
                    // A test double may never call the hook; the real backend does, before it resolves.
                    takeBatch(delivery)
                    observePrompt({kind:'prompt_sent',outcome:'committed'})
                    return true
                } catch (error) {
                    // The native session can expire without a preceding cancel. Only
                    // trust an exact rejection for this binding, not provider prose.
                    if (delivery.isSent && !isAcpIndeterminateError(error)
                        && target === this.backend && id === this.acpSessionId && error instanceof Error
                        && isPinnedSessionGone(error.message, id)) {
                        this.acpSessionEnded = true
                    }
                    if (!batchSettled) await settleNotTaken(delivery, error, guarded)
                    throw error
                }
            }
            /** A send that resolved `false`: `shouldSend` said no — stopped on the way, or no record could be written. */
            const settleUnsentReturn = async (): Promise<void> => {
                const delivery = attempt!
                if (!delivery.recordFailed) {
                    // Stopped between the decision to send and the send itself:
                    // the user already saw 'Session aborted'.
                    this.messageBuffer.addMessage('Stopped before the DSH turn was sent; dropping the queued message', 'status')
                    return
                }
                // A fact, not a question: the prompt was not sent, and it is this launcher's still — back at the head of
                // its own queue until a record can be written (`PROMPT_NOT_RECORDED_NOTICE` says so, once a minute: a
                // full disk is cleared by a person, who does not need telling six times a minute).
                observePrompt({kind:'prompt_failed', outcome:'not_sent', reason:'unavailable'})
                await giveBackUnsent()
            }
            let failureMessage: string | null = null
            // The same turn may go out more than once. dsh retries the failures
            // its own policy names inside the turn; the rest end the turn at
            // once — a stream that dies mid-answer, a stop reason the adapter
            // does not know, an upstream having a bad minute — and on a flaky
            // gateway every re-send by hand fails the same way. So a transient
            // failure is sent again here, a bounded number of times, as long as
            // the failed attempt issued no tool call: nothing happened that a
            // second run would repeat (utils/dshTurnFailure).
            let turnRetriesUsed = 0
            /** Fresh DSH processes brought up for THIS batch after its request
             * was refused unread. One: an agent that dies at the very prompt it
             * was started for is not started again for that failure — the prompt
             * waits like any other, and the attempt after the wait brings DSH up. */
            let reconnectsUsed = 0
            /** Refused-reservation retries spent on THIS batch. The retry
             * stays inside the batch: sibling messages never merge in and the
             * budget never resets. */
            let reserveRetriesUsed = 0
            for (;;) {
                this.attemptIssuedToolCall = false
                // The controller this iteration started with, captured before its
                // first await. A stop anywhere since aborted it for good — also one
                // that landed while the failed attempt was still draining inside
                // prompt() (a third of a second), by which time handleAbort has
                // already swapped in a controller nothing will ever abort.
                const attemptStartedAt = this.now()
                try {
                    const sent = await sendPrompt(backend, acpSessionId)
                    if (sent === false) {
                        await settleUnsentReturn()
                        break
                    }
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error)
                    const delivery = attempt!
                    // What the failure means for the prompt (`PromptSendOutcome`), read off what DSH showed of it and
                    // the transport's own markers — never off the error's text.
                    const outcome = delivery.outcomeOf(error)
                    observePrompt({kind:'prompt_failed', outcome: outcome === 'taken' ? 'failed' : outcome === 'not-sent' ? 'not_sent' : outcome,
                        reason: this.acpSessionEnded ? 'session_ended' : isAcpIndeterminateError(error) ? 'transport_lost' : 'provider',
                        durationMs: this.now() - attemptStartedAt, attempt: turnRetriesUsed})
                    logger.warn('[dsh-acp] prompt failed', {
                        dispatch: outcome === 'taken' || outcome === 'failed' ? 'committed' : outcome,
                        transportLost: isAcpIndeterminateError(error), sessionEnded: this.acpSessionEnded,
                        queued: this.session.queue.size(), retries: turnRetriesUsed
                    })
                    if (isReserveRefused(error)) {
                        // The hub did not confirm the reservation, so nothing was
                        // written to the native session. This batch owns the row:
                        // dropping it un-ACKed would orphan it on the hub (still
                        // 'queued', invoked null) while this CLI's dedup rejects
                        // every later replay of it.
                        const retryable = reserveRestoreEvidence
                            && reserveRetriesUsed < DSH_RESERVE_RETRY_DELAYS_MS.length
                            && !stopped()
                        if (retryable) {
                            reserveRetriesUsed += 1
                            const delay = DSH_RESERVE_RETRY_DELAYS_MS[reserveRetriesUsed - 1]!
                            observePrompt({kind:'prompt_retry', outcome:'waiting', reason:'unavailable', attempt: reserveRetriesUsed})
                            logger.warn('[dsh-acp] prompt reservation not confirmed; trying again', {
                                restored: true, attempt: reserveRetriesUsed,
                                budget: DSH_RESERVE_RETRY_DELAYS_MS.length,
                                queued: this.session.queue.size()
                            })
                            const notice = `DSH could not confirm the queued message with the hub; trying again in ${Math.round(delay / 100) / 10}s (${reserveRetriesUsed}/${DSH_RESERVE_RETRY_DELAYS_MS.length})…`
                            this.session.sendSessionEvent({ type: 'message', message: notice })
                            this.messageBuffer.addMessage(notice, 'status')
                            await this.waitBeforeTurnRetry(delay, signal)
                            // A stop during the wait reset the queue: the user saw
                            // 'Session aborted'; the held row must not run on
                            // whatever session comes next.
                            if (!signal.aborted && !stopped()) {
                                continue
                            }
                        } else {
                            // The hub refused, or never answered, to put the rows back: nothing is retried here —
                            // they may still be `dispatching` on its side.
                            failureMessage = restoreOutcome === 'unknown'
                                ? 'DSH could not reach the hub to reserve the queued message; nothing was sent. The hub hands it over again as soon as it answers.'
                                : `DSH prompt failed: ${message}`
                            if (reserveRestoreEvidence && !stopped()) {
                                // Budget spent with the hub row back in 'queued':
                                // mark it indeterminate so the hub offers an
                                // explicit retry or cancel instead of an eternal
                                // queued row nobody holds.
                                this.session.queue.markBatchIndeterminate(batch)
                                this.session.client.emitSteerIndeterminate(localIds)
                                observePrompt({kind:'prompt_failed', outcome:'not_sent', reason:'unavailable', attempt: reserveRetriesUsed})
                            }
                        }
                    } else if (outcome === 'unknown') {
                        // Written toward DSH, and the line failed before DSH showed anything of the prompt
                        // (`settleNotTaken` keeps it as "outcome unknown" and tells the hub). Never sent again on a
                        // guess: DSH's own session record says whether it was taken.
                        this.promptSends.say('unknown', `${promptOutcomeUnknownNotice('DSH')} (${message})`)
                        if (isAcpIndeterminateError(error) && !stopped()) {
                            // The transport is gone: DSH is replaced for whatever comes next, this prompt not included.
                            await this.respawnBackend().catch((respawnError) => {
                                logger.warn('[dsh-acp] reconnect failed', { message: respawnError instanceof Error ? respawnError.message : String(respawnError) })
                            })
                        }
                    } else if (isAcpIndeterminateError(error) && !stopped()) {
                        // A dead transport does not prove the previous request
                        // was never processed. Only replay if this request was
                        // rejected before touching stdin — which is what `not-sent` says — on a fresh DSH, once.
                        observePrompt({kind:'native_reconnect', outcome:'waiting', reason:'transport_lost'})
                        let reconnectFailure: string | null = null
                        if (reconnectsUsed > 0) {
                            // The DSH started for this very prompt died at it again: not a second one for this failure.
                            reconnectFailure = message
                        } else {
                            reconnectsUsed += 1
                            try {
                                await this.respawnBackend()
                            } catch (respawnError) {
                                reconnectFailure = `reconnect failed: ${respawnError instanceof Error ? respawnError.message : String(respawnError)}`
                                logger.warn('[dsh-acp] reconnect failed', { message: reconnectFailure })
                            }
                        }
                        if (reconnectFailure === null && !stopped()) {
                            backend = this.backend!
                            acpSessionId = this.acpSessionId!
                            continue
                        }
                        // No DSH to send to: the prompt waits in the launcher's queue and the next attempt brings one up.
                        await giveBackUnsent(promptNotSentNotice('DSH', reconnectFailure ?? message))
                    } else if (this.cancelSinceEstablishment && isSessionGoneRejection(message)) {
                        // Implicit session-end detection. The official dsh server
                        // keeps the session alive across session/cancel, but
                        // custom wrappers (BERRY_DSH_ACP_COMMAND) may CLOSE the
                        // session on the notification without exiting — and in
                        // standard cancel mode there is no event for that (the
                        // close-path listener below never fires), so every later
                        // prompt would fail forever on the dead session. The
                        // terminal unknown/expired-session rejection IS the
                        // observable signal: mark the session ended so the next
                        // loop iteration re-enters the resume branch (resume the
                        // stored id, or start fresh when it no longer resumes).
                        this.acpSessionEnded = true
                        this.messageBuffer.addMessage('DSH session ended by the earlier cancel; it will be restarted for the next message', 'status')
                        failureMessage = `DSH prompt failed (session closed by the earlier cancel; restarting it for the next message): ${message}`
                    } else {
                        // A stop that landed while the failure was still on its way
                        // here leaves the turn as it was: failed, reported, not
                        // repeated.
                        const delayMs = stopped() || this.acpSessionEnded || !batchSettled
                            ? null : this.turnRetryDelay(message, turnRetriesUsed, this.now() - attemptStartedAt)
                        if (delayMs === null) {
                            failureMessage = `DSH prompt failed: ${message}`
                        } else {
                            turnRetriesUsed += 1
                            observePrompt({kind:'prompt_retry', outcome:'waiting', attempt:turnRetriesUsed})
                            const notice = `DSH turn failed (${describeDshTurnFailure(message)}); sending it again (${turnRetriesUsed}/${this.turnRetries})…`
                            this.session.sendSessionEvent({ type: 'message', message: notice })
                            this.messageBuffer.addMessage(notice, 'status')
                            // The iteration's controller again: a stop that lands
                            // in the wait aborts it and ends the wait early.
                            await this.waitBeforeTurnRetry(delayMs, signal)
                            // Stopped meanwhile: the user already saw 'Session
                            // aborted', and a turn stopped before it was re-sent
                            // must not run.
                            if (!signal.aborted && !stopped()) {
                                continue
                            }
                        }
                    }
                }
                break
            }
            if (failureMessage !== null) {
                // What to do about it, when the cause is known: the line above is the
                // provider's own text, a JSON blob with the reason buried in it.
                const hint = !this.acpSessionEnded && /^DSH prompt failed(?: after reconnect)?: /.test(failureMessage)
                    ? dshTurnFailureHint(failureMessage.replace(/^DSH prompt failed(?: after reconnect)?: /, ''))
                    : null
                this.session.sendSessionEvent({ type: 'message', message: failureMessage })
                this.messageBuffer.addMessage(failureMessage, 'status')
                if (hint !== null) {
                    this.session.sendSessionEvent({ type: 'message', message: hint })
                    this.messageBuffer.addMessage(hint, 'status')
                }
            }
            this.session.onThinkingChange(false)
            await this.permissionHandler?.cancelAll('Prompt finished')
            // Not while a prompt is back in the queue waiting to go again: `ready` is the hub's leave to hand queued
            // rows over at once.
            if (this.session.queue.size() === 0 && !this.shouldExit) {
                this.session.sendSessionEvent({ type: 'ready' })
            }
            } finally {
                if (!batchSettled && settledWithoutRelease === null) {
                    // A forced retry may already be marked dispatching by the
                    // Hub, even if DSH preparation failed before prompting.
                    if (!batchDeliverySettled && localIds.length > 0) {
                        await this.session.client.restoreSteerDelivery(localIds)
                    }
                    this.session.queue.releaseBatch(batch)
                }
            }
        }
    }

    /**
     * Nothing reached DSH, so there is no turn to have failed. While this launcher is staying, the batch goes back to the
     * head of its own queue and goes again after a wait (`PromptSendSettler`); to the hub only when it is exiting.
     *
     * It used to go to the hub every time, with `ready` right behind it — and the hub hands queued rows over at once on
     * `ready`. A DSH that could not start was started again as fast as it could fail, each time with a line here
     * (2026-12-20's fix for "nobody has to press Send now" had that gap in it). Said now once a minute, where `notice`
     * is given at all.
     */
    private async reportUndispatched(batch: CollectedQueueBatch<DshMode>, signal: AbortSignal, reason?: string): Promise<PromptHandBack | null> {
        return await this.giveBackUnsent(batch, signal, null, reason === undefined ? undefined : promptNotSentNotice('DSH', reason))
    }

    /** Where a prompt given back went (`PromptDelivery.givenBackTo`); a batch handed back once is not handed back twice. */
    private async giveBackUnsent(
        batch: CollectedQueueBatch<DshMode>,
        signal: AbortSignal,
        delivery: PromptDelivery | null,
        notice?: string
    ): Promise<PromptHandBack | null> {
        const target = delivery ?? new PromptDelivery({ client: this.session.client, queue: this.session.queue, batch })
        if (target.givenBackTo !== null) return target.givenBackTo
        // The wait is taken by the main loop (`awaitRetry`), with no turn open over it.
        await this.promptSends.settleNotSent(target, this.shouldExit ? undefined : signal, { wait: false }, notice)
        return target.givenBackTo
    }

    /**
     * 发送前把后端恢复起来：一次尝试（和以前一样）。失败时这一批留在本机队列、等一会儿再试（`reportUndispatched`），
     * DSH 恢复后自动发送，不需要人按「Send now」（2026-12-20）。返回失败原因，由调用方随重试一并告知。
     */
    private async recoverBackendBeforeDispatch(canSwitch: () => boolean): Promise<string | null> {
        if (!canSwitch()) return 'stopped'
        try {
            // Quiet: the retry notice says what is happening, once a minute — not a "connection lost" line per attempt.
            await this.respawnBackend({ quiet: true })
            return null
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            logger.warn('[dsh-acp] reconnect failed', { message: detail })
            return `reconnect failed: ${detail}`
        }
    }

    /** A reload that did not happen, said in the transcript: what failed, and whether the previous process goes on serving. */
    private noteFailedReload(what: string, error: unknown): void {
        const detail = error instanceof Error ? error.message : String(error)
        const status = this.backend
            ? 'Continuing on the previous DSH process.'
            : 'Kept the DSH session ID; reconnect will retry that same session.'
        const notice = `${what}: ${detail}. ${status}`
        this.session.sendSessionEvent({ type: 'message', message: notice })
        this.messageBuffer.addMessage(notice, 'status')
    }

    private createBackend(env: NodeJS.ProcessEnv): NonNullable<DshRemoteLauncher['backend']> {
        const bridge = this.questionBridge
        const token = bridge ? randomUUID() : null
        const streamBridge = this.assistantStreamBridge
        const streamToken = streamBridge ? randomUUID() : null
        const backend = createDshBackend(env, {
            permissionMode: this.opts.permissionMode,
            ...(bridge && token ? { questionBridge: { patchPath: bridge.patchPath, url: bridge.url, token } } : {}),
            ...(streamBridge && streamToken ? {
                assistantStream: { patchPath: streamBridge.patchPath, url: streamBridge.url, token: streamToken }
            } : {}),
        })
        if (token) this.questionTokens.set(backend, token)
        if (streamToken) this.assistantStreamTokens.set(backend, streamToken)
        return backend
    }

    /** Route one sidecar live frame: snapshots/ends to the ACP backend; notices to the transcript. */
    private handleDshAssistantStreamEvent(event: DshAssistantStreamEvent): void {
        if (event.type === 'notice') {
            this.sayDshStreamNotice(event.sessionId, event.notice)
            return
        }
        if (event.sessionId !== this.acpSessionId) return
        const live = event.type === 'snapshot'
            ? {
                type: 'snapshot' as const,
                attemptId: event.attemptId,
                ...(event.reasoning === undefined ? {} : { reasoning: event.reasoning }),
                ...(event.text === undefined ? {} : { text: event.text }),
            }
            : { type: 'end' as const, attemptId: event.attemptId, outcome: event.outcome }
        const backend = this.backend
        const applyLive = backend?.handleLiveStreamUpdate
        if (backend && typeof applyLive === 'function') {
            applyLive.call(backend, event.sessionId, live)
        }
        if (event.type === 'snapshot') {
            // A visible answer delta makes an earlier retry/tool notice stale.
            this.streamNoticeSaidAt.delete('model-retry')
            this.streamNoticeSaidAt.delete('tool-preparing')
        }
    }

    private sayDshStreamNotice(sessionId: string, notice: DshAssistantStreamNotice): void {
        if (this.shouldExit || sessionId !== this.acpSessionId) return
        const now = this.now()
        const paced = (kind: string, minMs: number): boolean => {
            const last = this.streamNoticeSaidAt.get(kind)
            if (last !== undefined && now - last < minMs) return false
            this.streamNoticeSaidAt.set(kind, now)
            return true
        }
        let message: string | null = null
        if (notice.kind === 'model-retry') {
            const attempt = notice.maxRetries > 0 ? `${notice.retry}/${notice.maxRetries}` : String(notice.retry)
            const details = [notice.code, notice.message?.trim().slice(0, 160)].filter((part): part is string => !!part)
            const detail = details.length > 0 ? ` (${details.join(': ')})` : ''
            const wait = notice.delayMs > 0 ? ` in ${Math.max(1, Math.round(notice.delayMs / 1000))}s` : ''
            if (!paced('model-retry', 4000)) return
            message = `DSH model request failed${detail}; retrying ${attempt}${wait}.`
        } else if (notice.kind === 'compaction-start') {
            if (!paced('compaction', 10_000)) return
            message = 'DSH is compacting the conversation context; replies will resume after it finishes.'
        } else if (notice.kind === 'compaction-end') {
            if (!paced('compaction-error', 10_000)) return
            message = `DSH context compaction failed: ${notice.error}`
        } else if (notice.kind === 'tool-call-preparing') {
            if (!paced('tool-preparing', 5_000)) return
            const name = notice.name ? ` (${notice.name})` : ''
            const seconds = Math.max(1, Math.round(notice.elapsedMs / 1000))
            message = `DSH is still composing a tool call${name}: ${notice.chars.toLocaleString('en-US')} characters of arguments streamed over ${seconds}s without committing yet.`
        }
        if (!message) return
        this.session.sendSessionEvent({ type: 'message', message })
        this.messageBuffer.addMessage(message, 'status')
    }

    private resolveBackendEnv(includeCatalog = true): NodeJS.ProcessEnv {
        const machineOverlayPath = managedDshOverlayPath(join(configuration.happyHomeDir, 'agent-model-config'))
        const peerEnv = withPeerToolsPreference(this.session.client.peerToolsDisabled ?? isPeerToolsDisabled())
        return includeCatalog && this.catalogOverlayPath
            ? withCatalogDshOverlayEnv(peerEnv, this.catalogOverlayPath, machineOverlayPath)
            : withDshManagedModelConfigEnv(peerEnv, machineOverlayPath)
    }

    /**
     * Restore the pinned durable session on (re)establishment. Capability
     * selection is uniform for every rebuild with a pinned id — the planned
     * update, crash recovery, a runner restart, and post-abort recovery:
     * prefer `session/resume` (official DSH, no replay), fall back to legacy
     * `session/load` only when this child advertises it. A load-only child
     * must never leave the launcher in a state where the next plain crash
     * respawn would silently `session/new`.
     *
     * A session that no longer restores is a continuity failure: surface it,
     * keep the pinned id, and let the caller retry — never a blank session.
     */
    private async restorePinnedSession(
        backend: ReturnType<typeof createDshBackend>,
        sessionId: string
    ): Promise<string> {
        const config = {
            sessionId,
            // DSH validates cwd by realpath; keep the original workspace.
            cwd: this.session.path,
            mcpServers: this.acpMcpServers,
        }
        const canResume = backend.supportsSessionResume()
        const canLoad = backend.supportsLoadSession()
        if (!canResume && !canLoad) {
            throw new Error('This DSH cannot restore the session id of this conversation')
        }
        // Legacy `session/load` may replay the stored transcript through
        // session/update; keep that inside the restore so the live handler
        // cannot re-emit it as a duplicate turn.
        const restored = canResume
            ? await backend.resumeSession({ ...config, resumeTimeoutMs: 120_000 })
            : await backend.suppressUpdatesDuring(() => backend.loadSession(config, { timeoutMs: 120_000, retry: false }))
        if (restored !== sessionId) {
            throw new Error('DSH returned a different session ID than this conversation')
        }
        this.messageBuffer.addMessage('DSH session resumed', 'status')
        return restored
    }

    /**
     * Create a dsh backend and drive it to a live, fully configured ACP
     * session: initialize → resume-or-new session → pin + flush
     * dshSessionId → model discovery/override → catalog readiness →
     * permission handler.
     *
     * Shared by initial startup, crash recovery, and a planned handoff. The
     * `respawn` branch re-applies the live preference instead of the initial one.
     */
    private async establishBackend(opts: {
        respawn: boolean
        prepared?: DshPreparedBackend
    }): Promise<void> {
        // Catalog-route changes retain their own activation policy. The normal
        // fingerprint includes user and machine patches, not the catalog file.
        const fingerprint = opts.prepared?.fingerprint ?? await this.reloadGate?.capture()
        if (this.reloadGate && !fingerprint) throw new Error('DSH profile is being updated; wait for the installation to finish')
        const catalogSeq = opts.prepared?.catalogSeq ?? this.catalogLaunchSeq
        const catalogFixedProxy = opts.prepared?.catalogFixedProxy ?? this.pendingCatalogFixedProxy
        const env = this.resolveBackendEnv()
        const recoveryAfterClose = this.pendingHandoffSessionId !== null
        const generation = opts.prepared?.generation ?? (recoveryAfterClose ? await readDshLaunchFingerprint(env) : null)
        if (!opts.prepared && recoveryAfterClose) {
            if (!generation) throw new Error('DSH profile is being updated; wait for the installation to finish')
            if (this.reloadGate?.isCandidateCoolingDown(generation)) throw new Error('The updated DSH is cooling down after a failed restore; try again shortly')
        }
        const catalogRevision = opts.prepared ? opts.prepared.catalogRevision : this.pendingCatalogRevision
        // 每次起 DSH 之前确认桥的文件还在（系统清理/磁盘清理会删临时文件，删了这里补回去）。
        if (!opts.prepared) {
            await this.questionBridge?.ensure()
            await this.assistantStreamBridge?.ensure()
        }
        const backend = opts.prepared?.backend ?? this.createBackend(env)
        if (this.catalogOverlayPath) {
            logger.debug('[dsh-acp] starting dsh with the model catalog routes', {
                revision: catalogRevision,
                previousRevision: this.launchedCatalogRevision,
                changed: catalogSeq !== this.launchedCatalogSeq,
            })
        }
        this.backend = backend
        this.acpSessionId = null
        backend.onStderrError((error) => {
            logger.debug('[dsh-acp] stderr error', error)
            this.session.sendSessionEvent({ type: 'message', message: error.message })
            this.messageBuffer.addMessage(error.message, 'status')
        })

        // Adopt the pending handshake armed before this establishment began
        // (a query that parked during the bridge build or the respawn
        // teardown must be answered by THIS establishment); when the standing
        // handshake is settled — a finished or failed earlier establishment —
        // arm a fresh one. The backend rebind happens before any await below,
        // so a resolve can only ever surface the establishment's own backend.
        const readiness = (!this.modelsReadiness || this.modelsReadiness.settled)
            ? this.armModelsReadiness()
            : this.modelsReadiness
        readiness.backend = backend

        let acpSessionId: string
        let restored = false
        try {
            if (!opts.prepared) {
                if (this.pendingHandoffSessionId) await backend.initialize({ timeoutMs: 10_000, expectedProtocolVersion: 1 })
                else await backend.initialize()
            }
            // Any close-path cancellation ends the ACP session — including the
            // permission handler's `abort` decision, which cancels through the
            // backend directly and never enters handleAbort. Track it centrally
            // so the next message always respawns the session. (Dormant in
            // production while cancelMode is 'standard' — the backend only
            // fires this listener on the close-fallback path — but registered
            // regardless so flipping the mode needs no launcher change.)
            backend.onSessionClosedByCancel(() => {
                if (this.backend === backend) this.acpSessionEnded = true
            })
            const handoffId = this.pendingHandoffSessionId
            const resumeSessionId = handoffId ?? this.session.sessionId
            if (resumeSessionId) {
                acpSessionId = await this.restorePinnedSession(backend, resumeSessionId)
                restored = true
            } else {
                acpSessionId = await backend.newSession({
                    cwd: this.session.path,
                    mcpServers: this.acpMcpServers
                })
            }
            this.acpSessionId = acpSessionId
            // The (re)established session is live: a close-path cancel that
            // ended a previous session does not apply to this one, and the
            // implicit-end detector is disarmed until the next cancel.
            this.acpSessionEnded = false
            this.cancelSinceEstablishment = false
            // Pin dshSessionId before the main loop so a runner restart can resume
            // (tiann/hapi#913: gate until the metadata write reaches the hub — a
            // SIGTERM before that strands the session). Persist even when the id
            // matches the requested resume: an explicit `--resume` on a fresh
            // Berry Bot row must still store it, and re-pinning a stored id is an
            // idempotent metadata merge.
            this.session.onSessionFound(acpSessionId)
            const flushed = await this.session.client.flushMetadata()
            if (!flushed) {
                // A respawn goes on without the ACK only when an earlier establishment of this launcher already wrote the
                // id down. One whose own first write was never confirmed may not (`bindingUnconfirmed`): the session
                // would run with nothing to resume it by.
                if (!opts.respawn || this.bindingUnconfirmed) throw bindingUnsavedError()
                logger.warn(`[dsh-acp] dshSessionId metadata write did not ACK within the flush window (acpSessionId=${acpSessionId})`)
            } else {
                this.bindingUnconfirmed = false
            }
        } catch (error) {
            if (generation && !opts.prepared) this.reloadGate?.noteCandidateFailure(generation)
            readiness.reject(error)
            throw error
        }

        const modelOption = backend.getConfigOptionByCategory(acpSessionId, 'model')
        if (!opts.respawn) {
            // Capture the server default BEFORE applying any override: an explicit
            // "Default" reset later in the session (queued as model: null) switches
            // back to this value; without it the reset would silently keep the
            // last explicitly-applied model.
            this.initialBackendModel = modelOption?.currentValue
                ?? backend.getSessionModelsMetadata(acpSessionId)?.currentModelId
                ?? null
            if (this.opts.model && modelOption) {
                this.currentBackendModel = await this.applyModelSwitch(backend, acpSessionId, this.opts.model)
            }
            if (!this.currentBackendModel) {
                this.currentBackendModel = this.initialBackendModel
            }
            this.opts.onConfigDiscovered?.(this.currentBackendModel)
        } else if (this.currentBackendModel && modelOption && modelOption.currentValue !== this.currentBackendModel) {
            // The respawned child starts from whatever the server persisted;
            // re-apply the live user preference so the retried batch runs on
            // the model the session is showing.
            await this.applyModelSwitch(backend, acpSessionId, this.currentBackendModel)
        }
        if (opts.respawn && this.currentReasoningEffort !== null) {
            // Same re-apply contract as the model preference, with one
            // difference: a failure here DROPS the effort preference. The
            // fresh session is the preference's only chance to re-materialize
            // (the old session it was proven on is gone), so a value the new
            // session rejects — e.g. after a model switch to one without that
            // effort level — is cleared instead of failing every later
            // respawn; the host is told so the hub picker follows.
            const reapplied = await this.applyEffortValue(backend, acpSessionId, this.currentReasoningEffort)
            if (reapplied === null) {
                this.currentReasoningEffort = null
                this.opts.onEffortRollback?.(undefined)
            }
        } else if (!opts.respawn && this.currentReasoningEffort === null) {
            // Nothing was requested for this session: adopt the level the agent
            // actually runs with (after any spawn-time model switch above) so
            // the picker shows it — dsh always runs on SOME level and its
            // stock adapter offers no "Default" to fall back to.
            const live = backend.getConfigOptionByCategory(acpSessionId, 'thought_level')?.currentValue
            if (live !== undefined) {
                this.currentReasoningEffort = live
                this.lastRequestedEffort = null
                this.opts.onEffortDiscovered?.(live)
            }
        }
        if (this.currentBackendModel) {
            this.messageBuffer.addMessage(`[MODEL:${this.currentBackendModel}]`, 'system')
        }
        readiness.resolve(acpSessionId)

        this.permissionHandler = new AcpPermissionHandler(
            this.session.client,
            backend,
            // The session's current permission mode drives auto-approval
            // decisions (e.g. yolo approves for the session); without this,
            // every DSH permission request escalates to a permission card.
            // Mid-session mode switches stay client-side: dsh has no runtime
            // mode RPC, so only spawn-time DSH_PERMISSION_MODE reaches the
            // server sandbox.
            () => this.session.getPermissionMode() as PermissionMode | undefined,
            {
                // Permission 'abort' decisions cancel through the backend
                // directly and never enter handleAbort: record the pending
                // close here so the main loop defers the next message until
                // the session/close response lands, exactly like a
                // handleAbort-initiated close. The cancel it issues also arms
                // the implicit-end detector, mirroring handleAbort.
                onAbortClose: (cancellation) => {
                    this.abortCompletion ??= cancellation
                    this.cancelSinceEstablishment = true
                },
                // Arms the implicit-end detector independently of the close
                // bookkeeping: the detector only needs to know a cancel was
                // issued through the backend, and this hook fires exactly
                // then (see AcpPermissionHandler.handlePermissionResponse).
                onCancelIssued: () => {
                    this.cancelSinceEstablishment = true
                },
                // A question or permission card on screen is the agent waiting on the person, not the turn gone
                // silent: hold the backend's stall watch from the moment the card is asked until it is answered
                // or cancelled, as agy does for its generation clock.
                onUserWait: () => backend.beginUserWait()
            }
        )
        this.launchedCatalogSeq = catalogSeq
        this.launchedCatalogFixedProxy = catalogFixedProxy
        if (this.catalogOverlayPath) {
            try {
                const info = await readCatalogOverlayInfo(this.catalogOverlayPath)
                this.launchedPiAiRoutes = new Set(info.piAiProviders.keys())
            } catch {
                // Not one that can be read here: nothing is known of its routes, so a later handoff checks
                // the process's route only by what the catalog names.
                this.launchedPiAiRoutes = new Set()
            }
        } else {
            this.launchedPiAiRoutes = new Set()
        }
        if (generation) this.reloadGate?.clearCandidateFailure(generation)
        this.launchedCatalogRevision = catalogRevision
        this.pendingHandoffSessionId = null
        this.reloadGate?.noteSpawned(fingerprint)
        if (!opts.respawn) {
            this.opts.onReady?.()
            // Publish at the same fence as session-ready, only for a validated
            // restore. A subsequent backend replacement invalidates this proof.
            const hostStartMarker = this.opts.hostStartMarker
            if (hostStartMarker && this.session.sessionId === acpSessionId && restored) {
                this.session.client.rpcHandlerManager.registerHandler(RPC_METHODS.ProbeDshResume, async (probe: DshResumeProbe) => {
                    if (this.shouldExit || this.backend !== backend || this.acpSessionEnded || this.respawnInProgress
                        || this.acpSessionId !== acpSessionId || !backend.isTransportAlive()) return { ready: false }
                    return {
                        ready: true, actionId: probe.actionId, generation: probe.generation,
                        sessionId: this.session.client.sessionId, dshSessionId: acpSessionId,
                        hostPid: process.pid, hostStartMarker
                    } satisfies DshResumeProof
                })
            }
        }
    }

    /**
     * Arm a fresh pending readiness handshake, make it current, and return
     * it. Called before the bridge build (pre-first-establishment
     * placeholder) and at the top of every respawn (before the teardown
     * awaits): catalog queries that arrive in those windows park on it.
     * establishBackend adopts the pending handshake, rebinds its backend,
     * and settles it with the establishment's outcome.
     */
    private armModelsReadiness(): DshModelsReadiness {
        let markReady!: (acpSessionId: string) => void
        let markFailed!: (error: unknown) => void
        const ready = new Promise<string>((resolve, reject) => {
            markReady = resolve
            markFailed = reject
        })
        // A failing establishment rejects `ready` through the reject wrapper;
        // with no catalog query parked on it yet, that rejection would
        // otherwise surface as an unhandled promise rejection.
        ready.catch(() => {})
        const readiness: DshModelsReadiness = {
            backend: null,
            promise: ready,
            settled: false,
            resolve: (acpSessionId) => {
                readiness.settled = true
                markReady(acpSessionId)
            },
            reject: (error) => {
                readiness.settled = true
                markFailed(error)
            }
        }
        this.modelsReadiness = readiness
        return readiness
    }

    /** Prepare the new ACP runtime without opening the existing DSH session.
     * DSH takes an exclusive writer lease on resume, so the old process must
     * close the session (flush and release) before the replacement may resume.
     * Once close has been sent, the old session must never serve a prompt
     * again: DSH disposes it even when its flush reports an error or the
     * reply is late, and a prompt sent there is lost or hits a disposed
     * session. Recovery is always the SAME id on a new child. */
    private async handoffBackend(signal: AbortSignal, canSwitch: () => boolean, fingerprint?: string): Promise<boolean> {
        const old = this.backend
        const id = this.acpSessionId
        const gate = this.reloadGate
        const catalogSeq = this.catalogLaunchSeq
        const catalogRevision = this.pendingCatalogRevision
        const env = this.resolveBackendEnv()
        // The actual overlay is included in the transaction, even though
        // catalog-only changes don't trigger a general update.
        const readInputs = (env: NodeJS.ProcessEnv) => readDshLaunchFingerprint(env)
        const inputs = fingerprint === undefined
            ? await gate?.getStableGeneration(() => readInputs(this.resolveBackendEnv()))
            : await readInputs(env)
        fingerprint ??= (await gate?.capture()) ?? undefined
        if (!old || !id || !gate || !fingerprint || !inputs || !canSwitch()) return false
        const generation = inputs
        if (gate.isCandidateCoolingDown(generation) || await gate.capture() !== fingerprint
            || await readInputs(env) !== generation || !canSwitch()) return false
        if (!old.supportsSessionClose()) {
            gate.noteCandidateFailure(generation)
            throw new Error('The current DSH cannot safely close and flush this session')
        }
        // The route table the next process would start with, read before this one is closed: one that would
        // make that process go at once is refused here, and the old session stays live (the caller says so).
        await preflightCatalogOverlayBeforeHandoff({
            targetOverlayPath: this.catalogOverlayPath,
            launchedPiAiRoutes: this.launchedPiAiRoutes,
            activeModel: this.currentBackendModel ?? old.getSessionModelsMetadata(id)?.currentModelId ?? null,
            env,
        })

        const statusMessage = 'DSH profile changed; reloading the session…'
        this.session.sendSessionEvent({ type: 'message', message: statusMessage })
        this.messageBuffer.addMessage(statusMessage, 'status')
        await this.questionBridge?.ensure()
        await this.assistantStreamBridge?.ensure()
        const prepared = {
            backend: this.createBackend(env),
            fingerprint,
            generation,
            catalogFixedProxy: this.pendingCatalogFixedProxy,
            catalogSeq,
            catalogRevision,
        }
        let cancelPreflight: (() => void) | undefined
        try {
            const stopped = new Promise<never>((_, reject) => {
                cancelPreflight = () => reject(new Error('DSH update stopped before closing the old session'))
                if (signal.aborted) cancelPreflight()
                else signal.addEventListener('abort', cancelPreflight, { once: true })
            })
            try {
                await Promise.race([prepared.backend.initialize({ timeoutMs: 10_000, expectedProtocolVersion: 1, signal }), stopped])
            } finally {
                if (cancelPreflight) signal.removeEventListener('abort', cancelPreflight)
            }
            if (!prepared.backend.supportsSessionClose()) {
                throw new Error('The updated DSH cannot safely close and flush this session on the next update')
            }
            if (!prepared.backend.supportsSessionResume() && !prepared.backend.supportsLoadSession()) {
                throw new Error('The updated DSH does not support resuming this session')
            }
            // Discard a candidate started across another disk write or after a
            // user Stop; the old session still owns its lease at this point.
            if (await readDshLaunchFingerprint(this.resolveBackendEnv()) !== inputs
                || await gate.capture() !== fingerprint || this.catalogLaunchSeq !== catalogSeq || !canSwitch()) return false
            this.pendingHandoffSessionId = id
            // Sending close ends the old session no matter how it answers.
            // From here the launcher either resumes this id on the prepared
            // child or reports a failed update — never a prompt to the old
            // session and never a fresh session for this Berry Bot row. A kill()
            // in this window must still tear the old child down, so keep a
            // retirement marker of our own rather than relying on
            // `backend === null` (kill would treat that as nothing to do).
            this.retiringBackend = old
            this.retiringPermissionHandler = this.permissionHandler
            this.acpSessionEnded = true
            this.backend = null
            this.acpSessionId = null
            this.permissionHandler = null
            this.armModelsReadiness()
            let closeConfirmed = false
            try {
                await old.closeSessionForHandoff(id)
                closeConfirmed = true
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                logger.warn('[dsh-acp] session/close during the update did not confirm', { message })
                const warning = 'DSH did not confirm that it saved the old session. Reconnecting to the same session ID.'
                this.session.sendSessionEvent({ type: 'message', message: warning })
                this.messageBuffer.addMessage(warning, 'status')
            } finally {
                // The old session is disposed by the close it already received,
                // and its transport going away is what releases a writer lease
                // the replacement may otherwise contend with. Retire it BEFORE
                // the candidate touches the session, in the same order a plain
                // respawn tears a dead backend down.
                try {
                    await this.retiringPermissionHandler?.cancelAll('DSH session reloading')
                } catch (error) {
                    logger.debug('[dsh-acp] permission cancelAll during handoff failed', error)
                }
                try {
                    await old.disconnect({ waitForTransport: true, ...(closeConfirmed ? {} : { requireAgentExit: true }) })
                } catch (error) {
                    if (!closeConfirmed) {
                        this.unconfirmedRetirement = old
                        this.modelsReadiness?.reject(error)
                        throw error
                    }
                    logger.debug('[dsh-acp] disconnect of the flushed old child failed', error)
                } finally {
                    this.retiringBackend = null
                    this.retiringPermissionHandler = null
                }
            }
            await this.respawnBackend({ statusMessage, prepared })
            return true
        } catch (error) {
            if (canSwitch() || this.backend !== old) gate.noteCandidateFailure(generation)
            if (!canSwitch() && this.backend === old) return false
            throw error
        } finally {
            if (this.backend !== prepared.backend) {
                await prepared.backend.disconnect({ waitForTransport: true }).catch(error => {
                    logger.debug('[dsh-acp] disconnect of unused update candidate failed', error)
                })
            }
            if (this.backend !== old && this.retiringBackend === old) {
                // Failure before the close block above ran (candidate checks):
                // the old session is still live and usable, so keep its
                // transport; only the close path may retire it.
                this.retiringBackend = null
                this.retiringPermissionHandler = null
            }
        }
    }

    /**
     * What a first establishment that failed leaves behind: nothing. The half-initialized backend is
     * disconnected the way a failed respawn disconnects its own, so the next message rebuilds from none
     * (`this.backend` is null, which is what the main loop checks before a batch). The failure is said in
     * the session here, once; the retries that follow say themselves (`reportUndispatched`).
     */
    private async dropUnopenedBackend(error: unknown): Promise<void> {
        const detail = error instanceof Error ? error.message : String(error)
        // The one failure a later respawn must not shrug off: nothing has written this session's id down yet, so
        // every establishment until one does refuses to send, as the first one did.
        if (isBindingUnsaved(error)) this.bindingUnconfirmed = true
        const partial = this.backend
        this.backend = null
        this.acpSessionId = null
        try {
            if (partial) await partial.disconnect({ waitForTransport: true })
        } catch (disconnectError) {
            logger.debug('[dsh-acp] disconnect of partial backend failed', disconnectError)
        }
        if (this.shouldExit) return
        logger.warn('[dsh-acp] the DSH session could not be opened', { message: detail })
        const message = `DSH session could not be opened: ${detail}. It is opened again when the next message arrives.`
        this.session.sendSessionEvent({ type: 'message', message })
        this.messageBuffer.addMessage(message, 'status')
    }

    /**
     * Tear down a dead backend and re-establish the ACP session on a fresh
     * `dsh --profile acp` child process.
     *
     * Once the dsh child dies its transport is closed permanently — every
     * request on it rejects immediately — so recovery requires a brand-new
     * backend: initialize, resume the pinned durable dshSessionId with the
     * SAME cwd used originally (dsh rejects mismatched resume cwds by
     * realpath comparison), re-apply the current model preference, and
     * re-arm the catalog readiness. Posts exactly one status line per
     * attempt: the 'connection lost; reconnecting' one for a child that went
     * away, or the line a planned restart passes in (`statusMessage`).
     *
     * Throws when re-establishment fails; `this.backend` is then null so the
     * next message starts a fresh attempt instead of reusing the corpse.
     */
    private async respawnBackend(opts: { statusMessage?: string; prepared?: DshPreparedBackend; quiet?: boolean } = {}): Promise<void> {
        if (this.respawnInProgress) {
            throw new Error('DSH reconnect already in progress')
        }
        this.respawnInProgress = true
        try {
            const statusMessage = opts.statusMessage ?? 'DSH connection lost; reconnecting…'
            if (!opts.prepared && !opts.quiet) {
                this.session.sendSessionEvent({ type: 'message', message: statusMessage })
                this.messageBuffer.addMessage(statusMessage, 'status')
            }
            const deadBackend = this.backend
            const deadPermissionHandler = this.permissionHandler
            // Detach everything bound to the dead backend BEFORE rebuilding so
            // concurrent aborts, catalog queries, and the retry below can only
            // ever observe the replacement.
            this.backend = null
            this.acpSessionId = null
            this.permissionHandler = null
            // Swap the catalog readiness to a fresh pending handshake BEFORE
            // the teardown awaits below: the standing one is settled on the
            // dead backend, and a picker query that lands while
            // cancelAll/disconnect are still in flight must park here to be
            // answered by the replacement establishment — not be served stale
            // metadata off the corpse. establishBackend adopts it. A handoff
            // already armed one over its close window: adopt that same
            // pending handshake instead of orphaning its waiters.
            if (!this.modelsReadiness || this.modelsReadiness.settled) {
                this.armModelsReadiness()
            }
            try {
                await deadPermissionHandler?.cancelAll(opts.statusMessage ? 'DSH session reloading' : 'DSH connection lost')
            } catch (error) {
                logger.debug('[dsh-acp] permission cancelAll during reconnect failed', error)
            }
            try {
                await deadBackend?.disconnect()
            } catch (error) {
                logger.debug('[dsh-acp] disconnect of dead backend failed', error)
            }
            if (this.shouldExit) throw new Error('Berry Bot session is closing')
            const retirement = this.unconfirmedRetirement
            if (retirement) {
                await retirement.disconnect({ waitForTransport: true, requireAgentExit: true })
                if (this.unconfirmedRetirement === retirement) this.unconfirmedRetirement = null
            }
            await this.establishBackend({ respawn: true, prepared: opts.prepared })
        } catch (error) {
            // establishBackend may have parked a half-initialized backend in
            // this.backend; drop it so the next message rebuilds cleanly.
            const partial = this.backend
            this.backend = null
            this.acpSessionId = null
            // A catalog query that parked during the teardown or the failed
            // rebuild must get the failure, not an eternal park: settle the
            // handshake armed at the top of this respawn (establishBackend
            // already settled its own adoptee, so this is usually a no-op —
            // it covers failures that predate the adopt, e.g. a synchronous
            // backend-factory throw). The next respawn attempt re-arms.
            const pending = this.modelsReadiness
            if (pending && !pending.settled) {
                pending.reject(error)
            }
            try {
                if (partial !== opts.prepared?.backend) await partial?.disconnect({ waitForTransport: true })
            } catch (disconnectError) {
                logger.debug('[dsh-acp] disconnect of partial backend failed', disconnectError)
            }
            throw error
        } finally {
            this.respawnInProgress = false
        }
    }

    protected async cleanup(): Promise<void> {
        const bridge = this.questionBridge
        const streamBridge = this.assistantStreamBridge
        const backend = this.backend
        const handler = this.permissionHandler
        this.questionBridge = null
        this.assistantStreamBridge = null
        this.backend = null // no further requests are admitted for this child
        this.clearAbortHandlers(this.session.client.rpcHandlerManager)
        this.reloadGate = null
        try {
            // ACP approval responders must be released, but do not send a
            // tool error to a live question before the child is stopped.
            try {
                await handler?.cancelAll('Session ended', { keepNativeQuestions: !!bridge })
            } finally {
                await backend?.disconnect({ waitForTransport: true })
            }
        } finally {
            this.permissionHandler = null
            await bridge?.stop().catch(error => logger.debug('[dsh-acp] question bridge cleanup failed', error))
            await streamBridge?.stop().catch(error => logger.debug('[dsh-acp] assistant stream bridge cleanup failed', error))
            await handler?.cancelAll('Session ended').catch(error => logger.debug('[dsh-acp] permission cleanup failed', error))
            this.happyServer?.stop()
            this.happyServer = null
        }
    }

    /** How long to wait before sending the failed turn again, or null when it
     * is not sent again: the budget is spent, the launcher is exiting, the
     * attempt already issued a tool call, it already ran for minutes (a hung
     * request dsh retried its full budget — not something to sit through twice
     * more), or the failure does not read as transient (utils/dshTurnFailure).
     * A stop is not checked here — the caller does, and a stop that lands in
     * the wait cuts it short (see runMainLoop). */
    private turnRetryDelay(failureText: string, retriesUsed: number, attemptMs: number): number | null {
        if (retriesUsed >= this.turnRetries || this.shouldExit) return null
        if (this.attemptIssuedToolCall) return null
        if (attemptMs > DSH_TURN_RETRY_MAX_ATTEMPT_MS) return null
        if (classifyDshTurnFailure(failureText).kind !== 'transient') return null
        return turnRetryDelayMs(retriesUsed + 1)
    }

    private handleAgentMessage(message: AgentMessage): void {
        const converted = convertAgentMessage(message)
        if (converted) this.session.sendAgentMessage(converted)
        // A plugin_manager change dsh marks "restart-required" makes the next
        // message replace the child first; every other message is a no-op here.
        this.reloadGate?.observeAgentMessage(message)

        switch (message.type) {
            case 'text':
                // Interim idle snapshots; the settled text arrives at the
                // segment boundary, which is what belongs in the local log.
                if (message.live) break
                this.messageBuffer.addMessage(message.text, 'assistant')
                break
            case 'generated_image':
                this.messageBuffer.addMessage(`Generated image: ${message.fileName}`, 'assistant')
                break
            case 'error':
                this.messageBuffer.addMessage(message.message, 'status')
                break
            case 'turn_complete':
                // dsh reports stopReason end_turn | max_tokens | cancelled
                // (verified against 0.2.2-rc.1): a max_tokens turn was cut
                // short by the context limit and must not read as a normal
                // completion.
                if (message.stopReason === 'max_tokens') {
                    // Remote clients see the transcript, not this local log:
                    // publish the truncation through the session event
                    // channel too, or a cut-short turn just falls silent in
                    // the web/mobile UI.
                    this.session.sendSessionEvent({
                        type: 'message',
                        message: 'Turn truncated: the model hit its output limit before finishing (max_tokens).'
                    })
                    this.messageBuffer.addMessage('Turn truncated: context limit reached', 'status')
                } else {
                    this.messageBuffer.addMessage('Turn complete', 'status')
                }
                break
            case 'tool_call':
            case 'tool_result':
                // Something went out into the world during this attempt: should
                // it fail from here on, the turn is not sent again (see
                // turnRetryDelay).
                this.attemptIssuedToolCall = true
                break
            case 'usage':
            case 'reasoning':
            case 'plan':
            case 'round_summary':
                break
            default: {
                const _exhaustive: never = message
                return _exhaustive
            }
        }
    }

    /**
     * Switch the DSH model through `session/set_config_option` — dsh does not
     * implement `session/set_model` (verified against 0.2.0-rc.2: -32601).
     * Model ids are opaque config-option values (JSON provider+model tuples)
     * and are sent back verbatim; unknown ids fail loud with -32602.
     * Returns the applied model, or null when the switch failed (caller keeps
     * the previous model).
     */
    private async applyModelSwitch(
        backend: ReturnType<typeof createDshBackend>,
        acpSessionId: string,
        model: string
    ): Promise<string | null> {
        const option = backend.getConfigOptionByCategory(acpSessionId, 'model')
        if (!option) {
            logger.warn('[dsh-acp] Cannot switch model: agent exposes no model config option')
            this.session.sendSessionEvent({
                type: 'message',
                message: 'Cannot switch model: the DSH agent exposes no model config option.'
            })
            return null
        }
        try {
            await backend.setConfigOption(acpSessionId, option.id, model)
            this.currentBackendModel = model
            // dsh records the new route as a bare {provider, model} selection,
            // which resets the session's reasoning effort to the new model's
            // default; the effort step of this batch re-asserts the preference.
            this.effortResetByModelSwitch = true
            this.messageBuffer.addMessage(`[MODEL:${model}]`, 'system')
            return model
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            logger.warn('[dsh-acp] model switch failed', { message })
            this.session.sendSessionEvent({
                type: 'message',
                message: `Failed to switch DSH model: ${message}`
            })
            return null
        }
    }

/**
     * Apply a reasoning-effort change through the 'reasoning_effort' config
     * option (category thought_level). DSH's value space is the model's
     * effort ids (off/low/high/max for DeepSeek); '' ("Provider default") is
     * only a legal level where the model declares no default effort, so the
     * picker's null ("Default") maps to '' and is bounced back to the live
     * level when the model does not offer it. A model switch resets the
     * agent-side level, so an unchanged preference is re-sent after one.
     * Returns the applied value,
     * or null when the switch failed or the model exposes no thought_level
     * option (the caller keeps the previous effort and corrects the host via
     * onEffortRollback) — the same contract as applyModelSwitch. A request
     * that already matches the live value returns it without a wire call.
     */
    private async applyReasoningEffort(
        backend: ReturnType<typeof createDshBackend>,
        acpSessionId: string,
        effort: string | null
    ): Promise<string | null> {
        const value = effort ?? ''
        // 请求值没变（哪怕上次被收敛成了模型支持的较低档）就不用再发一遍。
        if (!this.effortResetByModelSwitch && this.lastRequestedEffort !== null && value === this.lastRequestedEffort) {
            return this.currentReasoningEffort ?? value
        }
        if (!this.effortResetByModelSwitch && this.lastRequestedEffort === null && value === this.currentReasoningEffort) return value
        return this.applyEffortValue(backend, acpSessionId, value)
    }

    /**
     * Fire the set_config_option for a concrete effort value without the
     * preference dedupe — the respawn path re-applies the live preference to
     * a FRESH session whose server-side thought level is unknown, so even a
     * value equal to `currentReasoningEffort` must go over the wire.
     * Only a success updates the tracked preference; on failure the previous
     * value stands and null is returned.
     */
    private async applyEffortValue(
        backend: ReturnType<typeof createDshBackend>,
        acpSessionId: string,
        value: string
    ): Promise<string | null> {
        const option = backend.getConfigOptionByCategory(acpSessionId, 'thought_level')
        if (!option) {
            logger.warn('[dsh-acp] Cannot set reasoning effort: agent exposes no thought_level config option')
            this.session.sendSessionEvent({
                type: 'message',
                message: 'Cannot set reasoning effort: the current DSH model exposes no thought levels.'
            })
            return null
        }
        if (value === '' && !effortChoices(option).some((choice) => choice.value === '')) {
            // dsh only accepts "" when the model declares no default effort;
            // its stock adapter always declares one. "Default" is then not a
            // switch: never send it (it would be rejected and, re-queued every
            // turn, fail every turn) — keep the live level and let the caller
            // report it through onEffortRollback.
            const live = option.currentValue
            if (live !== undefined) {
                this.currentReasoningEffort = live
            }
            this.effortResetByModelSwitch = false
            return null
        }
        // 请求的档位不是这个模型支持的（默认最高档 `max` 对很多模型都超纲）：先收敛到模型可用的最高档。
        const clamped = value === '' ? value : clampEffortToOption(value, option)
        if (clamped !== value) {
            logger.debug('[dsh-acp] reasoning effort not offered by this model; using the highest supported level', {
                requested: value,
                using: clamped,
            })
        }
        try {
            await backend.setConfigOption(acpSessionId, option.id, clamped)
            this.currentReasoningEffort = clamped
            this.lastRequestedEffort = value
            this.effortResetByModelSwitch = false
            // 收敛过的档位要告诉 host，否则选择器一直显示模型不支持的 `max`。
            if (clamped !== value) this.opts.onEffortDiscovered?.(clamped)
            this.messageBuffer.addMessage(`[EFFORT:${clamped || 'default'}]`, 'system')
            return clamped
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            // 选项列表可能滞后（模型目录刚变）：服务端说「不认识这个强度」时，退回它当前的值/最高可用档再试一次，
            // 不把注定失败的消息每一轮都抛给用户。
            // Providers word it differently ("unknown reasoning effort …", "Unsupported value: … is not supported
            // with the … model", "unsupported reasoning effort"); any of them means the same thing: this model does
            // not take that level, so fall back once instead of failing every turn.
            if (/unknown reasoning effort|unsupported (?:reasoning )?effort|unsupported value|not supported with the .* model/i.test(message)) {
                // 选项表可能滞后：退到当前档、再退到「除被拒值以外可用的最高档」。
                const others = effortChoices(option)
                    .filter((choice) => choice.value !== '' && choice.value !== clamped)
                    .map((choice, index) => ({ value: choice.value, rank: EFFORT_ORDER.indexOf(choice.value.toLowerCase() as typeof EFFORT_ORDER[number]), index }))
                    .sort((a, b) => (a.rank === b.rank ? a.index - b.index : a.rank - b.rank))
                const fallback = option.currentValue !== undefined && option.currentValue !== clamped
                    ? option.currentValue
                    : (others[others.length - 1]?.value ?? '')
                if (fallback !== clamped) {
                    try {
                        await backend.setConfigOption(acpSessionId, option.id, fallback)
                        this.currentReasoningEffort = fallback
                        this.lastRequestedEffort = value
                        this.effortResetByModelSwitch = false
                        // The host must hear about the level that actually took, or its picker keeps showing the
                        // rejected one and every client keeps sending it.
                        this.opts.onEffortDiscovered?.(fallback)
                        this.messageBuffer.addMessage(`[EFFORT:${fallback || 'default'}]`, 'system')
                        return fallback
                    } catch (retryError) {
                        logger.warn('[dsh-acp] reasoning effort fallback failed', {
                            message: retryError instanceof Error ? retryError.message : String(retryError),
                        })
                    }
                }
            }
            logger.warn('[dsh-acp] reasoning effort switch failed', { message })
            this.session.sendSessionEvent({
                type: 'message',
                message: `Failed to switch DSH reasoning effort: ${message}`
            })
            return null
        }
    }

    /** The live effort preference in the picker's domain: undefined = none
     * tracked, null = "Default" (DSH's ''), string = a concrete value. This
     * is what onEffortRollback reports after a failed apply. */
    private liveEffortPreference(): string | null | undefined {
        if (this.currentReasoningEffort === null) return undefined
        return this.currentReasoningEffort === '' ? null : this.currentReasoningEffort
    }

    private async handleAbort(leavingRemote = false): Promise<void> {
        // Bump first, synchronously: the respawn branch compares generations
        // around its resume/new-session `await`s to detect aborts that land
        // inside that window.
        this.abortGeneration += 1
        // A plain Stop takes the batch currently being prepared or run out of
        // circulation but does not discard later queued messages. Terminal
        // teardown releases all unstarted rows without acknowledging them.
        this.abortController.abort()
        this.abortController = new AbortController()
        const waitingIds = leavingRemote ? this.session.queue.pendingLocalIds() : []
        if (leavingRemote) this.session.queue.reset()
        if (waitingIds.length > 0) void this.session.client.restoreSteerDelivery(waitingIds)
        // Record the abort synchronously: the main loop awaits
        // abortCompletion before dequeuing the next message. Also arm the
        // implicit-end detector: this cancel may (on a custom wrapper) close
        // the session, which is only observable through the next prompt's
        // terminal session-gone rejection.
        this.cancelSinceEstablishment = true
        this.abortCompletion ??= this.closeSessionForAbort()
        try {
            await this.abortCompletion
            await this.permissionHandler?.cancelAll('User aborted', { keepNativeQuestions: true })
            if (!this.unconfirmedRetirement) {
                this.session.sendSessionEvent({ type: 'message', message: 'Session aborted' })
                this.messageBuffer.addMessage('Turn aborted', 'status')
            }
        } finally {
            this.session.onThinkingChange(false)
        }
    }

    private async closeSessionForAbort(): Promise<void> {
        const backend = this.backend
        const id = this.acpSessionId
        if (!backend || !id) return
        if (!backend.supportsDurableSessionStop()) {
            await backend.cancelPrompt(id)
            this.session.sendSessionEvent({ type: 'message', message: 'This DSH can cancel the current turn but cannot confirm that background subagents stopped.' })
            return
        }

        // A cancelled root turn can resolve before its descendants drain.
        // Only close provides that guarantee. Resume lazily on the next turn.
        this.pendingHandoffSessionId = id
        this.retiringBackend = backend
        this.retiringPermissionHandler = this.permissionHandler
        this.backend = null
        this.acpSessionId = null
        this.permissionHandler = null
        this.acpSessionEnded = true
        this.armModelsReadiness().reject(new Error('DSH session is stopped; it will resume on the next turn'))
        let confirmed = false
        try {
            // Release ACP approvals so close can drain, while DSH itself
            // cancels native question waits. Returning an error to the tool
            // before the DSH turn aborts could let the model continue briefly.
            const cancellingPermissions = this.retiringPermissionHandler?.cancelAll('User aborted', { keepNativeQuestions: true })
            void cancellingPermissions?.catch(error => logger.debug('[dsh-acp] Stop permission cleanup failed', error))
            try {
                await backend.closeSessionForStop(id)
                confirmed = true
            } catch (error) {
                logger.warn('[dsh-acp] session close during Stop was not confirmed', error)
            }
            try {
                await backend.disconnect({ waitForTransport: true, requireAgentExit: !confirmed })
            } catch (error) {
                if (confirmed) {
                    logger.debug('[dsh-acp] disconnect after confirmed Stop failed', error)
                } else {
                    this.unconfirmedRetirement = backend
                    logger.warn('[dsh-acp] Stop could not verify the old child exited', error)
                    this.session.sendSessionEvent({ type: 'message', message: 'DSH could not confirm that background work stopped. New turns are held until the old process exits.' })
                }
            }
        } finally {
            const retired = this.retiringPermissionHandler
            this.retiringBackend = null
            this.retiringPermissionHandler = null
            if (!this.unconfirmedRetirement) await retired?.cancelAll('User aborted')
        }
    }

    private async handleExitFromUi(): Promise<void> {
        await this.requestExit('exit', () => this.handleAbort(true))
    }
}

/** Selectable choices of a thought_level option; a wrapper may advertise the
 * option without a choice list. */
function effortChoices(option: AcpConfigOptionDescriptor): Array<{ value: string; name?: string }> {
    return Array.isArray(option.options) ? option.options : []
}

/** 从低到高的推理强度次序（provider 可能只实现其中一部分）。 */
const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/**
 * 请求的档位不在当前模型暴露的选项里时，用它替：**可用选项里最高的一档**。
 *
 * 默认档位是「最高」（`DEFAULT_CLAUDE_EFFORT = 'max'`），但具体模型（例如
 * `shadow/deepseek-v4-flash-aipm`）只认自己的几档，直接发 `max` 会被 DSH 以
 * `Invalid params: unknown reasoning effort …: max` 拒绝，而且每一轮都重试失败一次
 * （2026-12-21 用户反馈）。这里在发之前就收敛到模型真支持的档位，不发注定被拒的值。
 */
function clampEffortToOption(value: string, option: AcpConfigOptionDescriptor): string {
    const choices = effortChoices(option)
    if (choices.length === 0) return value
    if (choices.some((choice) => choice.value === value)) return value
    const rank = new Map<string, number>(EFFORT_ORDER.map((level, index) => [level, index]))
    const ranked = choices
        .filter((choice) => choice.value !== '')
        .map((choice, index) => ({ value: choice.value, rank: rank.get(choice.value.toLowerCase()) ?? -1, index }))
        .sort((a, b) => (a.rank === b.rank ? a.index - b.index : a.rank - b.rank))
    return ranked[ranked.length - 1]?.value ?? value
}

function toAcpMcpServers(config: Record<string, { command: string; args: string[] }>): McpServerStdio[] {
    return Object.entries(config).map(([name, entry]) => ({
        name,
        command: entry.command,
        args: entry.args,
        env: []
    }))
}

/** Terminal session-gone JSON-RPC rejection phrasings, matched on the error
 * message: generic JSON-RPC error codes alone do not identify a closed session.
 * These are the answers a server gives when the targeted session no longer
 * exists — e.g. a custom dsh wrapper (BERRY_DSH_ACP_COMMAND) that closed the
 * session on session/cancel. Broad substring matching is only for that path. */
const SESSION_GONE_REJECTION_PATTERNS = [
    'session not found',
    'unknown session',
    'no such session',
    'session expired',
    'expired session',
    'session has expired',
    'session already closed',
    'session is closed'
]

function isPinnedSessionGone(message: string, id: string): boolean {
    const text = message.trim()
    const suffix = `: ${id}`
    return text.endsWith(suffix) && SESSION_GONE_REJECTION_PATTERNS.includes(text.slice(0, -suffix.length).toLowerCase())
}

function isSessionGoneRejection(message: string): boolean {
    const normalized = message.toLowerCase()
    return SESSION_GONE_REJECTION_PATTERNS.some((pattern) => normalized.includes(pattern))
}
