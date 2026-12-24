import { afterEach, describe, expect, it, vi } from 'vitest';
import { PiConversationHistory } from './conversationHistory';
import { PiRpcResolver } from './loop';
import { PiSession } from './session';
import { PiSteerDispatcher } from './steerDispatcher';
import type { PiPreparedPrompt } from './promptQueue';
import type { PiTransport } from './piTransport';

type Harness = ReturnType<typeof createHarness>;

function createHarness(options: { streaming?: boolean } = {}) {
    const client = {
        keepAlive: vi.fn(),
        emitMessagesConsumed: vi.fn(),
        sendSessionEvent: vi.fn(),
        updateMetadata: vi.fn(),
        emitSessionReady: vi.fn(),
        notePromptWritten: vi.fn(() => true),
        notePromptHeld: vi.fn(),
    };
    const session = new PiSession({
        api: {} as never,
        client: client as never,
        path: '/tmp/project',
        logPath: '/tmp/pi.log',
        startedBy: 'terminal',
        startingMode: 'remote',
    });
    session.markNativeReady();
    session.updateThinkingState(options.streaming ?? true);
    session.rpcResolver = new PiRpcResolver();

    const transport = { send: vi.fn() } as unknown as PiTransport;
    const history = {
        registerUserEntry: vi.fn(),
        rejectPendingEntry: vi.fn(),
    } as unknown as PiConversationHistory;
    const enqueuePrompt = vi.fn();
    const onIndeterminateTimeout = vi.fn();
    const onPendingStateChange = vi.fn();
    const dispatcher = new PiSteerDispatcher({
        session,
        transport,
        conversationHistory: history,
        enqueuePrompt,
        onIndeterminateTimeout,
        onPendingStateChange,
    });
    return { client, dispatcher, enqueuePrompt, history, onIndeterminateTimeout, onPendingStateChange, session, transport };
}

function commandsOf(transport: PiTransport, type: string): Array<{ id: string; type: string; message?: string; images?: unknown[] }> {
    return (transport.send as ReturnType<typeof vi.fn>).mock.calls
        .map(([command]) => command as { id: string; type: string; message?: string; images?: unknown[] })
        .filter((command) => command.type === type);
}

function steerCommands(transport: PiTransport) {
    return commandsOf(transport, 'steer');
}

function resolveSteer(session: PiSession, command: { id: string }, success = true, error?: string, disposition = 'queued'): void {
    session.rpcResolver!.resolveResponse({
        type: 'response',
        id: command.id,
        command: 'steer',
        success,
        ...(error ? { error } : { data: { disposition } }),
    });
}

/** What pi 1.8.0 answers `clear_queue` with (the texts it dropped, by queue), or the error of a Pi that has no such command. */
async function answerClearQueue(
    session: PiSession,
    transport: PiTransport,
    data: { steering: string[]; followUp: string[] } | null,
): Promise<void> {
    await vi.waitFor(() => expect(commandsOf(transport, 'clear_queue')).toHaveLength(1));
    const command = commandsOf(transport, 'clear_queue')[0]!;
    session.rpcResolver!.resolveResponse(
        data
            ? { type: 'response', id: command.id, command: 'clear_queue', success: true, data }
            : { type: 'response', id: command.id, command: 'clear_queue', success: false, error: 'Unknown command: clear_queue' },
    );
}

afterEach(() => vi.useRealTimers());

describe('PiSteerDispatcher', () => {
    it('writes the steer down, sends it, and counts it taken only once Pi has written it into its session', async () => {
        const h = createHarness();
        h.dispatcher.enqueue({
            localId: 'steer-1',
            message: 'change direction',
            images: [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }],
            outboundSequence: 1,
            targetStreamingGeneration: h.session.currentStreamingGeneration,
        });

        await vi.waitFor(() => expect(steerCommands(h.transport)).toHaveLength(1));
        const command = steerCommands(h.transport)[0]!;
        expect(command).toMatchObject({ type: 'steer', message: 'change direction', images: [{ mimeType: 'image/png' }] });
        expect(h.history.registerUserEntry).toHaveBeenCalledBefore(h.transport.send as ReturnType<typeof vi.fn>);
        // Before the fact, as for a prompt: a process that starts after a crash can then ask Pi's own session.
        expect(h.client.notePromptWritten).toHaveBeenCalledWith(['steer-1'], 'change direction');
        expect(h.client.notePromptWritten.mock.invocationCallOrder[0]).toBeLessThan((h.transport.send as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!);

        // Pi's `queued` is memory only (pi 1.8.0): the hub is not told yet.
        resolveSteer(h.session, command);
        await vi.waitFor(() => expect(h.dispatcher.awaiting).toHaveLength(1));
        expect(h.client.emitMessagesConsumed).not.toHaveBeenCalled();
        expect(h.session.piIsStreaming).toBe(true);

        // Pi writes the user message into its session at the next turn boundary.
        expect(h.dispatcher.noteUserMessage('change direction')).toBe('steer-1');
        expect(h.client.emitMessagesConsumed).toHaveBeenCalledTimes(1);
        expect(h.client.emitMessagesConsumed).toHaveBeenCalledWith(['steer-1'], { steered: true });
        expect(h.dispatcher.awaiting).toHaveLength(0);
        // The same message again is nobody's: a second call does not say "taken" twice.
        expect(h.dispatcher.noteUserMessage('change direction')).toBeNull();
        expect(h.client.emitMessagesConsumed).toHaveBeenCalledTimes(1);
    });

    it('counts a steer an extension took itself (`handled`) at once: Pi will not run it', async () => {
        const h = createHarness();
        h.dispatcher.enqueue({ localId: 'swallowed', message: 'SWALLOW ME', images: [], outboundSequence: 1, targetStreamingGeneration: h.session.currentStreamingGeneration });
        await vi.waitFor(() => expect(steerCommands(h.transport)).toHaveLength(1));
        resolveSteer(h.session, steerCommands(h.transport)[0]!, true, undefined, 'handled');
        await vi.waitFor(() => expect(h.client.emitMessagesConsumed).toHaveBeenCalledWith(['swallowed'], undefined));
        expect(h.dispatcher.awaiting).toHaveLength(0);
    });

    it('does not send a steer it could not write down first, and gives it back to the queue', async () => {
        const h = createHarness();
        h.client.notePromptWritten.mockReturnValue(false);
        h.dispatcher.enqueue({ localId: 'unrecorded', message: 'no disk', images: [], outboundSequence: 1, targetStreamingGeneration: h.session.currentStreamingGeneration });

        await vi.waitFor(() => expect(h.enqueuePrompt).toHaveBeenCalledWith({ localId: 'unrecorded', message: 'no disk', images: [], outboundSequence: 1 }));
        expect(steerCommands(h.transport)).toHaveLength(0);
        expect(h.history.rejectPendingEntry).toHaveBeenCalledWith('unrecorded');
        expect(h.client.emitMessagesConsumed).not.toHaveBeenCalled();
    });

    it('sends steers FIFO by matching responses, not by agent settlement or steering mode', async () => {
        const h = createHarness();
        h.session.currentSteeringMode = 'one-at-a-time';
        h.dispatcher.enqueue({ localId: 'steer-a', message: 'a', images: [], outboundSequence: 1, targetStreamingGeneration: h.session.currentStreamingGeneration });
        h.dispatcher.enqueue({ localId: 'steer-b', message: 'b', images: [], outboundSequence: 2, targetStreamingGeneration: h.session.currentStreamingGeneration });

        await vi.waitFor(() => expect(steerCommands(h.transport)).toHaveLength(1));
        expect(steerCommands(h.transport)[0]).toMatchObject({ message: 'a' });
        resolveSteer(h.session, steerCommands(h.transport)[0]!);
        await vi.waitFor(() => expect(steerCommands(h.transport)).toHaveLength(2));
        expect(steerCommands(h.transport)[1]).toMatchObject({ message: 'b' });
        expect(h.history.registerUserEntry).toHaveBeenNthCalledWith(1, 'steer-a');
        expect(h.history.registerUserEntry).toHaveBeenNthCalledWith(2, 'steer-b');
        resolveSteer(h.session, steerCommands(h.transport)[1]!);
        await vi.waitFor(() => expect(h.dispatcher.awaiting).toHaveLength(2));
        // Pi delivers one steer per turn boundary, oldest first (one-at-a-time): each is taken as it is written.
        expect(h.dispatcher.noteUserMessage('a')).toBe('steer-a');
        expect(h.dispatcher.noteUserMessage('b')).toBe('steer-b');
        expect(h.client.emitMessagesConsumed).toHaveBeenNthCalledWith(1, ['steer-a'], { steered: true });
        expect(h.client.emitMessagesConsumed).toHaveBeenNthCalledWith(2, ['steer-b'], { steered: true });
    });

    it('maps native user entries from prompts and steers through one FIFO history registration', async () => {
        const h = createHarness();
        const history = new PiConversationHistory(h.session, vi.fn());
        const dispatcher = new PiSteerDispatcher({
            session: h.session,
            transport: h.transport,
            conversationHistory: history,
            enqueuePrompt: h.enqueuePrompt,
            onIndeterminateTimeout: h.onIndeterminateTimeout,
        });
        dispatcher.enqueue({ localId: 'steer-first', message: 'same text', images: [], outboundSequence: 1, targetStreamingGeneration: h.session.currentStreamingGeneration });
        dispatcher.enqueue({ localId: 'steer-second', message: 'same text', images: [], outboundSequence: 2, targetStreamingGeneration: h.session.currentStreamingGeneration });

        await vi.waitFor(() => expect(steerCommands(h.transport)).toHaveLength(1));
        resolveSteer(h.session, steerCommands(h.transport)[0]!);
        await vi.waitFor(() => expect(steerCommands(h.transport)).toHaveLength(2));
        resolveSteer(h.session, steerCommands(h.transport)[1]!);
        await vi.waitFor(() => expect(dispatcher.awaiting).toHaveLength(2));
        dispatcher.noteUserMessage('same text');
        dispatcher.noteUserMessage('same text');
        expect(h.client.emitMessagesConsumed).toHaveBeenCalledTimes(2);

        history.observeEntry({ id: 'native-first', type: 'message', message: { role: 'user' } });
        history.observeEntry({ id: 'native-second', type: 'message', message: { role: 'user' } });
        expect(history.getEntryIds()).toEqual({
            'steer-first': 'native-first',
            'steer-second': 'native-second',
        });
    });

    it("names what it holds for the hub: local, being sent, and in Pi's memory", async () => {
        const h = createHarness();
        const release = await h.session.acquireRuntimeMutation();
        h.dispatcher.enqueue({ localId: 'local-a', message: 'a', images: [], outboundSequence: 1, targetStreamingGeneration: h.session.currentStreamingGeneration });
        h.dispatcher.enqueue({ localId: 'local-b', message: 'b', images: [], outboundSequence: 2, targetStreamingGeneration: h.session.currentStreamingGeneration });
        await Promise.resolve();
        // `local-a` is being sent (waiting for the lock), `local-b` still local.
        expect([...h.dispatcher.heldLocalIds()].sort()).toEqual(['local-a', 'local-b']);
        release();
        await vi.waitFor(() => expect(steerCommands(h.transport)).toHaveLength(1));
        resolveSteer(h.session, steerCommands(h.transport)[0]!);
        await vi.waitFor(() => expect(steerCommands(h.transport)).toHaveLength(2));
        resolveSteer(h.session, steerCommands(h.transport)[1]!);
        await vi.waitFor(() => expect(h.dispatcher.awaiting).toHaveLength(2));
        expect(h.dispatcher.heldLocalIds()).toEqual(['local-a', 'local-b']);
        h.dispatcher.noteUserMessage('a');
        expect(h.dispatcher.heldLocalIds()).toEqual(['local-b']);
    });

    it('rejects an ABA streaming transition behind the shared runtime lock and falls back', async () => {
        const h = createHarness();
        const releaseConfig = await h.session.acquireRuntimeMutation();
        const capturedGeneration = h.session.currentStreamingGeneration;
        h.dispatcher.enqueue({
            localId: 'locked-steer',
            message: 'wait for config',
            images: [],
            outboundSequence: 1,
            targetStreamingGeneration: capturedGeneration,
        });
        await Promise.resolve();
        expect(steerCommands(h.transport)).toHaveLength(0);

        h.session.updateThinkingState(false);
        h.session.updateThinkingState(true);
        expect(h.session.currentStreamingGeneration).not.toBe(capturedGeneration);
        releaseConfig();
        await vi.waitFor(() => expect(h.enqueuePrompt).toHaveBeenCalledWith({
            localId: 'locked-steer', message: 'wait for config', images: [], outboundSequence: 1,
        }));
        expect(steerCommands(h.transport)).toHaveLength(0);
    });

    it('notifies the prompt pump after pending steer work drains', async () => {
        const h = createHarness({ streaming: false });
        h.dispatcher.enqueue({
            localId: 'idle-steer',
            message: 'ordinary turn now',
            images: [],
            outboundSequence: 1,
            targetStreamingGeneration: null,
        });
        h.onPendingStateChange.mockClear();

        await vi.waitFor(() => expect(h.dispatcher.hasPending).toBe(false));

        expect(h.enqueuePrompt).toHaveBeenCalledTimes(1);
        expect(h.onPendingStateChange).toHaveBeenCalled();
    });

    it('falls back to the normal prompt queue when a steer reaches dispatch after Pi is idle', async () => {
        const h = createHarness({ streaming: false });
        h.dispatcher.enqueue({ localId: 'idle-steer', message: 'ordinary turn now', images: [], outboundSequence: 1, targetStreamingGeneration: h.session.currentStreamingGeneration });

        await vi.waitFor(() => expect(h.enqueuePrompt).toHaveBeenCalledWith({
            localId: 'idle-steer', message: 'ordinary turn now', images: [], outboundSequence: 1,
        }));
        expect(steerCommands(h.transport)).toHaveLength(0);
        expect(h.history.registerUserEntry).not.toHaveBeenCalled();
    });

    it('preserves a deterministically rejected steer by degrading it to the prompt FIFO', async () => {
        const h = createHarness();
        h.dispatcher.enqueue({ localId: 'failed-steer', message: 'will fail', images: [], outboundSequence: 1, targetStreamingGeneration: h.session.currentStreamingGeneration });
        await vi.waitFor(() => expect(steerCommands(h.transport)).toHaveLength(1));

        resolveSteer(h.session, steerCommands(h.transport)[0]!, false, 'steer rejected');
        await vi.waitFor(() => expect(h.history.rejectPendingEntry).toHaveBeenCalledWith('failed-steer'));
        // Pi never accepted the steer: the message must survive by falling back
        // to the ordinary prompt FIFO instead of being consumed (issue #1466).
        expect(h.enqueuePrompt).toHaveBeenCalledWith({
            localId: 'failed-steer', message: 'will fail', images: [], outboundSequence: 1,
        });
        expect(h.client.emitMessagesConsumed).not.toHaveBeenCalled();
        expect(h.client.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message', message: 'Pi steer failed: steer rejected',
        });
        expect(h.session.piIsStreaming).toBe(true);
    });

    it('allows cancellation before native send but not after the steer has reached stdin', async () => {
        const h = createHarness();
        let releaseMutation!: () => void;
        const originalRunMutation = h.session.runRuntimeMutation.bind(h.session);
        const runMutationSpy = vi.spyOn(h.session, 'runRuntimeMutation').mockImplementation(async (operation, options) => {
            await new Promise<void>((resolve) => { releaseMutation = resolve; });
            return await originalRunMutation(operation, options);
        });
        h.dispatcher.enqueue({ localId: 'waiting-steer', message: 'waiting', images: [], outboundSequence: 1, targetStreamingGeneration: h.session.currentStreamingGeneration });
        await vi.waitFor(() => expect(h.session.runRuntimeMutation).toHaveBeenCalled());
        expect(h.dispatcher.cancelByLocalId('waiting-steer')).toBe(true);
        expect(h.dispatcher.hasPending).toBe(false);
        releaseMutation();
        await vi.waitFor(() => expect(h.dispatcher.hasPending).toBe(false));
        expect(steerCommands(h.transport)).toHaveLength(0);

        runMutationSpy.mockRestore();
        h.dispatcher.enqueue({ localId: 'sent-steer', message: 'sent', images: [], outboundSequence: 2, targetStreamingGeneration: h.session.currentStreamingGeneration });
        await vi.waitFor(() => expect(steerCommands(h.transport)).toHaveLength(1));
        expect(h.dispatcher.cancelByLocalId('sent-steer')).toBe(false);
        resolveSteer(h.session, steerCommands(h.transport)[0]!);
        await vi.waitFor(() => expect(h.dispatcher.awaiting).toHaveLength(1));
        // In Pi's memory now: not this process's to cancel any more.
        expect(h.dispatcher.cancelByLocalId('sent-steer')).toBe(false);
    });

    it('poisons the shared runtime mutation lease and fails closed when a native steer times out', async () => {
        vi.useFakeTimers();
        const h = createHarness();
        h.dispatcher.enqueue({ localId: 'timeout-steer', message: 'timeout', images: [], outboundSequence: 1, targetStreamingGeneration: h.session.currentStreamingGeneration });
        await vi.advanceTimersByTimeAsync(0);
        expect(steerCommands(h.transport)).toHaveLength(1);
        h.dispatcher.enqueue({ localId: 'after-timeout', message: 'must remain blocked', images: [], outboundSequence: 2, targetStreamingGeneration: h.session.currentStreamingGeneration });

        await vi.advanceTimersByTimeAsync(10_001);
        await vi.waitFor(() => expect(h.onIndeterminateTimeout).toHaveBeenCalledTimes(1));
        expect(h.client.emitMessagesConsumed).toHaveBeenCalledWith(
            ['timeout-steer'],
            { clearQueuedThinkingGrace: true },
        );
        expect(steerCommands(h.transport)).toHaveLength(1);
    });

    it('stops local steers during transport cleanup without falling back to prompts', async () => {
        const h = createHarness();
        h.session.updateThinkingState(false);
        h.dispatcher.stop();
        expect(h.onPendingStateChange).not.toHaveBeenCalled();
        h.dispatcher.enqueue({ localId: 'shutdown-steer', message: 'must not queue', images: [], outboundSequence: 1, targetStreamingGeneration: h.session.currentStreamingGeneration });
        await Promise.resolve();
        expect(h.enqueuePrompt).not.toHaveBeenCalled();
        expect(h.onPendingStateChange).not.toHaveBeenCalled();
        expect(steerCommands(h.transport)).toHaveLength(0);
    });
});

describe("PiSteerDispatcher.takeBack — the turn stopped while Pi still held steers (an abort, on pi 1.8.0)", () => {
    async function queued(h: Harness, texts: string[]): Promise<void> {
        for (const [index, text] of texts.entries()) {
            h.dispatcher.enqueue({ localId: `steer-${index + 1}`, message: text, images: [], outboundSequence: index, targetStreamingGeneration: h.session.currentStreamingGeneration });
            // One steer is on its way at a time: the next goes out when this one is answered.
            await vi.waitFor(() => expect(steerCommands(h.transport)).toHaveLength(index + 1));
            resolveSteer(h.session, steerCommands(h.transport)[index]!);
        }
        await vi.waitFor(() => expect(h.dispatcher.awaiting).toHaveLength(texts.length));
        // Pi is stopped: nothing runs them, and they are not in its session.
        h.session.updateThinkingState(false);
    }

    it('asks Pi for what it still holds, and each steer goes back to the queue in its place — not run twice, not lost', async () => {
        const h = createHarness();
        await queued(h, ['first', 'second']);

        const taken = h.dispatcher.takeBack();
        await answerClearQueue(h.session, h.transport, { steering: ['first', 'second'], followUp: [] });
        await expect(taken).resolves.toHaveLength(2);

        expect(h.enqueuePrompt).toHaveBeenNthCalledWith(1, { localId: 'steer-1', message: 'first', images: [], outboundSequence: 0 });
        expect(h.enqueuePrompt).toHaveBeenNthCalledWith(2, { localId: 'steer-2', message: 'second', images: [], outboundSequence: 1 });
        expect(h.history.rejectPendingEntry).toHaveBeenCalledWith('steer-1');
        expect(h.history.rejectPendingEntry).toHaveBeenCalledWith('steer-2');
        // What was written down as "about to go out" is this process's own again.
        expect(h.client.notePromptHeld).toHaveBeenCalledWith(['steer-1']);
        expect(h.client.notePromptHeld).toHaveBeenCalledWith(['steer-2']);
        expect(h.client.emitMessagesConsumed).not.toHaveBeenCalled();
        expect(h.dispatcher.awaiting).toHaveLength(0);
        expect(h.onPendingStateChange).toHaveBeenCalled();
    });

    it('counts one Pi wrote under another text as delivered, and sends again one Pi let go of without running', async () => {
        const h = createHarness();
        await queued(h, ['rewritten', 'dropped']);
        // A user message Pi wrote that matched no steer: an extension of the user's rewrote `rewritten` on its way in.
        expect(h.dispatcher.noteUserMessage('REWRITTEN BY AN EXTENSION')).toBeNull();

        const taken = h.dispatcher.takeBack();
        await answerClearQueue(h.session, h.transport, { steering: [], followUp: [] });
        await expect(taken).resolves.toEqual([
            expect.objectContaining({ localId: 'steer-2', message: 'dropped' }),
        ]);
        expect(h.client.emitMessagesConsumed).toHaveBeenCalledTimes(1);
        expect(h.client.emitMessagesConsumed).toHaveBeenCalledWith(['steer-1'], { steered: true });
        expect(h.enqueuePrompt).toHaveBeenCalledTimes(1);
        expect(h.enqueuePrompt).toHaveBeenCalledWith(expect.objectContaining({ localId: 'steer-2', message: 'dropped' }));
    });

    it("returns a prompt Pi had answered `queued` only when Pi hands it back, and leaves it with the caller otherwise", async () => {
        const h = createHarness();
        await queued(h, ['held steer']);
        const sent = { localId: 'prompt-1', message: 'a prompt', images: [], outboundSequence: 0 } as PiPreparedPrompt;

        const taken = h.dispatcher.takeBack([sent]);
        await answerClearQueue(h.session, h.transport, { steering: ['held steer'], followUp: ['a prompt'] });
        await expect(taken).resolves.toEqual([
            expect.objectContaining({ localId: 'prompt-1' }),
            expect.objectContaining({ localId: 'steer-1' }),
        ]);
        expect(h.client.notePromptHeld).toHaveBeenCalledWith(['prompt-1']);

        const other = createHarness();
        await queued(other, ['held steer']);
        const stillThere = { localId: 'prompt-2', message: 'a prompt', images: [], outboundSequence: 0 } as PiPreparedPrompt;
        const none = other.dispatcher.takeBack([stillThere]);
        await answerClearQueue(other.session, other.transport, { steering: ['held steer'], followUp: [] });
        await expect(none).resolves.toEqual([expect.objectContaining({ localId: 'steer-1' })]);
        expect(other.enqueuePrompt).toHaveBeenCalledTimes(1);
    });

    it('asks nothing when it holds nothing', async () => {
        const h = createHarness();
        await expect(h.dispatcher.takeBack()).resolves.toEqual([]);
        expect(commandsOf(h.transport, 'clear_queue')).toHaveLength(0);
    });

    it('leaves the steers with Pi when Pi cannot say what it holds, rather than sending them again on a guess', async () => {
        const h = createHarness();
        await queued(h, ['first']);

        const taken = h.dispatcher.takeBack();
        await answerClearQueue(h.session, h.transport, null);
        await expect(taken).resolves.toEqual([]);
        expect(h.dispatcher.awaiting).toHaveLength(1);
        expect(h.enqueuePrompt).not.toHaveBeenCalled();
        expect(h.client.emitMessagesConsumed).not.toHaveBeenCalled();
        expect(h.client.sendSessionEvent).toHaveBeenCalledWith(expect.objectContaining({
            type: 'message', message: expect.stringContaining('Unknown command: clear_queue'),
        }));
        // A later prompt makes Pi write it: it is accounted for then.
        expect(h.dispatcher.noteUserMessage('first')).toBe('steer-1');
        expect(h.client.emitMessagesConsumed).toHaveBeenCalledWith(['steer-1'], { steered: true });
    });

    it('fails closed when Pi does not answer at all', async () => {
        vi.useFakeTimers();
        const h = createHarness();
        await queued(h, ['first']);

        const taken = h.dispatcher.takeBack();
        await vi.advanceTimersByTimeAsync(10_001);
        await expect(taken).resolves.toEqual([]);
        expect(h.onIndeterminateTimeout).toHaveBeenCalledTimes(1);
        expect(h.enqueuePrompt).not.toHaveBeenCalled();
        expect(h.client.emitMessagesConsumed).not.toHaveBeenCalled();
    });
});
