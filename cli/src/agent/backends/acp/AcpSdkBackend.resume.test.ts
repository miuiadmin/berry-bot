import { beforeEach, describe, expect, it, vi } from 'vitest';

const transportState = vi.hoisted(() => ({
    calls: [] as Array<{ method: string; params?: unknown }>,
    // (method, options) pairs for sendRequest calls that carried options —
    // kept separate so the options-less assertions above stay unchanged.
    optionCalls: [] as Array<{ method: string; options: unknown }>,
    initializeResponse: {} as Record<string, unknown>,
    resumeResponse: { configOptions: [] } as Record<string, unknown>,
    loadResponse: {} as Record<string, unknown> | null,
    loadErrorQueue: [] as Error[],
    resumeErrorQueue: [] as Array<Error | null>,
    createWait: null as Promise<void> | null,
    close: vi.fn<() => Promise<boolean>>(),
    closedTransports: [] as object[]
}));

vi.mock('./AcpStdioTransport', () => {
    class MockAcpStdioTransport {
        static async create(_options: unknown) {
            if (transportState.createWait) await transportState.createWait;
            return new MockAcpStdioTransport();
        }
        onNotification = vi.fn();
        onStderrError = vi.fn();
        registerRequestHandler = vi.fn();
        sendRequest = vi.fn(async (method: string, params?: unknown, options?: unknown) => {
            transportState.calls.push({ method, params });
            if (options !== undefined) {
                transportState.optionCalls.push({ method, options });
            }
            if (method === 'initialize') {
                return transportState.initializeResponse;
            }
            if (method === 'session/resume') {
                // Deferred (null) placeholders consume a slot without failing,
                // letting tests stage N failures followed by success.
                if (transportState.resumeErrorQueue.length > 0) {
                    const error = transportState.resumeErrorQueue.shift();
                    if (error) throw error;
                }
                return transportState.resumeResponse;
            }
            if (method === 'session/load') {
                const error = transportState.loadErrorQueue.shift();
                if (error) throw error;
                // Berry 0.1.x answers session/load with {} (replay then live
                // attach; no remapped id).
                return transportState.loadResponse ?? {};
            }
            return null;
        });
        sendNotification = vi.fn();
        isAlive = () => true;
        close = () => {
            transportState.closedTransports.push(this);
            return transportState.close();
        };
    }
    // Mirrors the real module's indeterminate/timeout markers (the mock
    // replaces the module, so AcpSdkBackend's own imports must resolve to
    // working copies). Registered globally so tests can mark errors with the
    // same symbols.
    const indeterminateSymbol = Symbol.for('acp-indeterminate-mock');
    const timeoutSymbol = Symbol.for('acp-timeout-mock');
    return {
        AcpStdioTransport: MockAcpStdioTransport,
        ACP_INDETERMINATE_SYMBOL: indeterminateSymbol,
        isAcpIndeterminateError: (error: unknown) =>
            typeof error === 'object'
            && error !== null
            && (error as Record<symbol, unknown>)[indeterminateSymbol] === true,
        isAcpTimeoutError: (error: unknown) =>
            typeof error === 'object'
            && error !== null
            && (error as Record<symbol, unknown>)[timeoutSymbol] === true
    };
});

import { AcpSdkBackend } from './AcpSdkBackend';

/** A dead-transport rejection the way AcpStdioTransport marks one. */
function indeterminateError(message = 'ACP process exited (code=1, signal=null)'): Error {
    const error = new Error(message)
    Object.defineProperty(error, Symbol.for('acp-indeterminate-mock'), { value: true })
    return error
}

/** A request timeout the way AcpStdioTransport marks one (timeout ⊂
 * indeterminate: the outcome is unknown, but the request may still be
 * replaying server-side). */
function requestTimeoutError(message = `ACP request 'session/resume' timed out after 600000ms`): Error {
    const error = indeterminateError(message)
    Object.defineProperty(error, Symbol.for('acp-timeout-mock'), { value: true })
    return error
}

describe('AcpSdkBackend.sessionResume', () => {
    beforeEach(() => {
        transportState.calls = [];
        transportState.optionCalls = [];
        transportState.initializeResponse = { protocolVersion: 1, authMethods: [] };
        transportState.resumeResponse = { configOptions: [] };
        transportState.loadResponse = {};
        transportState.loadErrorQueue = [];
        transportState.resumeErrorQueue = [];
        transportState.createWait = null;
        transportState.close.mockReset().mockResolvedValue(true);
        transportState.closedTransports = [];
    });

    it('probes the resume capability independently of loadSession', async () => {
        transportState.initializeResponse = {
            protocolVersion: 1,
            agentCapabilities: {
                // dsh 0.2.x: no legacy loadSession flag, resume under sessionCapabilities.
                sessionCapabilities: { close: {}, list: {}, resume: {} }
            }
        };
        const backend = new AcpSdkBackend({ command: 'agent', args: ['acp'] });
        await backend.initialize();

        expect(backend.supportsLoadSession()).toBe(false);
        expect(backend.supportsSessionResume()).toBe(true);
    });

    it('reports no resume support for agents that stay silent about session capabilities', async () => {
        const backend = new AcpSdkBackend({ command: 'agent', args: ['acp'] });
        await backend.initialize();

        expect(backend.supportsSessionResume()).toBe(false);
    });

    it('resumes via session/resume and keeps the requested id when none is returned', async () => {
        transportState.initializeResponse = {
            protocolVersion: 1,
            agentCapabilities: {
                sessionCapabilities: { close: {}, list: {}, resume: {} }
            }
        };
        const backend = new AcpSdkBackend({ command: 'agent', args: ['acp'] });
        await backend.initialize();

        const sessionId = await backend.resumeSession({
            sessionId: 'dsh-stored-1',
            cwd: '/tmp',
            mcpServers: []
        });

        expect(transportState.calls).toContainEqual({
            method: 'session/resume',
            params: { sessionId: 'dsh-stored-1', cwd: '/tmp', mcpServers: [] }
        });
        expect(sessionId).toBe('dsh-stored-1');
    });

    it('prefers the sessionId returned by the agent when present', async () => {
        transportState.initializeResponse = {
            protocolVersion: 1,
            agentCapabilities: {
                sessionCapabilities: { close: {}, list: {}, resume: {} }
            }
        };
        transportState.resumeResponse = { sessionId: 'remapped-1' };
        const backend = new AcpSdkBackend({ command: 'agent', args: ['acp'] });
        await backend.initialize();

        const sessionId = await backend.resumeSession({
            sessionId: 'dsh-stored-1',
            cwd: '/tmp',
            mcpServers: []
        });

        expect(sessionId).toBe('remapped-1');
    });

    it('does not retry a terminal invalidParams resume rejection (dsh: mismatched cwd / active session)', async () => {
        transportState.initializeResponse = {
            protocolVersion: 1,
            agentCapabilities: {
                sessionCapabilities: { close: {}, list: {}, resume: {} }
            }
        };
        // dsh answers a resume whose cwd does not realpath-match the stored
        // session (or one that is still active elsewhere) with a TERMINAL
        // invalidParams JSON-RPC error. Retrying it would only delay the
        // caller's fresh-session fallback by the full backoff chain.
        transportState.resumeErrorQueue = [
            new Error('Session cwd mismatch: session belongs to /other/path (-32602 invalidParams)')
        ];
        const backend = new AcpSdkBackend({ command: 'agent', args: ['acp'] });
        await backend.initialize();

        await expect(backend.resumeSession({
            sessionId: 'dsh-stored-1',
            cwd: '/tmp',
            mcpServers: []
        })).rejects.toThrow('invalidParams');

        // Exactly one session/resume request — no retry of the terminal error.
        const resumeCalls = transportState.calls.filter((call) => call.method === 'session/resume');
        expect(resumeCalls).toHaveLength(1);
    });

    it('retries a transport-indeterminate resume failure and then succeeds', async () => {
        transportState.initializeResponse = {
            protocolVersion: 1,
            agentCapabilities: {
                sessionCapabilities: { close: {}, list: {}, resume: {} }
            }
        };
        // The child process died mid-request: the failure carries the
        // transport's indeterminate marker (after a respawn the same request
        // can succeed, so retrying it is correct).
        transportState.resumeErrorQueue = [indeterminateError()];
        const backend = new AcpSdkBackend({ command: 'agent', args: ['acp'] });
        await backend.initialize();

        const sessionId = await backend.resumeSession({
            sessionId: 'dsh-stored-1',
            cwd: '/tmp',
            mcpServers: []
        });

        expect(sessionId).toBe('dsh-stored-1');
        const resumeCalls = transportState.calls.filter((call) => call.method === 'session/resume');
        expect(resumeCalls).toHaveLength(2);
    });

    it('passes an explicit resumeTimeoutMs to the transport', async () => {
        transportState.initializeResponse = {
            protocolVersion: 1,
            agentCapabilities: {
                sessionCapabilities: { close: {}, list: {}, resume: {} }
            }
        };
        const backend = new AcpSdkBackend({ command: 'agent', args: ['acp'] });
        await backend.initialize();

        // Hermes replays the whole transcript before session/resume resolves;
        // the caller pins a long per-request budget (unbounded replay).
        await backend.resumeSession({
            sessionId: 'hermes-stored-1',
            cwd: '/tmp',
            mcpServers: [],
            resumeTimeoutMs: 600_000
        });

        expect(transportState.optionCalls).toContainEqual({
            method: 'session/resume',
            options: { timeoutMs: 600_000 }
        });
    });

    it('does not retry a resume timeout when an explicit resumeTimeoutMs is set', async () => {
        transportState.initializeResponse = {
            protocolVersion: 1,
            agentCapabilities: {
                sessionCapabilities: { close: {}, list: {}, resume: {} }
            }
        };
        // The first session/resume timed out mid-replay: the request is
        // still outstanding server-side, so re-sending it would replay the
        // transcript a second (and third) time. One attempt, then surface.
        transportState.resumeErrorQueue = [requestTimeoutError()];
        const backend = new AcpSdkBackend({ command: 'agent', args: ['acp'] });
        await backend.initialize();

        await expect(backend.resumeSession({
            sessionId: 'hermes-stored-1',
            cwd: '/tmp',
            mcpServers: [],
            resumeTimeoutMs: 600_000
        })).rejects.toThrow('timed out');

        const resumeCalls = transportState.calls.filter((call) => call.method === 'session/resume');
        expect(resumeCalls).toHaveLength(1);
    });

    it('does not retry a terminal session/new rejection', async () => {
        // Mirrors the resume filter: a terminal session/new rejection
        // (invalidParams etc.) fails fast instead of burning all 3 attempts
        // of backoff before the caller surfaces the error.
        const backend = new AcpSdkBackend({ command: 'agent', args: ['acp'] });
        const backendInternal = backend as unknown as {
            transport: { sendRequest: (method: string, params: unknown) => Promise<unknown>; close: () => Promise<void> } | null;
        };
        backendInternal.transport = {
            sendRequest: async (method, params) => {
                transportState.calls.push({ method, params });
                throw new Error('Invalid session configuration (-32602 invalidParams)');
            },
            close: async () => {}
        };

        await expect(backend.newSession({ cwd: '/tmp', mcpServers: [] }))
            .rejects.toThrow('invalidParams');

        // Exactly one session/new request — no retry of the terminal error.
        const newCalls = transportState.calls.filter((call) => call.method === 'session/new');
        expect(newCalls).toHaveLength(1);
    });

    it('retries a transport-indeterminate session/new failure and then succeeds', async () => {
        // Only the transport's indeterminate marker keeps the retry: the
        // child died mid-request, and the same request can succeed after a
        // respawn.
        let attempts = 0;
        const backend = new AcpSdkBackend({ command: 'agent', args: ['acp'] });
        const backendInternal = backend as unknown as {
            transport: { sendRequest: (method: string, params: unknown) => Promise<unknown>; close: () => Promise<void> } | null;
        };
        backendInternal.transport = {
            sendRequest: async (method, params) => {
                transportState.calls.push({ method, params });
                attempts += 1;
                if (attempts === 1) throw indeterminateError();
                return { sessionId: 'fresh-acp-1' };
            },
            close: async () => {}
        };

        const sessionId = await backend.newSession({ cwd: '/tmp', mcpServers: [] });

        expect(sessionId).toBe('fresh-acp-1');
        const newCalls = transportState.calls.filter((call) => call.method === 'session/new');
        expect(newCalls).toHaveLength(2);
    });

    it('loads via session/load and falls back to the requested id when the answer carries none', async () => {
        // Berry (agentCapabilities.loadSession): session/load replays the
        // stored history then live-attaches, answering {} — no sessionId.
        // The caller must still end up with the requested id.
        const backend = new AcpSdkBackend({ command: 'agent', args: ['acp'] });
        const backendInternal = backend as unknown as {
            transport: { sendRequest: (method: string, params: unknown) => Promise<unknown>; close: () => Promise<void> } | null;
        };
        backendInternal.transport = {
            sendRequest: async (method, params) => {
                transportState.calls.push({ method, params });
                if (method === 'session/load') return {};
                return null;
            },
            close: async () => {}
        };

        const sessionId = await backend.loadSession({
            sessionId: 'berry-stored-1',
            cwd: '/tmp',
            mcpServers: []
        });

        expect(transportState.calls).toContainEqual({
            method: 'session/load',
            params: { sessionId: 'berry-stored-1', cwd: '/tmp', mcpServers: [] }
        });
        expect(sessionId).toBe('berry-stored-1');
    });

    it('prefers the sessionId returned by session/load when present', async () => {
        const backend = new AcpSdkBackend({ command: 'agent', args: ['acp'] });
        const backendInternal = backend as unknown as {
            transport: { sendRequest: (method: string, params: unknown) => Promise<unknown>; close: () => Promise<void> } | null;
        };
        backendInternal.transport = {
            sendRequest: async () => ({ sessionId: 'remapped-9' }),
            close: async () => {}
        };

        const sessionId = await backend.loadSession({
            sessionId: 'berry-stored-1',
            cwd: '/tmp',
            mcpServers: []
        });

        expect(sessionId).toBe('remapped-9');
    });

    it('sends a load-only recovery request once with the caller timeout', async () => {
        const timeout = requestTimeoutError("ACP request 'session/load' timed out after 15000ms");
        transportState.loadErrorQueue = [timeout];
        const backend = new AcpSdkBackend({ command: 'agent' });
        await backend.initialize();

        await expect(backend.loadSession({ sessionId: 'stored', cwd: '/tmp', mcpServers: [] }, {
            timeoutMs: 15_000,
            retry: false
        })).rejects.toBe(timeout);
        expect(transportState.calls.filter(({ method }) => method === 'session/load')).toHaveLength(1);
        expect(transportState.optionCalls).toContainEqual({ method: 'session/load', options: { timeoutMs: 15_000 } });
    });

    it('keeps the default load timeout and retries for existing callers', async () => {
        transportState.loadErrorQueue = [new Error('transient load failure')];
        const backend = new AcpSdkBackend({ command: 'agent' });
        await backend.initialize();

        vi.useFakeTimers();
        try {
            const loaded = backend.loadSession({ sessionId: 'stored', cwd: '/tmp', mcpServers: [] });
            void loaded.catch(() => undefined);
            await vi.advanceTimersByTimeAsync(1_500);
            await expect(loaded).resolves.toBe('stored');
            expect(transportState.calls.filter(({ method }) => method === 'session/load')).toHaveLength(2);
            expect(transportState.optionCalls.filter(({ method }) => method === 'session/load')).toHaveLength(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it('joins strict and best-effort shutdown callers and single-flights a later recheck', async () => {
        const firstClose = Promise.withResolvers<boolean>();
        const secondClose = Promise.withResolvers<boolean>();
        transportState.close.mockReturnValueOnce(firstClose.promise).mockReturnValueOnce(secondClose.promise);
        const backend = new AcpSdkBackend({ command: 'agent' });
        await backend.initialize();

        const bestEffort = backend.disconnect();
        const strict = expect(backend.disconnect({ requireAgentExit: true })).rejects.toThrow('exit was not confirmed');
        await vi.waitFor(() => expect(transportState.close).toHaveBeenCalledTimes(1));
        firstClose.resolve(false);
        await Promise.all([expect(bestEffort).resolves.toBeUndefined(), strict]);
        expect(backend.isTransportAlive()).toBe(false); // detached, even though exit is unknown

        // Ordinary repeated shutdown stays a no-op; only strict callers recheck.
        await backend.disconnect();
        expect(transportState.close).toHaveBeenCalledTimes(1);

        const retry = backend.disconnect({ requireAgentExit: true });
        const concurrent = backend.disconnect({ waitForTransport: true, requireAgentExit: true });
        const concurrentResult = expect(concurrent).resolves.toBeUndefined();
        await vi.waitFor(() => expect(transportState.close).toHaveBeenCalledTimes(2));
        expect(new Set(transportState.closedTransports).size).toBe(1);
        secondClose.resolve(true);
        await Promise.all([expect(retry).resolves.toBeUndefined(), concurrentResult]);
        await expect(backend.disconnect({ requireAgentExit: true })).resolves.toBeUndefined();
        expect(transportState.close).toHaveBeenCalledTimes(2);
    });

    it('waits for transport ownership when strict shutdown races initialize', async () => {
        const opening = Promise.withResolvers<void>();
        transportState.createWait = opening.promise;
        transportState.close.mockResolvedValueOnce(false);
        const backend = new AcpSdkBackend({ command: 'agent' });
        const initializing = expect(backend.initialize()).rejects.toMatchObject({ name: 'AbortError' });
        const stopped = expect(backend.disconnect({ requireAgentExit: true })).rejects.toThrow('exit was not confirmed');

        opening.resolve();
        await Promise.all([initializing, stopped]);
        expect(transportState.calls).toHaveLength(0);
        expect(transportState.close).toHaveBeenCalledOnce();
        await expect(backend.disconnect({ requireAgentExit: true })).resolves.toBeUndefined();
        expect(new Set(transportState.closedTransports).size).toBe(1);
    });

    it('retains an unconfirmed transport and tool-call record after close throws', async () => {
        transportState.close.mockRejectedValueOnce(new Error('tree check failed')).mockResolvedValueOnce(false);
        const records = { load: vi.fn(() => []), append: vi.fn(), appendClose: vi.fn(), save: vi.fn() };
        const backend = new AcpSdkBackend({ command: 'agent', toolCallLifetimeStore: records });
        await backend.initialize();
        await backend.loadSession({ sessionId: 'stored', cwd: '/tmp', mcpServers: [] });
        const id = backend.resolveToolCallLifetimeId('open-call', 'start');

        await expect(backend.disconnect({ requireAgentExit: true })).rejects.toThrow('tree check failed');
        expect(records.save).toHaveBeenCalledOnce();
        expect(records.save).toHaveBeenCalledWith('stored', [expect.objectContaining({ id })]);
        await expect(backend.disconnect({ requireAgentExit: true })).rejects.toThrow('exit was not confirmed');
        expect(records.save).toHaveBeenCalledOnce();
        await expect(backend.disconnect({ requireAgentExit: true })).resolves.toBeUndefined();
        expect(records.save).toHaveBeenLastCalledWith('stored', []);
        expect(transportState.close).toHaveBeenCalledTimes(3);
        expect(new Set(transportState.closedTransports).size).toBe(1);
    });
});
