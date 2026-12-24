import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACP_NOT_DISPATCHED_SYMBOL, markAcpIndeterminate } from '@/agent/backends/acp/AcpStdioTransport';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { PROMPT_NOT_RECORDED_NOTICE, PromptDelivery, PromptSendSettler, guardPromptIds, promptNotSentNotice, promptOutcomeUnknownNotice, promptRetryDelayMs, turnStalledNotice } from './promptDelivery';

type Mode = string;

function notDispatched(message: string): Error {
    return Object.assign(markAcpIndeterminate(new Error(message)), { [ACP_NOT_DISPATCHED_SYMBOL]: true });
}


/** A real queue holding one deferred batch of two prompts, and a client that remembers what it was told. */
async function setup(options: { journalWorks?: boolean } = {}) {
    const queue = new MessageQueue2<Mode>((mode) => mode);
    const consumed: string[][] = [];
    const dropped: string[][] = [];
    queue.onBatchConsumed = (localIds) => consumed.push(localIds);
    queue.onQueueResetWithDropped = (localIds) => dropped.push(localIds);
    queue.push('prompt 1', 'default', 'local-1');
    queue.push('prompt 2', 'default', 'local-2');
    const client = {
        notePromptWritten: vi.fn(() => options.journalWorks !== false),
        notePromptHeld: vi.fn(),
        emitSteerIndeterminate: vi.fn()
    };
    const batch = (await queue.waitForDeferredBatch())!;
    const delivery = new PromptDelivery({ client, queue, batch, record: { text: 'prompt 1\nprompt 2' } });
    return { queue, client, batch, delivery, consumed, dropped };
}

const ids = ['local-1', 'local-2'];

describe('PromptDelivery', () => {
    it('writes the prompt down before it may go out, and marks the batch dispatched from then on', async () => {
        const { client, queue, delivery } = await setup();
        expect(client.notePromptWritten).not.toHaveBeenCalled();

        expect(delivery.shouldSend()).toBe(true);

        expect(client.notePromptWritten).toHaveBeenCalledWith(ids, 'prompt 1\nprompt 2', undefined, undefined, undefined);
        // Between the record and the settling of the send, a cancel or a verification is answered "in flight".
        expect(queue.cancelByLocalId('local-1')).toBe('in-flight');
        expect(queue.verifyLocalId('local-2')).toBe('held');
        expect(queue.heldLocalIds(200)).toEqual(ids);
    });

    it('hands the backend the stall notice it was given, and nothing when it was given none', async () => {
        const onStall = vi.fn();
        const { queue, client, batch } = await setup();
        const withNotice = new PromptDelivery({ client, queue, batch, onStall });
        expect(withNotice.promptOptions.timing.onStall).toBe(onStall);
        const without = new PromptDelivery({ client, queue, batch });
        expect(without.promptOptions.timing.onStall).toBeUndefined();
    });

    it('says no when the record could not be made, and fences nothing', async () => {
        const { delivery, queue, client } = await setup({ journalWorks: false });
        expect(delivery.shouldSend()).toBe(false);
        expect(delivery.recordFailed).toBe(true);
        // Still the launcher's unacknowledged batch: nothing was sent, so nothing is "past a write".
        expect(queue.verifyLocalId('local-1')).toBe('held');
        expect(client.notePromptHeld).not.toHaveBeenCalled();
    });

    it('commits the batch — where the hub is told "consumed" — when the agent takes the prompt, and only then', async () => {
        const { delivery, consumed, queue } = await setup();
        delivery.shouldSend();
        delivery.noteSent();

        // On its way to the agent is not in the agent's hands.
        expect(consumed).toEqual([]);

        expect(delivery.noteTaken()).toBe(true);
        expect(consumed).toEqual([ids]);
        expect(queue.verifyLocalId('local-1')).toBe('invoked');
        expect(queue.cancelByLocalId('local-1')).toBe('consumed');

        // The answer arriving after the first update says nothing new.
        expect(delivery.noteTaken()).toBe(false);
        expect(consumed).toHaveLength(1);
    });

    describe('outcomeOf', () => {
        it('is `taken` once the agent has shown the prompt, however the turn ended', async () => {
            const { delivery } = await setup();
            delivery.shouldSend();
            delivery.noteSent();
            delivery.noteTaken();
            expect(delivery.outcomeOf(markAcpIndeterminate(new Error('transport closed')))).toBe('taken');
            expect(delivery.outcomeOf(notDispatched('closed'))).toBe('taken');
            expect(delivery.outcomeOf(new Error('agent refused'))).toBe('taken');
        });

        it('is `not-sent` when the request never reached a stdin write', async () => {
            const { delivery } = await setup();
            delivery.shouldSend();
            expect(delivery.outcomeOf(notDispatched('ACP transport is closed'))).toBe('not-sent');
        });

        it('is `unknown` when the line failed after a write, before any sign of the prompt', async () => {
            const { delivery } = await setup();
            delivery.shouldSend();
            delivery.noteSent();
            expect(delivery.outcomeOf(markAcpIndeterminate(new Error('stdin write failed')))).toBe('unknown');
        });

        it('is `failed` when the agent answered the request with an error and showed no sign of the prompt', async () => {
            const { delivery } = await setup();
            delivery.shouldSend();
            delivery.noteSent();
            expect(delivery.outcomeOf(Object.assign(new Error('rate limited'), { code: -32000 }))).toBe('failed');
        });

        it('is `not-sent` for a failure that never got as far as a record (DSH: the hub would not reserve the rows)', async () => {
            const { delivery } = await setup();
            expect(delivery.outcomeOf(new Error('Could not confirm the queued message is reserved; not sending'))).toBe('not-sent');
        });

        it('is `unknown` when the record was made but the write gave no signal, and the error is not the transport\'s own', async () => {
            // The request may be on its way; what failed may be the launcher's own bookkeeping (`onSent`).
            const { delivery } = await setup();
            delivery.shouldSend();
            expect(delivery.outcomeOf(new Error('a handler of the launcher\'s threw'))).toBe('unknown');
        });
    });

    describe('handBack', () => {
        it('to the queue: the prompts are back at the head with their ids, the record says they never left, and nothing was consumed', async () => {
            const { delivery, queue, client, consumed, dropped } = await setup();
            delivery.shouldSend();
            delivery.noteSent();

            delivery.handBack('queue');

            expect(client.notePromptHeld).toHaveBeenCalledWith(ids);
            expect(consumed).toEqual([]);
            expect(dropped).toEqual([]);
            expect(queue.size()).toBe(2);
            expect(queue.heldLocalIds(200)).toEqual(ids);
            // An ordinary waiting prompt again: a cancel of it is a cancel, not "in flight".
            expect(queue.peekByLocalId('local-1')).not.toBeNull();
            expect(queue.cancelByLocalId('local-1')).toBe(true);
            expect(queue.peekByLocalId('local-1')).toBeNull();

            // Given back, it is a batch like any other: the next wait collects it whole, under no fence.
            const next = (await queue.waitForDeferredBatch())!;
            expect(next.items.map((item) => item.localId)).toEqual(['local-2']);
            expect(queue.cancelByLocalId('local-2')).toBe('in-flight');
            queue.releaseBatch(next);
        });

        it('to the hub: the prompts are let go of, so the hub hands them over again', async () => {
            const { delivery, queue, client, consumed, dropped } = await setup();
            delivery.shouldSend();

            delivery.handBack('hub');

            expect(client.notePromptHeld).toHaveBeenCalledWith(ids);
            expect(consumed).toEqual([]);
            expect(dropped).toEqual([ids]);
            expect(queue.size()).toBe(0);
            expect(queue.verifyLocalId('local-1')).toBe('absent');
        });

        it('makes no journal correction for a prompt that was never written down', async () => {
            const { delivery, client, dropped } = await setup({ journalWorks: false });
            delivery.shouldSend();
            delivery.handBack('hub');
            expect(client.notePromptHeld).not.toHaveBeenCalled();
            expect(dropped).toEqual([ids]);
        });
    });

    describe('an unknown send', () => {
        it('is kept indeterminate: nothing consumed, nothing reported as dropped, the hub told, a replay of it not "held"', async () => {
            const { delivery, queue, client, consumed, dropped } = await setup();
            delivery.shouldSend();
            delivery.noteSent();

            delivery.markIndeterminate();

            expect(consumed).toEqual([]);
            // Not dropped: the client's duplicate filter must still refuse a replay of these ids.
            expect(dropped).toEqual([]);
            expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(ids);
            expect(queue.size()).toBe(0);
            // Not in the queue and not consumed: a verification answers "unknown", a cancel gets the explicit kind.
            expect(queue.verifyLocalId('local-1')).toBe('unknown');
            expect(queue.cancelByLocalId('local-1')).toBe('indeterminate');
            // Still named in the heartbeat, so the hub's replay does not send it again before it has heard the outcome.
            expect(queue.heldLocalIds(200)).toEqual(ids);
        });

        it('to the queue of a launcher that is closing: given back to the hub instead, since a closed queue takes nothing', async () => {
        const { delivery, queue, dropped } = await setup();
        delivery.shouldSend();
        queue.close();
        delivery.handBack('queue');
        expect(dropped).toEqual([ids]);
        expect(queue.size()).toBe(0);
    });

    it('is run again by no one, and let through only on a person retry', async () => {
            const { delivery, queue, client } = await setup();
            delivery.shouldSend();
            delivery.markIndeterminate();
            const session = { onRetryQueuedMessage: vi.fn(), onBeforeReuseLocalId: vi.fn() };
            guardPromptIds(session, queue);
            const retry = session.onRetryQueuedMessage.mock.calls[0]![0] as (localId: string) => boolean;
            const reusable = session.onBeforeReuseLocalId.mock.calls[0]![0] as (localId: string) => boolean;

            // An accidental reuse of the id — its earlier delivery may still be running — is refused…
            expect(reusable('local-1')).toBe(false);
            // …until the person's explicit retry releases it.
            expect(retry('local-1')).toBe(true);
            expect(reusable('local-1')).toBe(true);
            expect(client.notePromptHeld).not.toHaveBeenCalled();
        });

        it('settles once: asked a second time, it changes nothing and says nothing', async () => {
            const { delivery, client, queue } = await setup();
            delivery.shouldSend();
            delivery.markIndeterminate();
            expect(delivery.isSettled).toBe(true);
            // (A replay the hub sends before it has heard the outcome is refused and answered by the client itself.)
            delivery.markIndeterminate();
            delivery.handBack('queue');
            delivery.noteTaken();
            expect(client.emitSteerIndeterminate).toHaveBeenCalledTimes(1);
            expect(client.notePromptHeld).not.toHaveBeenCalled();
            expect(queue.size()).toBe(0);
            expect(queue.verifyLocalId('local-1')).toBe('unknown');
        });
    });
});

describe('PromptSendSettler', () => {
    afterEach(() => { vi.useRealTimers(); });

    /** A send that got as far as the agent's stdin, unless the test says otherwise. */
    async function sent(journalWorks = true) {
        const state = await setup({ journalWorks });
        state.delivery.shouldSend();
        return state;
    }

    function makeSettler() {
        const said: string[] = [];
        const respawn = vi.fn(async () => true);
        const settler = new PromptSendSettler({ agent: 'Copilot', say: (message) => said.push(message) });
        return { said, respawn, settler };
    }

    it("reports the agent's own error as a failed turn, and counts the prompt taken", async () => {
        const { delivery, consumed, client } = await sent();
        delivery.noteSent();
        const { said, settler } = makeSettler();
        const error = Object.assign(new Error('rate limited'), { code: -32000 });

        expect(await settler.settleRejected(delivery, error)).toBe('turn-failed');

        expect(consumed).toEqual([ids]);
        expect(client.emitSteerIndeterminate).not.toHaveBeenCalled();
        expect(said).toEqual([]);
    });

    it("reports a turn that broke off after the agent showed the prompt as the agent's own, too", async () => {
        const { delivery, consumed } = await sent();
        delivery.noteSent();
        delivery.noteTaken();
        const { settler } = makeSettler();

        expect(await settler.settleRejected(delivery, markAcpIndeterminate(new Error('transport closed')))).toBe('turn-failed');
        expect(consumed).toEqual([ids]);
    });

    it('holds an unknown send: nothing consumed, the hub told, and the person told once a minute', async () => {
        vi.useFakeTimers();
        const { delivery, consumed, client } = await sent();
        delivery.noteSent();
        const { said, settler } = makeSettler();
        const controller = new AbortController();

        expect(await settler.settleRejected(delivery, markAcpIndeterminate(new Error('transport closed')), controller.signal)).toBe('held');
        expect(consumed).toEqual([]);
        expect(client.emitSteerIndeterminate).toHaveBeenCalledExactlyOnceWith(ids);
        expect(said).toEqual([promptOutcomeUnknownNotice('Copilot')]);

        // The same minute, the next one is not news.
        const second = await sent();
        second.delivery.noteSent();
        await settler.settleRejected(second.delivery, markAcpIndeterminate(new Error('transport closed')), controller.signal);
        expect(said).toHaveLength(1);
        expect(second.client.emitSteerIndeterminate).toHaveBeenCalledExactlyOnceWith(ids);
    });

    it('says a turn that went quiet in the agent\'s name, with how long, and settles nothing by it', () => {
        vi.useFakeTimers();
        const { said, settler } = makeSettler();
        settler.onStall(8 * 60_000);
        expect(said).toEqual([turnStalledNotice('Copilot', 8 * 60_000)]);
        expect(said[0]).toContain('Copilot has sent nothing for 8 minutes and the turn is still open');
        expect(said[0]).toContain('stop the turn and send the message again');
        // A minute, as for every other notice.
        settler.onStall(8 * 60_000 + 15_000);
        expect(said).toHaveLength(1);
        vi.advanceTimersByTime(60_000);
        settler.onStall(9 * 60_000);
        expect(said).toHaveLength(2);
        // One minute reads as one minute; so does anything under it.
        expect(turnStalledNotice('DSH', 20_000)).toContain('DSH has sent nothing for 1 minute and');
        expect(turnStalledNotice('DSH', 20_000)).not.toContain('last time');
        // The last line of one silence says that it is the last.
        vi.advanceTimersByTime(60_000);
        settler.onStall(31 * 60_000, true);
        expect(said[2]).toBe(turnStalledNotice('Copilot', 31 * 60_000, true));
        expect(said[2]).toContain('This is the last time it is said until Copilot sends something');
    });

    it('gives a prompt back to the queue when no fresh agent could be brought up, and waits before it may go again', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(10_000);
        const { delivery, queue, consumed, client } = await sent();
        const { said, respawn, settler } = makeSettler();
        respawn.mockResolvedValue(false);
        const controller = new AbortController();
        let settled: unknown = 'still settling';

        const settling = settler.settleRejectedAfterRespawn(delivery, notDispatched('ACP process exited (code=1)'), { respawn, signal: controller.signal }).then((value) => { settled = value; return value; });
        await vi.advanceTimersByTimeAsync(0);
        expect(respawn).toHaveBeenCalledOnce();
        // Already back in the queue, so the hub's replay leaves it alone — and the launcher is still waiting.
        expect(queue.pendingLocalIds()).toEqual(ids);
        expect(settled).toBe('still settling');
        await vi.advanceTimersByTimeAsync(promptRetryDelayMs(1) - 1);
        expect(settled).toBe('still settling');
        await vi.advanceTimersByTimeAsync(1);
        expect(await settling).toBe('given-back');

        expect(consumed).toEqual([]);
        expect(client.notePromptHeld).toHaveBeenCalledExactlyOnceWith(ids);
        expect(queue.pendingLocalIds()).toEqual(ids);
        expect(said).toEqual([promptNotSentNotice('Copilot', 'ACP process exited (code=1)')]);
    });

    it('leaves the wait to a launcher that holds something for the turn (`wait: false`)', async () => {
        vi.useFakeTimers();
        const { delivery } = await sent();
        const { said, settler } = makeSettler();
        const controller = new AbortController();

        // Settled at once: the batch is back in the queue and nothing is waiting yet.
        expect(await settler.settleRejected(delivery, notDispatched('closed'), controller.signal, { wait: false })).toBe('given-back');
        expect(said).toHaveLength(1);
        expect(delivery.isSettled).toBe(true);

        // The wait is owed until the launcher asks for it, and it ends on an abort.
        const waiting = settler.awaitRetry(controller.signal);
        let waited = false;
        void waiting.then(() => { waited = true; });
        await vi.advanceTimersByTimeAsync(promptRetryDelayMs(1) - 1);
        expect(waited).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(waited).toBe(true);
        // Asked for twice, it waits once.
        await settler.awaitRetry(controller.signal);
    });

    it('ends a retry wait on an abort at once', async () => {
        const { delivery } = await sent();
        const { settler } = makeSettler();
        const controller = new AbortController();
        await settler.settleRejected(delivery, notDispatched('closed'), controller.signal, { wait: false });
        const waiting = settler.awaitRetry(controller.signal);
        controller.abort();
        await expect(waiting).resolves.toBeUndefined();
    });

    it('sends a prompt that provably never reached the agent again at once on the fresh agent — once per prompt', async () => {
        vi.useFakeTimers();
        const signal = new AbortController().signal;
        const first = await sent();
        const { said, respawn, settler } = makeSettler();
        expect(await settler.settleRejectedAfterRespawn(first.delivery, notDispatched('closed'), { respawn, signal })).toBe('again');
        // Still the launcher's: in flight, not in the queue, its record back to "never left the process".
        expect(first.delivery.isSettled).toBe(false);
        expect(first.queue.pendingLocalIds()).toEqual([]);
        expect(first.queue.verifyLocalId('local-1')).toBe('held');
        expect(first.client.notePromptHeld).toHaveBeenCalledExactlyOnceWith(ids);
        expect(respawn).toHaveBeenCalledTimes(1);
        expect(said).toEqual([]);

        // The fresh agent is dead too: no second agent for this failure, and a wait before the next attempt.
        const second = await sent();
        const settling = settler.settleRejectedAfterRespawn(second.delivery, notDispatched('closed'), { respawn, signal });
        await vi.advanceTimersByTimeAsync(promptRetryDelayMs(1));
        expect(await settling).toBe('given-back');
        expect(respawn).toHaveBeenCalledTimes(1);

        // The attempt after the wait brings an agent up itself, and the prompt goes again at once.
        const later = await sent();
        expect(await settler.settleRejectedAfterRespawn(later.delivery, notDispatched('closed'), { respawn, signal })).toBe('again');
        expect(respawn).toHaveBeenCalledTimes(2);

        // A prompt that got through resets the count.
        const third = await sent();
        third.delivery.noteTaken();
        settler.noteDelivered();
        const fourth = await sent();
        expect(await settler.settleRejectedAfterRespawn(fourth.delivery, notDispatched('closed'), { respawn, signal })).toBe('again');
    });

    it('brings a fresh agent up after an unknown send too, but does not send the prompt again', async () => {
        const { delivery, consumed, client, queue } = await sent();
        delivery.noteSent();
        const { respawn, settler } = makeSettler();

        expect(await settler.settleRejectedAfterRespawn(delivery, markAcpIndeterminate(new Error('process exited')), { respawn, signal: new AbortController().signal })).toBe('held');

        expect(respawn).toHaveBeenCalledOnce();
        expect(consumed).toEqual([]);
        expect(client.emitSteerIndeterminate).toHaveBeenCalledExactlyOnceWith(ids);
        expect(queue.pendingLocalIds()).toEqual([]);
    });

    it('for a launcher that is exiting: no fresh agent, no wait, and the prompt is given back to the hub', async () => {
        const { delivery, dropped, client } = await sent();
        const { said, respawn, settler } = makeSettler();

        const outcome = await Promise.race([
            settler.settleRejectedAfterRespawn(delivery, notDispatched('closed'), { respawn }),
            new Promise((resolve) => setTimeout(() => resolve('still waiting'), 50)),
        ]);
        expect(outcome).toBe('given-back');
        expect(respawn).not.toHaveBeenCalled();
        expect(dropped).toEqual([ids]);
        expect(client.notePromptHeld).toHaveBeenCalledExactlyOnceWith(ids);
        // Nothing is said: this launcher is not the one to send it again, and its session is closing.
        expect(said).toEqual([]);
    });

    it('does not send a prompt whose record could not be written, says so once, and tries again after a wait', async () => {
        vi.useFakeTimers();
        const { delivery, queue, consumed, client } = await setup({ journalWorks: false });
        const { said, settler } = makeSettler();

        // The backend's `shouldSend` said no.
        expect(delivery.shouldSend()).toBe(false);
        const settling = settler.settleNotSent(delivery, new AbortController().signal);
        await vi.advanceTimersByTimeAsync(promptRetryDelayMs(1));
        expect(await settling).toBe('given-back');

        expect(consumed).toEqual([]);
        expect(queue.pendingLocalIds()).toEqual(ids);
        expect(client.notePromptHeld).not.toHaveBeenCalled();
        expect(said).toEqual([PROMPT_NOT_RECORDED_NOTICE]);
    });
});
