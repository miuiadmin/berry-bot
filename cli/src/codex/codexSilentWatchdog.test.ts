import { describe, expect, it, vi } from 'vitest';
import { CodexAppServerClient, INDETERMINATE_SYMBOL } from './codexAppServerClient';
import {
    DEFAULT_CODEX_SILENT_WATCHDOG_MS,
    resolveCodexSilentWatchdogMs
} from './codexRemoteLauncher';

describe('Codex silent liveness watchdog (R3-15)', () => {
    it('resolves silent watchdog threshold from env with 10-minute default and disable support', () => {
        expect(DEFAULT_CODEX_SILENT_WATCHDOG_MS).toBe(10 * 60_000);
        expect(resolveCodexSilentWatchdogMs({})).toBe(600_000);
        expect(resolveCodexSilentWatchdogMs({ BERRY_CODEX_SILENT_WATCHDOG_MS: '120000' })).toBe(120_000);
        expect(resolveCodexSilentWatchdogMs({ BERRY_CODEX_SILENT_WATCHDOG_MS: '0' })).toBe(0);
        expect(resolveCodexSilentWatchdogMs({ BERRY_CODEX_SILENT_WATCHDOG_MS: 'off' })).toBe(0);
        expect(resolveCodexSilentWatchdogMs({ BERRY_CODEX_SILENT_WATCHDOG_MS: 'bogus' })).toBe(600_000);
    });

    it('CodexAppServerClient.probeLiveness reports dead when disconnected or child exited', async () => {
        const client = new CodexAppServerClient();
        const disconnected = await client.probeLiveness();
        expect(disconnected.alive).toBe(false);
        expect(disconnected.reason).toContain('not connected');

        (client as unknown as { connected: boolean; process: { exitCode: number | null; signalCode: string | null } }).connected = true;
        (client as unknown as { process: { exitCode: number | null; signalCode: string | null } }).process = {
            exitCode: 137,
            signalCode: null
        };
        const exited = await client.probeLiveness();
        expect(exited.alive).toBe(false);
        expect(exited.reason).toContain('code=137');
    });

    it('CodexAppServerClient.probeLiveness treats healthy response or non-indeterminate RPC error as alive, and indeterminate timeout as dead', async () => {
        const client = new CodexAppServerClient();
        (client as unknown as { connected: boolean }).connected = true;

        // Healthy config/read response -> alive
        const sendRequestSpy = vi.spyOn(
            client as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
            'sendRequest'
        );
        sendRequestSpy.mockResolvedValueOnce({ config: {} });
        await expect(client.probeLiveness({ timeoutMs: 1_000 })).resolves.toEqual({ alive: true });

        // Non-indeterminate JSON-RPC error still proves event loop is responsive -> alive
        sendRequestSpy.mockRejectedValueOnce(new Error('Method not found'));
        await expect(client.probeLiveness({ timeoutMs: 1_000 })).resolves.toEqual({ alive: true });

        // Indeterminate transport/timeout error -> dead
        const timeoutErr = new Error("Codex app-server request 'config/read' timed out after 1000ms");
        Object.defineProperty(timeoutErr, INDETERMINATE_SYMBOL, { value: true });
        sendRequestSpy.mockRejectedValueOnce(timeoutErr);
        const dead = await client.probeLiveness({ timeoutMs: 1_000 });
        expect(dead.alive).toBe(false);
        expect(dead.reason).toContain('timed out');
    });
});
