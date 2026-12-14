import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    AcpSdkBackend,
    DEFAULT_ACP_SILENT_WATCHDOG_MS,
    resolveAcpSilentWatchdogMs
} from './AcpSdkBackend';
import { isAcpIndeterminateError } from './AcpStdioTransport';

describe('ACP silent liveness watchdog (R3-15)', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('resolves silent watchdog threshold from env with 10-minute default and explicit disable support', () => {
        expect(DEFAULT_ACP_SILENT_WATCHDOG_MS).toBe(10 * 60_000);
        expect(resolveAcpSilentWatchdogMs({})).toBe(600_000);
        expect(resolveAcpSilentWatchdogMs({ BERRY_ACP_SILENT_WATCHDOG_MS: '45000' })).toBe(45_000);
        expect(resolveAcpSilentWatchdogMs({ BERRY_ACP_SILENT_WATCHDOG_MS: '0' })).toBe(0);
        expect(resolveAcpSilentWatchdogMs({ BERRY_ACP_SILENT_WATCHDOG_MS: 'off' })).toBe(0);
        expect(resolveAcpSilentWatchdogMs({ BERRY_ACP_SILENT_WATCHDOG_MS: 'invalid' })).toBe(600_000);
    });

    it('never kills a healthy long-thinking prompt when liveness probe stays alive', async () => {
        let resolvePrompt!: (value: unknown) => void;
        let probeCalls = 0;
        const close = vi.fn(async () => true);

        const backend = new AcpSdkBackend({
            command: 'fake-acp',
            silentWatchdogMs: 25,
            silentWatchdogProbe: async () => {
                probeCalls += 1;
                return true;
            },
            toolCallLifetimeStore: null
        });

        (backend as unknown as { transport: unknown }).transport = {
            isAlive: () => true,
            probeLiveness: async () => ({ alive: true }),
            close,
            sendRequestWithDispatch: () => ({
                dispatched: Promise.resolve(),
                completed: new Promise((resolve) => { resolvePrompt = resolve; })
            })
        };

        const promptPromise = backend.prompt('sess-1', [{ type: 'text', text: 'deep think' }], () => {});
        await new Promise((r) => setTimeout(r, 90));
        expect(probeCalls).toBeGreaterThanOrEqual(2);
        expect(close).not.toHaveBeenCalled();

        resolvePrompt({ stopReason: 'end_turn' });
        await expect(promptPromise).resolves.toBe(true);
        expect(close).not.toHaveBeenCalled();
    });

    it('cleans up and rejects with an explicit error when child dies or liveness probe fails', async () => {
        let alive = true;
        const close = vi.fn(async () => true);

        const backend = new AcpSdkBackend({
            command: 'fake-acp',
            silentWatchdogMs: 25,
            silentWatchdogProbe: async () => alive,
            toolCallLifetimeStore: null
        });

        (backend as unknown as { transport: unknown }).transport = {
            isAlive: () => true,
            probeLiveness: async () => ({ alive: true }),
            close,
            sendRequestWithDispatch: () => ({
                dispatched: Promise.resolve(),
                completed: new Promise(() => {
                    // Simulates a wedged/dead child that never responds.
                })
            })
        };

        alive = false;
        let caught: unknown = null;
        try {
            await backend.prompt('sess-1', [{ type: 'text', text: 'hang' }], () => {});
        } catch (error) {
            caught = error;
        }

        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).message).toContain('ACP prompt silent watchdog triggered');
        expect(isAcpIndeterminateError(caught)).toBe(true);
        expect(close).toHaveBeenCalledTimes(1);
    });

    it('rejects immediately on dead transport.isAlive() after silent threshold', async () => {
        const close = vi.fn(async () => true);
        const backend = new AcpSdkBackend({
            command: 'fake-acp',
            silentWatchdogMs: 20,
            toolCallLifetimeStore: null
        });

        (backend as unknown as { transport: unknown }).transport = {
            isAlive: () => false,
            close,
            sendRequestWithDispatch: () => ({
                dispatched: Promise.resolve(),
                completed: new Promise(() => {})
            })
        };

        await expect(
            backend.prompt('sess-1', [{ type: 'text', text: 'dead child' }], () => {})
        ).rejects.toThrow(/ACP prompt silent watchdog triggered/);
        expect(close).toHaveBeenCalledTimes(1);
    });
});
