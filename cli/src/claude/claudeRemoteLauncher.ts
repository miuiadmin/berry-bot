import React from "react";
import { randomUUID } from "node:crypto";
import { Session } from "./session";
import { claudeRemote, type ClaudeSteerTarget, type CompactSummaryPayload } from "./claudeRemote";
import { convertAgentMessage } from "@/agent/messageConverter";
import { PermissionHandler } from "./utils/permissionHandler";
import { Future } from "@/utils/future";
import { hashObject } from "@/utils/deterministicJson";
import { SDKAssistantMessage, SDKMessage, SDKUserMessage } from "./sdk";
import { formatClaudeMessageForInk } from "@/ui/messageFormatterInk";
import { logger } from "@/ui/logger";
import { SDKToLogConverter } from "./utils/sdkToLogConverter";
import { PLAN_FAKE_REJECT } from "./sdk/prompts";
import { claudeProcessModeKey, claudeBatchModeHash, EnhancedMode } from "./loop";
import { OutgoingMessageQueue } from "./utils/OutgoingMessageQueue";
import type { PermissionModeOf, Flavors } from "@berry/protocol/types";
import { RPC_METHODS } from "@berry/protocol/rpcMethods";
import { getClaudeNativeSlashCommand, parseSpecialCommand } from "@/parsers/specialCommands";
import { deriveSpawnArgs, isSessionMaterialized } from './conversationHistory';
import { ClaudeToolResultImages } from './utils/toolResultImages';
import { ClaudeStreamSnapshotEmitter, isStreamSnapshotMessage } from './utils/streamSnapshots';
import { applySessionTitleFallback, readNativeSessionTitle, stripAttachmentReferences } from './utils/sessionTitleFallback';
import {
    RemoteLauncherBase,
    type RemoteLauncherDisplayContext,
    type RemoteLauncherExitReason
} from "@/modules/common/remote/RemoteLauncherBase";

interface PermissionsField {
    date: number;
    result: 'approved' | 'denied';
    mode?: PermissionModeOf<typeof Flavors.claude>;
    allowedTools?: string[];
}

// If claudeRemote() throws before it ever reaches onReady (spawn failure,
// invalid model/args, auth failure, resume-anchor rejection, ...), the failure
// is almost certainly deterministic: respawning immediately just repeats the
// same failure. MAX_IMMEDIATE_RESPAWN_FAILURES caps consecutive such failures
// before this loop drops the message that keeps triggering them instead of
// respawning forever, and getRespawnBackoffMs() paces the retries in between.
// The streak resets whenever an attempt reaches onReady, or once the message
// is dropped, so a later unrelated failure gets its own fresh budget. Only
// the one message is given up on -- the session/process itself is not ended.
const MAX_IMMEDIATE_RESPAWN_FAILURES = 3;

function getRespawnBackoffMs(): number {
    const raw = process.env.CLAUDE_REMOTE_RESPAWN_BACKOFF_MS;
    if (raw === undefined) return 1000;
    const parsed = Number.parseInt(raw, 10);
    if (Number.isNaN(parsed) || parsed < 0) return 1000;
    return parsed;
}

class ClaudeRemoteLauncher extends RemoteLauncherBase {
    private readonly session: Session;
    private abortController: AbortController | null = null;
    private abortFuture: Future<void> | null = null;
    private permissionHandler: PermissionHandler | null = null;
    private handleSessionFound: ((sessionId: string) => void) | null = null;
    /** The running plain turn that can take a steered queue row, if any. */
    // One-shot respawn requested by a history RPC (rewind): abort the current
    // attempt so the main loop relaunches Claude with the fresh flags.
    private restartRequested = false;
    private steerTarget: { target: ClaudeSteerTarget; modeHash: string | null; signal: AbortSignal } | null = null;

    constructor(session: Session) {
        super(process.env.DEBUG ? session.logPath : undefined);
        this.session = session;
    }

    protected async createDisplay(context: RemoteLauncherDisplayContext): Promise<React.ReactElement> {
        const [{ default: React }, { RemoteModeDisplay }] = await Promise.all([
            import('react'), import('@/ui/ink/RemoteModeDisplay')
        ]);
        return React.createElement(RemoteModeDisplay, context);
    }

    private async abort(): Promise<void> {
        // A stop parks the queue; it must not resume it. Without this the
        // loop's next attempt immediately consumes whatever was queued before
        // the stop, auto-sending it into a fresh turn. The queued rows stay
        // invoked_at IS NULL on the hub and surface in the queued bar with
        // the manual send-now (↑) affordance instead — same semantics as the
        // dsh/codex abort paths. Dispatching steer reservations survive the
        // reset so an in-flight steer resolves as indeterminate through its
        // normal path instead of leaving a ghost 'dispatching' row on the hub
        // (mirrors codexRemoteLauncher's abort reset).
        this.session.queue.reset({ preserveDispatchingReservations: true })
        if (this.abortController && !this.abortController.signal.aborted) {
            this.abortController.abort();
        }
        await this.abortFuture?.promise;
    }

    // Waits for `ms`, but resolves early if `signal` aborts -- mirrors
    // cursorLegacyRemoteLauncher.transientBackoff (single completion path so
    // the abort listener is always removed, whether the timer or the abort
    // wins) so a user-initiated switch/exit during the respawn backoff isn't
    // stuck waiting out the full delay.
    private async respawnBackoff(ms: number, signal: AbortSignal): Promise<void> {
        if (ms <= 0 || signal.aborted) return;
        await new Promise<void>((resolve) => {
            let timer: ReturnType<typeof setTimeout> | null = null;
            const finish = () => {
                if (timer !== null) {
                    clearTimeout(timer);
                    timer = null;
                }
                signal.removeEventListener('abort', finish);
                resolve();
            };
            timer = setTimeout(finish, ms);
            signal.addEventListener('abort', finish, { once: true });
        });
    }

    private async handleAbortRequest(): Promise<void> {
        logger.debug('[remote]: doAbort');
        await this.abort();
    }

    private async handleSwitchRequest(): Promise<void> {
        logger.debug('[remote]: doSwitch');
        await this.requestExit('switch', async () => {
            await this.abort();
        });
    }

    private async handleExitFromUi(): Promise<void> {
        logger.debug('[remote]: Exiting client via Ctrl-C');
        await this.requestExit('exit', async () => {
            await this.abort();
        });
    }

    private async handleSwitchFromUi(): Promise<void> {
        logger.debug('[remote]: Switching to local mode via double space');
        await this.handleSwitchRequest();
    }

    /**
     * Abort the current SDK attempt (without an exit reason) so the main loop
     * respawns Claude with fresh one-shot args. Used by history RPCs that need
     * a process restart to apply --resume-session-at.
     */
    public async requestRestart(): Promise<void> {
        logger.debug('[remote]: doRestart');
        this.restartRequested = true;
        await this.abort();
    }

    public async launch(): Promise<RemoteLauncherExitReason> {
        return this.start({
            onExit: () => this.handleExitFromUi(),
            onSwitchToLocal: () => this.handleSwitchFromUi()
        });
    }

    protected async runMainLoop(): Promise<void> {
        logger.debug('[claudeRemoteLauncher] Starting remote launcher');
        logger.debug(`[claudeRemoteLauncher] TTY available: ${this.hasTTY}`);

        const session = this.session;
        const messageBuffer = this.messageBuffer;

        session.requestRemoteRestart = () => this.requestRestart();

        this.setupAbortHandlers(session.client.rpcHandlerManager, {
            onAbort: () => this.handleAbortRequest(),
            onSwitch: () => this.handleSwitchRequest()
        });

        const permissionHandler = new PermissionHandler(session);
        this.permissionHandler = permissionHandler;

        const toolResultImages = new ClaudeToolResultImages();
        const streamSnapshots = new ClaudeStreamSnapshotEmitter((snapshot) => {
            messageQueue.enqueue(snapshot);
        });
        const messageQueue = new OutgoingMessageQueue((logMessage) => {
            if (isStreamSnapshotMessage(logMessage)) {
                // Live snapshots ride the agent (DSH) message path, not the
                // Claude transcript path.
                session.client.sendAgentMessage(logMessage);
            } else {
                toolResultImages.send(session.client, logMessage);
            }
        });

        permissionHandler.setOnPermissionRequest((toolCallId: string) => {
            messageQueue.releaseToolCall(toolCallId);
        });

        const recordHistoryPoint = (localId: string | undefined, nativePromptUuid: string) => {
            if (!localId || !nativePromptUuid) return;
            session.client.updateMetadata((metadata) => ({
                ...metadata,
                conversationHistoryPoints: {
                    ...metadata?.conversationHistoryPoints,
                    [localId]: true
                },
                conversationHistoryEntryIds: {
                    ...metadata?.conversationHistoryEntryIds,
                    [localId]: nativePromptUuid
                }
            }));
            session.onNativeInputSubmitted?.(nativePromptUuid);
        };

        // Per-message steer from the waiting queue (web "Steer" button), the
        // same as Ctrl+X Ctrl+S in the Claude TUI: the row is written to the
        // running process and Claude folds it in at its next tool boundary.
        session.client.rpcHandlerManager.registerHandler(
            RPC_METHODS.SteerQueuedMessage,
            async (payload: unknown) => {
                const localId = typeof (payload as { localId?: unknown } | null)?.localId === 'string'
                    ? (payload as { localId: string }).localId
                    : '';
                if (!localId) {
                    return { steered: false, error: 'Missing localId' };
                }
                const active = this.steerTarget;
                if (!active || active.signal.aborted) {
                    return { steered: false, error: 'No active steerable turn' };
                }
                const taken = session.queue.takeByLocalId(localId);
                if (!taken) {
                    return { steered: false, error: 'Message not in queue' };
                }
                if (taken.item.isolate || parseSpecialCommand(taken.item.message).type !== null) {
                    session.queue.restoreReservation(taken);
                    return { steered: false, error: 'Control commands cannot be steered' };
                }
                if (taken.item.modeHash !== active.modeHash) {
                    session.queue.restoreReservation(taken);
                    return { steered: false, error: 'Queued message mode differs from the active turn' };
                }
                if (!session.queue.beginReservationDispatch(taken)) {
                    return { steered: false, error: 'Steer cancelled' };
                }
                const dispatch = await session.client.requestSteerDeliveryState([localId], 'dispatching');
                if (dispatch !== 'confirmed') {
                    // `unknown` is "the hub never answered", which is not a fact about its row: nothing was steered, and
                    // the row — wherever the hub keeps it — is not something this process keeps as "outcome unknown".
                    // Marking it that way made every later replay of it a duplicate to refuse (2026-12-22).
                    if (dispatch === 'unknown') {
                        void session.client.restoreSteerDelivery([localId]);
                        session.queue.restoreReservation(taken);
                        return { steered: false, error: 'Hub unreachable; the message stays queued' };
                    }
                    session.queue.markReservationIndeterminate(taken);
                    session.client.emitSteerIndeterminate([localId]);
                    return { steered: false, error: 'Steer state is indeterminate' };
                }
                const restoreQueuedReservation = async (): Promise<boolean> => {
                    if (!taken.originIndeterminate) {
                        const restored = await session.client.restoreSteerDelivery([localId]);
                        // `unknown` is left owed to the hub and said again when it answers; only its own `denied` is a
                        // refusal to record.
                        if (restored === 'denied') {
                            session.queue.markReservationIndeterminate(taken);
                            session.client.emitSteerIndeterminate([localId]);
                            return false;
                        }
                    }
                    if (taken.state !== 'dispatching' || !session.queue.restoreReservation(taken)) {
                        session.client.emitSteerIndeterminate([localId]);
                        return false;
                    }
                    return true;
                };
                if (taken.state !== 'dispatching') {
                    session.client.emitSteerIndeterminate([localId]);
                    return { steered: false, error: 'Steer cancelled' };
                }
                if (this.steerTarget !== active || active.signal.aborted) {
                    await restoreQueuedReservation();
                    return { steered: false, error: 'Active turn changed' };
                }

                const deliveredText = session.expandSkillReference(taken.item.message);
                session.client.notePendingHubPromptEcho(deliveredText, [localId]);
                // Written down before the fact (`DispatchJournal`), under the id the message is sent with: Claude Code
                // files it in its own record under that id. A record that cannot be made leaves nothing false behind
                // (ApiSessionClient.notePromptWritten), and the steer is not started: it stays queued.
                const inputUuid = randomUUID();
                if (!session.client.notePromptWritten([localId], deliveredText, inputUuid)) {
                    session.client.discardPendingHubPromptEcho(localId);
                    await restoreQueuedReservation();
                    return { steered: false, error: 'The message could not be written down before sending (is the disk full or read-only?); it stays queued' };
                }
                const delivery = active.target.steer(deliveredText, inputUuid);
                if (!delivery) {
                    session.client.discardPendingHubPromptEcho(localId);
                    await restoreQueuedReservation();
                    return { steered: false, error: 'Active turn changed' };
                }
                permissionHandler.denyPendingForSteer();
                void delivery.delivered.then(async (delivered) => {
                    if (delivered) {
                        // Agent output preceding the pickup is already in the
                        // outgoing queue; send it first so the steered row is
                        // stamped after it, not above it.
                        await messageQueue.flush();
                        session.queue.commitReservation(taken);
                        messageBuffer.addMessage(taken.item.message, 'user');
                        // Steered messages become real native user turns only
                        // once Claude echoes pickup; publish history locators
                        // and run rewind branch proof then.
                        recordHistoryPoint(localId, delivery.uuid);
                        session.client.emitMessagesConsumed([localId], { steered: true });
                        return;
                    }
                    session.client.discardPendingHubPromptEcho(localId);
                    if (active.signal.aborted) {
                        // Abort killed the process with the row unacknowledged:
                        // hold it for explicit Retry/Cancel instead of replaying
                        // it into a turn the user just stopped.
                        if (session.queue.markReservationIndeterminate(taken)) {
                            session.client.emitSteerIndeterminate([localId]);
                        }
                        return;
                    }
                    // Claude exited before it ever picked the row up, so it was
                    // never part of the conversation: queue it again.
                    await restoreQueuedReservation();
                }).catch((error) => {
                    logger.debug('[remote]: steered message settlement failed', error);
                });
                return { steered: true };
            }
        );

        const sdkToLogConverter = new SDKToLogConverter({
            sessionId: session.sessionId || 'unknown',
            cwd: session.path,
            version: process.env.npm_package_version,
            selectedModel: session.getModel()
        }, permissionHandler.getResponses());

        const handleSessionFound = (sessionId: string) => {
            sdkToLogConverter.updateSessionId(sessionId);
        };
        this.handleSessionFound = handleSessionFound;
        session.addSessionFoundCallback(handleSessionFound);

        let planModeToolCalls = new Set<string>();
        let ongoingToolCalls = new Map<string, { parentToolCallId: string | null }>();

        function onMessage(message: SDKMessage) {
            if (message.type === 'stream_event') {
                // Partial-message deltas never reach the transcript mirror;
                // the emitter folds them into throttled live snapshots.
                streamSnapshots.handleStreamEvent(message);
                return;
            }
            if (message.type === 'result') {
                // End of turn: close any still-open stream with a terminal
                // snapshot so an aborted/errored turn leaves no live bubble.
                streamSnapshots.finalizeOpenStreams();
            }
            formatClaudeMessageForInk(message, messageBuffer);
            permissionHandler.onMessage(message);

            if (message.type === 'assistant') {
                let umessage = message as SDKAssistantMessage;
                if (umessage.message.content && Array.isArray(umessage.message.content)) {
                    for (let c of umessage.message.content) {
                        if (c.type === 'tool_use' && (c.name === 'exit_plan_mode' || c.name === 'ExitPlanMode')) {
                            logger.debug('[remote]: detected plan mode tool call ' + c.id!);
                            planModeToolCalls.add(c.id! as string);
                        }
                    }
                }
            }

            if (message.type === 'assistant') {
                let umessage = message as SDKAssistantMessage;
                if (umessage.message.content && Array.isArray(umessage.message.content)) {
                    for (let c of umessage.message.content) {
                        if (c.type === 'tool_use') {
                            logger.debug('[remote]: detected tool use ' + c.id! + ' parent: ' + umessage.parent_tool_use_id);
                            ongoingToolCalls.set(c.id!, { parentToolCallId: umessage.parent_tool_use_id ?? null });
                        }
                    }
                }
            }
            if (message.type === 'user') {
                let umessage = message as SDKUserMessage;
                if (umessage.message.content && Array.isArray(umessage.message.content)) {
                    for (let c of umessage.message.content) {
                        if (c.type === 'tool_result' && c.tool_use_id) {
                            ongoingToolCalls.delete(c.tool_use_id);
                            messageQueue.releaseToolCall(c.tool_use_id);
                        }
                    }
                }
            }

            let msg = message;

            if (message.type === 'assistant' && !message.parent_tool_use_id) {
                // Stamp the stream ids of this message's live snapshots so the
                // settled line supersedes them (hub sweep + web in-place swap).
                const markers = streamSnapshots.takeSettledMarkers(message as SDKAssistantMessage);
                if (markers) {
                    msg = { ...(msg as SDKAssistantMessage), berry_stream_markers: markers };
                }
            }

            if (message.type === 'user') {
                let umessage = message as SDKUserMessage;
                if (umessage.message.content && Array.isArray(umessage.message.content)) {
                    msg = {
                        ...umessage,
                        message: {
                            ...umessage.message,
                            content: umessage.message.content.map((c) => {
                                if (c.type === 'tool_result' && c.tool_use_id && planModeToolCalls.has(c.tool_use_id!)) {
                                    if (c.content === PLAN_FAKE_REJECT) {
                                        logger.debug('[remote]: hack plan mode exit');
                                        logger.debugLargeJson('[remote]: hack plan mode exit', c);
                                        return {
                                            ...c,
                                            is_error: false,
                                            content: 'Plan approved',
                                            mode: c.mode
                                        };
                                    } else {
                                        return c;
                                    }
                                }
                                return c;
                            })
                        }
                    };
                }
            }

            const logMessage = sdkToLogConverter.convert(msg);
            if (logMessage) {
                if (logMessage.type === 'user' && logMessage.message?.content) {
                    const content = Array.isArray(logMessage.message.content)
                        ? logMessage.message.content
                        : [];

                    for (let i = 0; i < content.length; i++) {
                        const c = content[i];
                        if (c.type === 'tool_result' && c.tool_use_id) {
                            const responses = permissionHandler.getResponses();
                            const response = responses.get(c.tool_use_id);

                            if (response) {
                                const permissions: PermissionsField = {
                                    date: response.receivedAt || Date.now(),
                                    result: response.approved ? 'approved' : 'denied'
                                };

                                if (response.mode) {
                                    permissions.mode = response.mode;
                                }

                                if (response.allowTools && response.allowTools.length > 0) {
                                    permissions.allowedTools = response.allowTools;
                                }

                                content[i] = {
                                    ...c,
                                    permissions
                                };
                            }
                        }
                    }
                }

                if (logMessage.type === 'assistant' && message.type === 'assistant') {
                    const assistantMsg = message as SDKAssistantMessage;
                    const toolCallIds: string[] = [];

                    if (assistantMsg.message.content && Array.isArray(assistantMsg.message.content)) {
                        for (const block of assistantMsg.message.content) {
                            if (block.type === 'tool_use' && block.id) {
                                toolCallIds.push(block.id);
                            }
                        }
                    }

                    if (toolCallIds.length > 0) {
                        const isSidechain = assistantMsg.parent_tool_use_id !== undefined;

                        if (!isSidechain) {
                            messageQueue.enqueue(logMessage, {
                                delay: 250,
                                toolCallIds
                            });
                            return;
                        }
                    }
                }

                messageQueue.enqueue(logMessage);
            }

            if (message.type === 'assistant') {
                let umessage = message as SDKAssistantMessage;
                if (umessage.message.content && Array.isArray(umessage.message.content)) {
                    for (let c of umessage.message.content) {
                        if (c.type === 'tool_use' && c.name === 'Task' && c.input && typeof (c.input as any).prompt === 'string') {
                            const logMessage2 = sdkToLogConverter.convertSidechainUserMessage(c.id!, (c.input as any).prompt);
                            if (logMessage2) {
                                messageQueue.enqueue(logMessage2);
                            }
                        }
                    }
                }
            }
        }

        try {
            let pending: {
                message: string;
                mode: EnhancedMode;
                isolate: boolean;
                hash: string;
                items: Array<{ message: string; localId?: string }>;
            } | null = null as {
                message: string;
                mode: EnhancedMode;
                isolate: boolean;
                hash: string;
                items: Array<{ message: string; localId?: string }>;
            } | null;

            // The full mode of the last batch actually handed to the SDK in any
            // attempt (fresh delivery or parked-batch replay). A resume-at
            // respawn is promptless, so claudeRemote's first-mode overwrite
            // never runs and bootstrapMode is the entire launch configuration;
            // the process-affecting fields have no session getter, so they are
            // re-supplied from here.
            let lastDeliveredMode: EnhancedMode | null = null;

            let previousSessionId: string | null = null;
            let immediateFailureCount = 0;
            while (!this.exitReason) {
                logger.debug('[remote]: launch');
                messageBuffer.addMessage('═'.repeat(40), 'status');

                const isNewSession = session.sessionId !== previousSessionId;
                if (isNewSession) {
                    messageBuffer.addMessage('Starting new Claude session...', 'status');
                    permissionHandler.reset();
                    sdkToLogConverter.resetParentChain();
                    logger.debug(`[remote]: New session detected (previous: ${previousSessionId}, current: ${session.sessionId})`);
                } else {
                    messageBuffer.addMessage('Continuing Claude session...', 'status');
                    logger.debug(`[remote]: Continuing existing session: ${session.sessionId}`);
                }

                previousSessionId = session.sessionId;
                // A restart flag only concerns the attempt that was aborted; the
                // fresh attempt must classify its own aborts normally.
                this.restartRequested = false;
                const controller = new AbortController();
                this.abortController = controller;
                this.abortFuture = new Future<void>();
                let modeHash: string | null = null;
                let mode: EnhancedMode | null = null;
                let applyEffort: ((effort: string | null) => Promise<boolean>) | null = null;
                // True once onReady() has fired at least once during this
                // attempt. Used to distinguish an immediate/deterministic
                // failure (never reached ready) from a failure after real
                // progress was made, for the respawn-storm guard below.
                let reachedReadyThisAttempt = false;
                // True once nextMessage() has actually handed a message to the
                // SDK during this attempt (as opposed to parking it into
                // `pending` and returning null). Some commands complete and
                // return successfully without ever calling onReady -- e.g.
                // claudeRemote.ts's /clear handling calls onSessionReset() and
                // returns directly -- so onReady alone cannot tell "a real
                // message was processed" apart from "nothing was delivered
                // this attempt" (e.g. the livelock-prone park-then-return-null
                // case). See the success-path reset below.
                let deliveredMessageThisAttempt = false;
                // Tracks the most recent message batch handed to the SDK via
                // nextMessage() that has not yet been confirmed complete by a
                // following onReady(). If claudeRemote() throws while a
                // message is in flight, it is dequeued (see
                // MessageQueue2.collectBatch) but not yet acknowledged -- the
                // batch is taken with waitForDeferredBatch(), and only the
                // agent's own receipt for it acknowledges it (onInputAccepted;
                // see acceptInFlight). The catch block below restores an
                // unacknowledged one with queue.unshiftBatch() (per original
                // item, preserving each item's localId) so it is neither run
                // twice nor silently dropped.
                //
                // Until 2026-12-24 the batch was acknowledged at dequeue. A process that died between that and the
                // agent taking the prompt left the hub a row it had already written down as run: "the message was sent
                // and nothing happened", with nothing anywhere to say otherwise.
                type InFlightMessage = {
                    items: Array<{ message: string; localId?: string }>;
                    mode: EnhancedMode;
                    isolate: boolean;
                    deliveredText: string;
                    /** The agent's receipt for it has been heard, and the hub told. */
                    accepted: boolean;
                };
                // The `as InFlightMessage | null` (rather than plain `= null`)
                // is required, not decorative: the only assignments of a
                // non-null value happen inside the nextMessage()/onReady()
                // closures below, which TS's control-flow narrowing does not
                // see from this function body. Without the cast, TS narrows
                // this declaration to the `null` literal type, and the
                // `if (inFlightMessage)` checks further down then fail
                // typecheck with "Property 'isolate' does not exist on type
                // 'never'" (verified against `bun run typecheck`).
                let inFlightMessage: InFlightMessage | null = null as InFlightMessage | null;
                /** Tell the hub the agent took the batch in flight — once: the receipt is a fact, not a count. */
                const acceptInFlight = () => {
                    if (!inFlightMessage || inFlightMessage.accepted) return;
                    inFlightMessage.accepted = true;
                    session.queue.commitBatch(inFlightMessage);
                };
                const restoreInFlightMessage = () => {
                    // Taken by the agent, or handled by the run: nothing to restore.
                    if (!inFlightMessage || inFlightMessage.accepted) return;
                    session.queue.unshiftBatch(inFlightMessage);
                    inFlightMessage = null;
                };
                /**
                 * Written down the moment before a batch goes to the agent (`DispatchJournal.written`), so that a
                 * process that starts after a crash can ask the agent's own transcript whether it took the prompt.
                 *
                 * The record is named by the id the batch is sent under: Claude Code keeps that id as the `uuid` of the
                 * entry it writes for the prompt — a plain prompt and a slash command alike, the latter being logged as
                 * the XML it is expanded into and not as the text sent, in a layout that differs between versions.
                 *
                 * Not written down: a command this launcher follows by its outcome rather than by the agent's
                 * (`/compact`, `/clear`, `/plan`), and any slash command for a process that may run Claude's own
                 * commands itself. Either is left as "received, not sent" and sent again after a crash, as it always was.
                 *
                 * Returns the id to send the batch under.
                 */
                const notePromptWritten = (batch: InFlightMessage): string => {
                    const localIds = batch.items.flatMap((item) => item.localId ? [item.localId] : []);
                    const inputUuid = randomUUID();
                    if (localIds.length === 0) return inputUuid;
                    const nativeCommand = getClaudeNativeSlashCommand(batch.deliveredText);
                    if (parseSpecialCommand(batch.deliveredText).type !== null) return inputUuid;
                    if (nativeCommand !== undefined && !spawnArgs?.includes('--disable-slash-commands')) return inputUuid;
                    // The turn is under way: it goes out whether or not the record could be made, and one that could
                    // not leaves nothing false behind (ApiSessionClient.notePromptWritten).
                    session.client.notePromptWritten(localIds, batch.deliveredText, inputUuid);
                    return inputUuid;
                };
                // A resume-at respawn (rewind restart or crash re-arm) starts
                // query() before any prompt exists, so the first-mode
                // overwrite inside claudeRemote() never runs and bootstrapMode
                // is the entire launch configuration. Seed it with the mode of
                // the batch the respawn will deliver: a parked batch first,
                // else the queue head (mode fields like customSystemPrompt AND
                // the RPC-tracked permissionMode/model/effort ride the
                // message, and the live getters may have changed since the
                // batch was queued). With an empty queue the getters own the
                // tracked fields on top of the last delivered mode's
                // process-affecting ones, so a rewind or crash cannot strip
                // the launch configuration.
                // Spawn-time boundary derivation (deriveSpawnArgs): the
                // durable rewind intent plus a fresh transcript evaluation
                // decide the boundary; a fork-at-message request's boundary
                // applies only while the child is unbuilt. session.claudeArgs
                // is only read, never mutated for the boundary.
                const { args: spawnArgs, boundary: spawnBoundary } = deriveSpawnArgs({
                    claudeArgs: session.claudeArgs,
                    sessionId: session.sessionId,
                    intent: session.client.getMetadata()?.claudeRewind,
                    workingDirectory: session.path,
                    startupBoundary: session.startupResumeSessionAt
                });
                const resumeAtArmed = spawnBoundary != null;
                const resumeAtBootstrapMode: EnhancedMode | null = !resumeAtArmed ? null
                    : pending?.mode
                        ?? session.queue.peekNextBatchMode()?.mode
                        ?? {
                            ...(lastDeliveredMode ?? {}),
                            permissionMode: session.getPermissionMode() ?? 'default',
                            model: session.getModel() ?? undefined,
                            effort: session.getEffort() ?? undefined,
                        };
                if (resumeAtBootstrapMode) {
                    // The spawned process runs this configuration from its
                    // first prompt, so the first arriving batch must be gated
                    // against it exactly like later batches. Without the seed,
                    // modeHash stays null until the first delivery and a
                    // config-changed batch arriving on an empty-queue respawn
                    // is handed straight into the stale-config process.
                    modeHash = claudeBatchModeHash(resumeAtBootstrapMode);
                    mode = resumeAtBootstrapMode;
                }
                const resetSession = () => {
                    logger.debug('[remote]: Session reset');
                    session.clearSessionId();
                    permissionHandler.reset();
                    sdkToLogConverter.resetParentChain();
                    session.consumeOneTimeFlags();
                    session.onConversationReset?.();
                };
                let clearHookSessionId: string | undefined;
                let awaitingLateClearHook = false;
                session.handleRemoteClearHook = (sessionId) => {
                    const clearInFlight = inFlightMessage && getClaudeNativeSlashCommand(inFlightMessage.deliveredText) === 'clear';
                    if (!clearInFlight && !awaitingLateClearHook) return false;
                    if (sessionId !== session.sessionId) {
                        resetSession();
                        session.onSessionFound(sessionId);
                        clearHookSessionId = sessionId;
                        awaitingLateClearHook = false;
                        // The command did what it was sent for: as good as taken.
                        acceptInFlight();
                        inFlightMessage = null;
                    }
                    return true;
                };
                try {
                    await claudeRemote({
                        sessionId: session.sessionId,
                        path: session.path,
                        claudeArgs: spawnArgs,
                        allowedTools: session.allowedTools ?? [],
                        mcpServers: session.mcpServers,
                        hookSettingsPath: session.hookSettingsPath,
                        canCallTool: permissionHandler.handleToolCall,
                        setPermissionModeListener: session.setPermissionModeListener,
                        setEffortApplier: (applier) => {
                            applyEffort = applier;
                        },
                        onPermissionModeRejected: (mode, reason) => {
                            session.setPermissionMode(mode);
                            session.pushKeepAlive();
                            session.client.sendSessionEvent({ type: 'permission-mode-changed', mode });
                            session.client.sendSessionEvent({ type: 'message', message: reason });
                        },
                        bootstrapMode: resumeAtBootstrapMode ?? {
                            permissionMode: session.getPermissionMode() ?? 'default',
                            model: session.getModel() ?? undefined,
                            effort: session.getEffort() ?? undefined,
                        },
                        isAborted: (toolCallId: string) => {
                            return permissionHandler.isAborted(toolCallId);
                        },
                        onInputSubmitted: (nativePromptUuid: string) => {
                            // The submitted batch becomes one native user entry;
                            // the hub transcript's first localId maps to it, so
                            // fork-at-message and rewind can resolve boundaries
                            // and the web can show the per-message affordances.
                            const localId = inFlightMessage?.items.find((item) => item.localId)?.localId;
                            recordHistoryPoint(localId, nativePromptUuid);
                        },
                        onInputAccepted: () => acceptInFlight(),
                        onInputUndelivered: restoreInFlightMessage,
                        nextMessage: async (correlatesResults, streamSignal) => {
                            // Flush any pending outgoing messages before consuming the next user
                            // turn. Without this, scheduleProcessing()'s setTimeout(fn,0) fires
                            // after the microtask that sends messages-consumed, causing the hub
                            // to stamp invokedAt on the next user message before it stores the
                            // current turn's queued agent messages — making them sort permanently
                            // below the next user message.
                            // The result summary is enqueued by onMessage immediately before onReady.
                            // Drain it before ready so live clients receive the round metadata before
                            // they close out the running turn.
                            await messageQueue.flush();
                            const dequeueSignal = streamSignal
                                ? AbortSignal.any([controller.signal, streamSignal])
                                : controller.signal;
                            if (dequeueSignal.aborted) return null;

                            if (pending) {
                                let p = pending;
                                pending = null;
                                // Seed the mode gate from the parked batch. Without this,
                                // an attempt that starts from `pending` keeps modeHash=null,
                                // so the next mode switch fails the hash check and its
                                // messages are fed into a process spawned with the old
                                // --permission-mode (e.g. auto silently running as default).
                                modeHash = p.hash;
                                mode = p.mode;
                                lastDeliveredMode = p.mode;
                                permissionHandler.handleModeChange(p.mode.permissionMode);
                                // Re-resolve the selected-model seed hint for every turn, not
                                // just the first: a single claudeRemote() call keeps accepting
                                // new turns (potentially with a different model, e.g. after a
                                // mid-session model switch), so a construction-time snapshot
                                // would go stale. See SDKToLogConverter.updateSelectedModel.
                                sdkToLogConverter.updateSelectedModel(p.mode.model ?? null);
                                deliveredMessageThisAttempt = true;
                                const deliveredText = session.expandSkillReference(p.message)
                                inFlightMessage = { items: p.items, mode: p.mode, isolate: p.isolate, deliveredText, accepted: false };
                                session.client.notePendingHubPromptEcho(
                                    deliveredText,
                                    p.items.flatMap((item) => item.localId ? [item.localId] : [])
                                )
                                return { ...p, message: deliveredText, inputUuid: notePromptWritten(inFlightMessage) };
                            }

                            // Deferred: the batch is not acknowledged until the agent's receipt for it is heard.
                            const msg = await session.queue.waitForDeferredBatch(dequeueSignal);

                            if (msg) {
                                if (dequeueSignal.aborted) {
                                    session.queue.unshiftBatch(msg);
                                    return null;
                                }
                                const command = msg.isolate ? parseSpecialCommand(msg.message).type : null;
                                const canRunIsolatedInProcess = deliveredMessageThisAttempt
                                    && correlatesResults
                                    && !spawnArgs?.includes('--disable-slash-commands')
                                    && (command === 'compact' || command === 'clear');
                                const requiresIsolationRestart = msg.isolate && !canRunIsolatedInProcess;
                                // An effort-only change is applied to the running process.
                                // The batch is already dequeued, so park it first: if Claude
                                // refuses, times out or exits meanwhile, it stays in `pending`
                                // and the next attempt starts with the new effort instead.
                                const effortOnlyChange = Boolean(modeHash && msg.hash !== modeHash && !requiresIsolationRestart && mode
                                    && hashObject(claudeProcessModeKey(msg.mode)) === hashObject(claudeProcessModeKey(mode)));
                                let effortApplied = false;
                                if (effortOnlyChange && applyEffort !== null) {
                                    const parked = msg;
                                    pending = parked;
                                    effortApplied = await applyEffort(parked.mode.effort ?? null) && pending === parked;
                                    if (!effortApplied) {
                                        logger.debug('[remote]: live effort change not applied, pending message');
                                        return null;
                                    }
                                    pending = null;
                                }
                                if (((modeHash && msg.hash !== modeHash) || requiresIsolationRestart) && !effortApplied) {
                                    // Parked into `pending`, not handed to the
                                    // SDK -- deliberately NOT tracked as
                                    // inFlightMessage. `pending` is declared
                                    // outside the while loop and is only ever
                                    // cleared when actually consumed (the
                                    // `if (pending)` branch above), so it
                                    // already survives a throw in this or any
                                    // later attempt without help from the
                                    // restore-on-catch logic below. Tracking
                                    // it here too would restore a second copy
                                    // via queue.unshift() on top of the one
                                    // still safely held in `pending`,
                                    // delivering it twice.
                                    logger.debug('[remote]: mode has changed, pending message');
                                    pending = msg;
                                    return null;
                                }
                                modeHash = msg.hash;
                                mode = msg.mode;
                                lastDeliveredMode = msg.mode;
                                permissionHandler.handleModeChange(mode.permissionMode);
                                sdkToLogConverter.updateSelectedModel(mode.model ?? null);
                                deliveredMessageThisAttempt = true;
                                const deliveredText = session.expandSkillReference(msg.message)
                                inFlightMessage = { items: msg.items, mode: msg.mode, isolate: msg.isolate, deliveredText, accepted: false };
                                session.client.notePendingHubPromptEcho(
                                    deliveredText,
                                    msg.items.flatMap((item) => item.localId ? [item.localId] : [])
                                )
                                return {
                                    message: deliveredText,
                                    mode: msg.mode,
                                    inputUuid: notePromptWritten(inFlightMessage)
                                };
                            }

                            return null;
                        },
                        onSessionFound: (sessionId) => {
                            session.onSessionFound(sessionId);
                            // A session the agent created with the batch in flight was not known when that batch was
                            // written down. Name the record by it now, while the agent is only beginning the turn.
                            const sent = inFlightMessage?.items.flatMap((item) => item.localId ? [item.localId] : []) ?? [];
                            if (sent.length > 0) session.client.notePromptSession(sent);
                            // The one-time --resume/--fork-session flags must only
                            // be dropped once the launched session materialized on
                            // disk. If claudeRemote() exits before the transcript
                            // exists, the flags stay in session.claudeArgs so the
                            // next attempt can still resume or fork the source.
                            if (isSessionMaterialized(sessionId, session.path)) {
                                session.consumeOneTimeFlags();
                            }
                        },
                        onThinkingChange: session.onThinkingChange,
                        onGoalEvent: (event) => {
                            // Same forwarding path the Codex goal pipeline
                            // rides: the generic agent envelope
                            // (AGENT_MESSAGE_PAYLOAD_TYPE inside
                            // sendAgentMessage) with a fresh id for dedup.
                            // thread_id is null only when no Claude session id
                            // was known at frame time — fall back to the berry-bot
                            // session id so the event stays attributable.
                            const threadId = event.thread_id ?? session.sessionId ?? session.client.sessionId;
                            const scoped = event.type === 'thread_goal_updated'
                                ? { ...event, thread_id: threadId, goal: { ...event.goal, threadId } }
                                : { ...event, thread_id: threadId };
                            session.client.sendAgentMessage({ ...scoped, id: randomUUID() });
                        },
                        peerToolsDisabled: session.peerToolsDisabled,
                        onMessage,
                        onDroppedResult: (message) => sdkToLogConverter.consumeResultForAccounting(message),
                        onSpawn: (fresh) => {
                            if (fresh) sdkToLogConverter.startFreshProcessBaseline();
                        },
                        onContextUsage: (usage) => sdkToLogConverter.applyContextUsage(usage.model, usage.maxTokens),
                        onAccountIdentity: (identity) => sdkToLogConverter.updateAccountIdentity?.(identity),
                        onFirstResult: (initialMessage) => {
                            // SDK streams omit Claude Code's native ai-title; it is only in the transcript.
                            const sessionId = session.sessionId;
                            void (sessionId ? readNativeSessionTitle(session.path, sessionId) : Promise.resolve(null))
                                .then((nativeTitle) => applySessionTitleFallback(
                                    session.client,
                                    nativeTitle ?? stripAttachmentReferences(initialMessage)
                                ));
                        },
                        onResultAccepted: (keepClearHookPending = false) => {
                            // The input has completed at the SDK boundary even
                            // if ready is deferred (compact summary lookup, or
                            // a steer follow-up turn). A later stream failure
                            // must not replay it.
                            reachedReadyThisAttempt = true;
                            // A result came of it, so the agent took it — whatever became of the echo that says so.
                            acceptInFlight();
                            inFlightMessage = null;
                            clearHookSessionId = undefined;
                            awaitingLateClearHook = keepClearHookPending;
                        },
                        onCompletionEvent: (message: string) => {
                            logger.debug(`[remote]: Completion event: ${message}`);
                            session.client.sendSessionEvent({ type: 'message', message });
                        },
                        getClearHookSessionId: () => clearHookSessionId,
                        onSessionReset: (sessionId) => {
                            if (sessionId === undefined || sessionId !== session.sessionId) {
                                resetSession();
                            }
                        },
                        onReady: async (completionEvent?: string, compactSummary?: CompactSummaryPayload, compactContextTokens?: number) => {
                            // Reaching ready at all means this attempt is not an
                            // immediate/deterministic failure -- reset the
                            // respawn-storm guard. The turn that led here is no
                            // longer "in flight" either.
                            reachedReadyThisAttempt = true;
                            acceptInFlight();
                            inFlightMessage = null;
                            clearHookSessionId = undefined;
                            session.consumeStartupResumeSessionAt?.();

                            await messageQueue.flush();

                            if (completionEvent) {
                                logger.debug(`[remote]: Completion event: ${completionEvent}`);
                                session.client.sendSessionEvent({ type: 'message', message: completionEvent });
                            }
                            if (compactSummary) {
                                logger.debug(`[remote]: Compact summary promoted (${compactSummary.summary.length} chars)`);
                                session.client.sendSessionEvent({
                                    type: 'compact-summary',
                                    summary: compactSummary.summary,
                                    tokensBefore: compactSummary.tokensBefore,
                                    tokensAfter: compactSummary.tokensAfter
                                });
                            }
                            if (compactContextTokens !== undefined) {
                                // The status bar keeps the last pre-compaction
                                // usage until the next model response; refresh
                                // it with the boundary's post-tokens the same
                                // way the Pi launcher does. Carry the resolved
                                // context window along: the reducer replaces
                                // latestUsage wholesale, so a context-only
                                // sample would otherwise drop a known window
                                // (e.g. 1M) and fall back to the heuristic.
                                const convertedUsage = convertAgentMessage(
                                    {
                                        type: 'usage',
                                        inputTokens: 0,
                                        outputTokens: 0,
                                        contextTokens: compactContextTokens,
                                        contextWindow: sdkToLogConverter.currentContextWindow()
                                    },
                                    session.getModel()
                                );
                                if (convertedUsage) session.client.sendAgentMessage(convertedUsage);
                            }

                            logger.debug(
                                `[claudeRemoteLauncher][async-debug] onReady callback ` +
                                `(hasPending=${Boolean(pending)}, queueSize=${session.queue.size()})`
                            );
                            if (!pending && session.queue.size() === 0) {
                                session.client.sendSessionEvent({ type: 'ready' });
                                logger.debug('[claudeRemoteLauncher][async-debug] ready event sent to hub');
                            } else {
                                logger.debug('[claudeRemoteLauncher][async-debug] ready event suppressed (pending input exists)');
                            }
                        },
                        onSteerTargetChange: (target) => {
                            this.steerTarget = target
                                ? { target, modeHash, signal: controller.signal }
                                : null;
                            session.client.updateAgentState((state) => ({ ...state, steeringActive: target !== null }));
                        },
                        signal: controller.signal,
                    });

                    if (!this.exitReason && controller.signal.aborted) {
                        // The run was stopped with a prompt sent and not yet echoed back. A Stop is a person's word
                        // that this prompt is not to run — it is closed as taken, as it was when the batch was
                        // acknowledged at dequeue — never handed back to be run the moment the person looks away.
                        acceptInFlight();
                        if (this.restartRequested) {
                            this.restartRequested = false;
                        } else {
                            session.client.sendSessionEvent({ type: 'message', message: 'Aborted by user' });
                        }
                    }
                    // The launcher is leaving (a switch, an exit) with a prompt sent and not echoed back: it is put
                    // back, so that the queue hands it to the hub with everything else it holds — a waiting prompt
                    // again, not one left neither run nor acknowledged.
                    if (this.exitReason) restoreInFlightMessage();

                    // A full attempt completed without throwing. Clear the
                    // immediate-failure streak if this attempt either reached
                    // onReady, or actually delivered a message to the SDK
                    // (deliveredMessageThisAttempt) -- some commands complete
                    // successfully without ever calling onReady (e.g.
                    // claudeRemote.ts's /clear handling calls onSessionReset()
                    // and returns directly), and that is still real progress,
                    // not an immediate/deterministic failure. Without the
                    // deliveredMessageThisAttempt half of this condition, a
                    // successful /clear between two unrelated launch failures
                    // would not reset the streak and the cap could fire after
                    // just one more failure instead of a fresh budget of 3.
                    //
                    // Neither flag is set for a trivial no-op completion (e.g.
                    // the initial nextMessage() returning null because the
                    // only queued message was parked into `pending` for a
                    // later attempt, per claudeRemote.ts's "initial
                    // nextMessage returned null; exiting") -- resetting on
                    // that case would clear the streak every other attempt
                    // while the underlying deterministic failure keeps
                    // recurring on alternating attempts, and the cap would
                    // never fire (livelock).
                    if (reachedReadyThisAttempt || deliveredMessageThisAttempt) {
                        immediateFailureCount = 0;
                        session.consumeStartupResumeSessionAt?.();
                    }
                } catch (e) {
                    logger.debug('[remote]: launch error', e);

                    if (!this.exitReason) {
                        const detail = e instanceof Error ? e.message : String(e);

                        if (reachedReadyThisAttempt) {
                            immediateFailureCount = 0;
                        } else {
                            immediateFailureCount += 1;
                        }

                        if (this.restartRequested) {
                            // Intentional restart (history RPC): the aborted
                            // in-flight turn belongs to the pre-rewind history.
                            // Re-delivering it into the respawned process would
                            // diverge native history from the hub transcript.
                            for (const item of inFlightMessage?.items ?? []) {
                                if (item.localId) {
                                    session.client.discardPendingHubPromptEcho(item.localId)
                                }
                            }
                            if (inFlightMessage?.deliveredText) {
                                session.client.discardPendingHubPromptEchoText(inFlightMessage.deliveredText)
                            }
                            // It belongs to the history being rewound: run, as far as the hub is concerned.
                            acceptInFlight();
                            inFlightMessage = null;
                            this.restartRequested = false;
                        } else if (immediateFailureCount >= MAX_IMMEDIATE_RESPAWN_FAILURES) {
                            // Give up on retrying *this message*, not the
                            // whole session. Restoring it here would feed it
                            // straight back into another immediate failure on
                            // the very next attempt (unshift -> re-dequeue ->
                            // re-throw), storming again -- matches
                            // cursorLegacyRemoteLauncher's drop-and-reset
                            // policy on its own consecutive-failure cap.
                            // Reset the streak and keep the loop (and this OS
                            // process) alive so an unrelated later message
                            // gets its own fresh budget.
                            if (inFlightMessage) {
                                for (const item of inFlightMessage.items) {
                                    if (item.localId) {
                                        session.client.discardPendingHubPromptEcho(item.localId);
                                    }
                                }
                                if (inFlightMessage.deliveredText) {
                                    session.client.discardPendingHubPromptEchoText(inFlightMessage.deliveredText);
                                }
                                // Given up on, with the person told: closed as taken, as it was when the batch was
                                // acknowledged at dequeue.
                                acceptInFlight();
                                inFlightMessage = null;
                            } else if (pending) {
                                for (const item of pending.items) {
                                    if (item.localId) {
                                        session.client.discardPendingHubPromptEcho(item.localId);
                                    }
                                }
                                session.queue.commitBatch(pending);
                                pending = null;
                            } else if (session.queue.size() > 0) {
                                const dropped = await session.queue.waitForMessagesAndGetAsString(controller.signal);
                                session.queue.commitBatch(dropped!);
                                for (const item of dropped?.items ?? []) {
                                    if (item.localId) {
                                        session.client.discardPendingHubPromptEcho(item.localId);
                                    }
                                }
                            }
                            session.client.sendSessionEvent({
                                type: 'message',
                                message: `Process exited unexpectedly ${MAX_IMMEDIATE_RESPAWN_FAILURES} times in a row: ${detail}. Dropping the queued message; resolve the issue and resend it.`
                            });
                            immediateFailureCount = 0;
                        } else {
                            restoreInFlightMessage();
                            session.client.sendSessionEvent({ type: 'message', message: `Process exited unexpectedly: ${detail}` });
                            await this.respawnBackoff(getRespawnBackoffMs(), controller.signal);
                            continue;
                        }
                    } else {
                        // exitReason already set by something else (e.g. a
                        // user-initiated switch/exit racing this throw) --
                        // still restore any in-flight message so it isn't
                        // silently dropped by that unrelated shutdown.
                        restoreInFlightMessage();
                    }
                } finally {
                    session.handleRemoteClearHook = null;
                    logger.debug('[remote]: launch finally');

                    for (let [toolCallId, { parentToolCallId }] of ongoingToolCalls) {
                        const converted = sdkToLogConverter.generateInterruptedToolResult(toolCallId, parentToolCallId);
                        if (converted) {
                            logger.debug('[remote]: terminating tool call ' + toolCallId + ' parent: ' + parentToolCallId);
                            session.client.sendClaudeSessionMessage(converted);
                        }
                    }
                    ongoingToolCalls.clear();

                    logger.debug('[remote]: flushing message queue');
                    await messageQueue.flush();
                    messageQueue.destroy();
                    logger.debug('[remote]: message queue flushed');

                    this.abortController = null;
                    this.abortFuture?.resolve(undefined);
                    this.abortFuture = null;
                    logger.debug('[remote]: launch done');
                    permissionHandler.reset();
                    modeHash = null;
                    mode = null;
                }
            }
            if (pending) {
                // Parked, never sent, and now the launcher is leaving: back to the hub as a waiting prompt, not
                // acknowledged and lost — which is what it was when the batch was acknowledged at dequeue.
                session.queue.releaseBatch(pending);
                const { items, mode, isolate } = pending;
                for (const item of [...items].reverse()) {
                    if (isolate) {
                        session.queue.unshiftIsolated(item.message, mode, item.localId);
                    } else {
                        session.queue.unshift(item.message, mode, item.localId);
                    }
                }
                pending = null;
            }
        } finally {
            if (this.permissionHandler) {
                this.permissionHandler.reset();
            }
        }
    }

    protected async cleanup(): Promise<void> {
        this.clearAbortHandlers(this.session.client.rpcHandlerManager);
        this.session.requestRemoteRestart = null;
        this.steerTarget = null;

        if (this.handleSessionFound) {
            this.session.removeSessionFoundCallback(this.handleSessionFound);
            this.handleSessionFound = null;
        }

        if (this.permissionHandler) {
            this.permissionHandler.reset();
        }

        if (this.abortFuture) {
            this.abortFuture.resolve(undefined);
        }
    }
}

export async function claudeRemoteLauncher(session: Session): Promise<'switch' | 'exit'> {
    const launcher = new ClaudeRemoteLauncher(session);
    return launcher.launch();
}
