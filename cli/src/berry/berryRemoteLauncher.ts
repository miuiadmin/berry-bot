import React from 'react'
import type { PermissionMode } from '@berry/protocol/types'
import { logger } from '@/ui/logger'
import { convertAgentMessage } from '@/agent/messageConverter'
import type { AgentMessage, PromptContent } from '@/agent/types'
import {
    RemoteLauncherBase,
    type RemoteLauncherDisplayContext,
    type RemoteLauncherExitReason
} from '@/modules/common/remote/RemoteLauncherBase'
import { RemoteModeDisplay } from '@/ui/ink/RemoteModeDisplay'
import { AcpPermissionHandler } from '@/modules/common/permission/AcpPermissionHandler'
import { buildBerryMcpBridge } from '@/codex/utils/buildBerryMcpBridge'
import { PromptDelivery, PromptDeliveryRecord, PromptSendSettler } from '@/api/promptDelivery'
import { createBerryBackend, resolveBerryDataDir } from './utils/berryBackend'
import { seedBerryBotMcpBridge } from './utils/berryMcpSeed'
import { buildBerryPromptContent } from './utils/berryPromptContent'
import type { BerrySession } from './session'

export class BerryRemoteLauncher extends RemoteLauncherBase {
    private backend: ReturnType<typeof createBerryBackend> | null = null
    private permissionHandler: AcpPermissionHandler | null = null
    private abortController = new AbortController()
    /** Settles a send that did not end in Berry having the prompt (`PromptSendSettler`). */
    private readonly promptSends = new PromptSendSettler({
        agent: 'Berry',
        say: (message) => {
            this.session.sendSessionEvent({ type: 'message', message })
            this.messageBuffer.addMessage(message, 'status')
        },
    })
    /** The session's model, seeded from the spawn-time lever
     * (BERRY_AGENT_MODEL). Berry has no runtime model surface, so this never
     * changes after launch — it exists so the host can be told what the
     * session runs on. */
    private currentBackendModel: string | null = null
    private displayPermissionMode: PermissionMode | undefined
    /** Isolated berry dataDir (sessions.db + sticky tool-policy.json) keyed
     * by the Berry Bot row id — stable across respawns and runner restarts. */
    private readonly dataDir: string
    /** Berry Bot MCP bridge HTTP server; seeded into the berry plugin face once
     * per launch (the URL is stable across backend respawns). */
    private happyServer: { stop: () => void } | null = null

    constructor(
        private readonly session: BerrySession,
        private readonly opts: {
            /** Spawn-time model override (`provider/model-id`; passed to the
             * child as BERRY_AGENT_MODEL — berry's only model lever, read at
             * process start; there is no runtime switch to apply). */
            model?: string
            onConfigDiscovered?: (model: string | null) => void
        } = {}
    ) {
        super(process.env.DEBUG ? session.logPath : undefined)
        this.dataDir = resolveBerryDataDir(session.client.sessionId)
    }

    async launch(): Promise<RemoteLauncherExitReason> {
        return this.start({ onExit: () => this.handleExitFromUi() })
    }

    async kill(): Promise<void> {
        if (!this.backend) return
        await this.handleAbort()
    }

    /**
     * Mirror a mid-session permission-mode switch into the terminal log.
     *
     * Berry has no session/set_mode (and no other runtime mode RPC): the
     * Berry Bot permission bridge is the ONLY live enforcement — it consults the
     * session's current mode through the getter handed to
     * AcpPermissionHandler on every request_permission (read-only denies
     * writes via the classifier, yolo auto-approves), so a switch takes
     * effect on the very next request without any agent-side push. All this
     * method does is publish the display mode immediately instead of at the
     * next turn boundary.
     */
    async applyModeNow(): Promise<void> {
        if (!this.backend || !this.session.sessionId) return
        this.applyDisplayMode(this.session.getPermissionMode() as PermissionMode | undefined)
    }

    protected createDisplay(context: RemoteLauncherDisplayContext): React.ReactElement {
        return React.createElement(RemoteModeDisplay, {
            ...context,
            agentLabel: 'Berry'
        })
    }

    /**
     * Spawn a berry ACP backend with the session's spawn-time levers: the
     * model override (BERRY_AGENT_MODEL) and the isolated data dir
     * (BERRY_AGENT_DATA_DIR). Berry reads both only at process start, so
     * every backend creation — initial launch and respawn alike — must go
     * through here.
     */
    private spawnBackend(): ReturnType<typeof createBerryBackend> {
        const backend = createBerryBackend(process.env, {
            model: this.opts.model,
            dataDir: this.dataDir
        })
        backend.onStderrError((error) => {
            logger.debug('[berry-acp] stderr error', error)
            this.session.sendSessionEvent({ type: 'message', message: error.message })
            this.messageBuffer.addMessage(error.message, 'status')
        })
        return backend
    }

    protected async runMainLoop(): Promise<void> {
        // Berry's ACP face rejects non-empty session/new|load mcpServers
        // (-32602, deliberate v1 boundary): MCP clients load through the
        // berry plugin face (enabled.yaml core:mcp row, in the isolated
        // per-row dataDir). Berry ships no native ask-user tool at all —
        // the bridge is the only way its model can ask the user. The seed
        // MUST land before spawnBackend(): berry reads enabled.yaml only at
        // process start. The escalate closure reads the CURRENT handler
        // (respawn swaps it; mid-respawn it is briefly null → canceled).
        const { server: happyServer, mcpServers } = await buildBerryMcpBridge(this.session.client, {
            enableChangeTitle: false,
            skillLookup: { workingDirectory: this.session.path, flavor: 'berry' },
            askUserTool: {
                escalate: async (input) => {
                    const handler = this.permissionHandler
                    if (!handler) {
                        return { status: 'canceled' as const, reason: 'Berry session is not established' }
                    }
                    return await handler.askUser(input)
                }
            }
        })
        this.happyServer = happyServer
        seedBerryBotMcpBridge(this.dataDir, mcpServers.berry)

        // `let`: a mid-loop respawn replaces both the backend instance and the
        // ACP session id it talks to.
        let backend = this.spawnBackend()
        this.backend = backend
        // Native session_info_update titles are deliberately NOT mirrored:
        // the Hub owns Berry session titles, matching the other ACP flavors
        // without a native rename tool. Mirroring a native title into
        // metadata.summary would suppress the Hub's own title generation.

        // No ListBerryModels catalog RPC: the hub route is retired and berry
        // exposes no model config-option surface to read one from (the rail
        // was a phantom — BERRY_AGENT_MODEL at spawn is the only lever).

        await backend.initialize()
        let acpSessionId = await this.establishAcpSession(backend)
        this.session.onSessionFound(acpSessionId)

        // Berry's ONLY model lever is spawn-time: BERRY_AGENT_MODEL is read
        // once at process start (spawnBackend above) and the agent has no
        // runtime model RPC — so there is nothing to discover or switch, and
        // queued mode.model fields are ignored rather than answered with a
        // 'Cannot switch model' failure. Seed the tracked model from the
        // spawn lever so the host still learns what the session runs on.
        this.currentBackendModel = this.opts.model ?? null
        this.opts.onConfigDiscovered?.(this.currentBackendModel)
        if (this.currentBackendModel) {
            this.messageBuffer.addMessage(`[MODEL:${this.currentBackendModel}]`, 'system')
        }

        // Auto-approval consults the LIVE session mode through the getter:
        // a mid-turn switch to yolo starts auto-approving request_permission
        // immediately. Berry has no agent-side mode axis to push (no
        // session/set_mode, no sandbox preset RPC) — the Berry Bot permission
        // bridge is the only enforcement layer.
        this.permissionHandler = new AcpPermissionHandler(
            this.session.client,
            backend,
            () => this.session.getPermissionMode() as PermissionMode | undefined,
            // Berry persists allow_always answers STICKILY in tool-policy.json
            // (surviving even process restarts). A Berry Bot "allow for session"
            // pick means exactly one session, so it must map to allow_once
            // there; other flavors keep the shared default.
            { sessionScopedPermissionGrants: true }
        )
        this.applyDisplayMode(this.session.getPermissionMode() as PermissionMode | undefined)
        this.setupAbortHandlers(this.session.client.rpcHandlerManager, {
            onAbort: () => this.handleAbort(),
            onSwitch: () => this.handleExitFromUi()
        })

        while (!this.shouldExit) {
            // Capture the signal per iteration (ported from dsh): handleAbort
            // swaps in a fresh AbortController right after aborting, so
            // re-reading this.abortController.signal below would see the
            // replacement (never aborted) and mistake an aborted wait for a
            // closed queue — breaking the loop and killing the whole session
            // on a Stop that arrived while the queue was idle. The captured
            // signal stays aborted forever, so the iteration continues and
            // re-waits on the fresh controller.
            const signal = this.abortController.signal
            // Not acknowledged as it leaves the queue. The batch is committed when Berry shows it has the prompt
            // (`PromptDelivery`); until then a failure is about delivery — the batch is given back or held as "outcome
            // unknown", never a prompt the hub was told was consumed and that never ran.
            const batch = await this.session.queue.waitForDeferredBatch(signal)
            if (!batch) {
                if (signal.aborted && !this.shouldExit) continue
                break
            }

            // Display-only: read-only turns are still SENT — the Berry Bot
            // permission bridge classifies and denies write requests; there is
            // no agent-side sandbox switch that could fail and skip the
            // turn.
            this.applyDisplayMode(batch.mode.permissionMode)

            // No per-turn model handling: berry has no runtime model surface
            // (BERRY_AGENT_MODEL is spawn-time only), so a queued mode.model
            // — including the picker's null "Default" — is ignored instead of
            // being answered with a 'Cannot switch model' failure every turn.

            this.session.onThinkingChange(true)
            this.messageBuffer.addMessage(batch.message, 'user')
            // Image attachments are read once here (authorized per session)
            // and the built content is reused verbatim by the respawn retry,
            // so a reconnect never re-reads or re-orders the batch's images.
            // Per-image failures are handled inside (status notice + skip);
            // this guard only catches unexpected preparation errors so they
            // degrade to a text-only turn instead of killing the loop.
            let prompt: PromptContent[]
            try {
                prompt = await buildBerryPromptContent(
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
                logger.warn('[berry-acp] prompt preparation failed', { message })
                prompt = [{ type: 'text', text: batch.message }]
            }
            const promptText = prompt.find((block) => block.type === 'text')?.text ?? batch.message
            const record: PromptDeliveryRecord = {
                text: batch.message,
                ...(promptText !== batch.message ? { asSent: [promptText] } : {}),
            }
            try {
                let delivery = new PromptDelivery({ client: this.session.client, queue: this.session.queue, batch, record, onStall: this.promptSends.onStall })
                for (;;) {
                    try {
                        const sent = await backend.prompt(acpSessionId, prompt, (message) => this.handleAgentMessage(message), delivery.promptOptions)
                        if (sent === false) {
                            await this.promptSends.settleNotSent(delivery, this.shouldExit ? undefined : signal)
                        } else {
                            delivery.noteTaken()
                            this.promptSends.noteDelivered()
                        }
                        break
                    } catch (error) {
                        // The agent's transport is gone, or it answered with an error. `PromptSendSettler` tells which,
                        // and what became of the prompt — sent again only when nothing reached the agent, and then
                        // at most once more. The backend and the session id follow a respawn.
                        const settlement = await this.promptSends.settleRejectedAfterRespawn(delivery, error, {
                            signal: this.shouldExit ? undefined : signal,
                            respawn: async () => {
                                const respawned = await this.respawnBackend()
                                if (!respawned) return false
                                backend = respawned.backend
                                acpSessionId = respawned.acpSessionId
                                return true
                            },
                        })
                        if (settlement === 'again') {
                            delivery = new PromptDelivery({ client: this.session.client, queue: this.session.queue, batch, record, onStall: this.promptSends.onStall })
                            continue
                        }
                        if (settlement === 'turn-failed') this.reportPromptFailure(error)
                        break
                    }
                }
            } finally {
                this.session.onThinkingChange(false)
                await this.permissionHandler?.cancelAll('Prompt finished')
                if (this.session.queue.size() === 0 && !this.shouldExit) {
                    this.session.sendSessionEvent({ type: 'ready' })
                }
            }
        }
    }

    protected async cleanup(): Promise<void> {
        this.clearAbortHandlers(this.session.client.rpcHandlerManager)
        await this.permissionHandler?.cancelAll('Session ended')
        this.permissionHandler = null
        await this.backend?.disconnect()
        this.backend = null
        if (this.happyServer) {
            this.happyServer.stop()
            this.happyServer = null
        }
    }

    /**
     * Establish an ACP session on `backend`: restore the persisted Berry
     * session id through `session/load` when the backend advertises
     * `agentCapabilities.loadSession`, otherwise (no persisted id,
     * unsupported, or load failure) start a fresh one. Shared by the
     * initial launch and the post-crash respawn.
     */
    private async establishAcpSession(
        backend: ReturnType<typeof createBerryBackend>
    ): Promise<string> {
        const resumeSessionId = this.session.sessionId
        if (resumeSessionId) {
            try {
                // Berry has NO session/resume — its resume path is
                // session/load (agentCapabilities.loadSession: replay the
                // full stored history, then live-attach). The replayed
                // history is suppressed so it never reaches the hub
                // transcript (the Hub stays the transcript source).
                if (!backend.supportsLoadSession()) {
                    throw new Error('Berry ACP server does not advertise session/load (agentCapabilities.loadSession)')
                }
                const sessionId = await backend.suppressUpdatesDuring(() =>
                    backend.loadSession({
                        sessionId: resumeSessionId,
                        cwd: this.session.path,
                        mcpServers: []
                    })
                )
                // Berry answers session/load with {} — AcpSdkBackend.loadSession
                // then falls back to the REQUESTED id (verified semantics), so
                // the persisted id is what both sides keep using.
                return sessionId || resumeSessionId
            } catch (error) {
                logger.warn('[berry-acp] session/load failed, starting a new session', error)
                this.session.sendSessionEvent({
                    type: 'message',
                    message: 'Berry session load failed; starting a new session.'
                })
            }
        }
        return backend.newSession({
            cwd: this.session.path,
            // Protocol boundary (regression pin): berry's ACP face rejects
            // non-empty mcpServers with -32602 — the berry-bot bridge rides the
            // plugin face (enabled.yaml) instead, see runMainLoop.
            mcpServers: []
        })
    }

    /**
     * Rebuild the ACP backend after its subprocess died mid-session. The
     * transport never comes back on its own — every later prompt on the dead
     * backend fails — so prompt-level recovery means: dispose the dead
     * backend, spawn a fresh one (same spawn-time model + dataDir levers),
     * re-establish the ACP session (loading the persisted Berry session id
     * when possible), and rebind the per-backend state (permission bridge,
     * model). Returns the new backend + session id, or null when the
     * respawn itself failed — the caller then reports the original prompt
     * error and the loop stays alive for the next turn.
     *
     * What became of the prompt that failed is not decided here: a prompt the
     * old agent may have read is not sent again on the fresh one
     * (`PromptSendSettler.settleRejectedAfterRespawn`).
     */
    private async respawnBackend(): Promise<{
        backend: ReturnType<typeof createBerryBackend>
        acpSessionId: string
    } | null> {
        this.session.sendSessionEvent({
            type: 'message',
            message: 'Berry agent process exited; restarting it.'
        })
        this.messageBuffer.addMessage('Berry agent exited — restarting', 'status')

        // The permission bridge is bound to the dead backend's transport;
        // cancel whatever is still pending through it before dropping it.
        const deadBackend = this.backend
        this.backend = null
        try {
            await this.permissionHandler?.cancelAll('Backend respawned')
        } catch (error) {
            logger.debug('[berry-acp] cancelAll during respawn failed', error)
        }
        this.permissionHandler = null
        try {
            await deadBackend?.disconnect()
        } catch (error) {
            logger.debug('[berry-acp] disconnect of dead backend failed', error)
        }

        try {
            const backend = this.spawnBackend()
            this.backend = backend
            await backend.initialize()
            const acpSessionId = await this.establishAcpSession(backend)
            this.session.onSessionFound(acpSessionId)

            // No model state to rebind: the spawn-time BERRY_AGENT_MODEL lever
            // rides spawnBackend itself (the fresh child re-applies it), and
            // berry has no runtime model RPC to re-assert.

            this.permissionHandler = new AcpPermissionHandler(
                this.session.client,
                backend,
                () => this.session.getPermissionMode() as PermissionMode | undefined,
                { sessionScopedPermissionGrants: true }
            )
            this.messageBuffer.addMessage('Berry agent restarted', 'status')
            return { backend, acpSessionId }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            logger.warn('[berry-acp] respawn failed', { message })
            this.session.sendSessionEvent({
                type: 'message',
                message: `Berry agent restart failed: ${message}`
            })
            this.messageBuffer.addMessage(`Berry agent restart failed: ${message}`, 'status')
            return null
        }
    }

    private reportPromptFailure(error: unknown): void {
        const message = error instanceof Error ? error.message : String(error)
        logger.warn('[berry-acp] prompt failed', { message })
        this.session.sendSessionEvent({ type: 'message', message: `Berry prompt failed: ${message}` })
        this.messageBuffer.addMessage(`Berry prompt failed: ${message}`, 'status')
    }

    private handleAgentMessage(message: AgentMessage): void {
        const converted = convertAgentMessage(message)
        if (converted) this.session.sendAgentMessage(converted)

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
                this.messageBuffer.addMessage('Turn complete', 'status')
                break
            case 'usage':
            case 'reasoning':
            case 'tool_call':
            case 'tool_result':
            case 'plan':
            case 'round_summary':
                break
            default: {
                const _exhaustive: never = message
                return _exhaustive
            }
        }
    }

    /** Mirrors the effective permission mode into the terminal log so remote
     *  sessions show what the bridge will auto-approve (kimi-style). */
    private applyDisplayMode(permissionMode: PermissionMode | undefined): void {
        if (permissionMode && permissionMode !== this.displayPermissionMode) {
            this.displayPermissionMode = permissionMode
            this.messageBuffer.addMessage(`[MODE:${permissionMode}]`, 'system')
        }
    }

    private async handleAbort(): Promise<void> {
        // Tear the queue wait down synchronously, BEFORE any await (ported
        // from dsh): aborting (and replacing) the controller first unparks a
        // waiting loop iteration via its captured signal so it re-waits on
        // the fresh controller instead of dying, and resetting the queue
        // before the cancel requests go on the wire drops anything queued
        // ahead of the stop — the in-flight prompt can complete while
        // cancelPrompt is still pending, and the loop would otherwise
        // dequeue that already-aborted follow-up and run it after the user
        // saw "Session aborted".
        this.abortController.abort()
        this.abortController = new AbortController()
        this.session.queue.reset()
        if (this.backend && this.session.sessionId) {
            await this.backend.cancelPrompt(this.session.sessionId)
        }
        await this.permissionHandler?.cancelAll('User aborted')
        this.session.sendSessionEvent({ type: 'message', message: 'Session aborted' })
        this.session.onThinkingChange(false)
        this.messageBuffer.addMessage('Turn aborted', 'status')
    }

    private async handleExitFromUi(): Promise<void> {
        await this.requestExit('exit', () => this.handleAbort())
    }
}
