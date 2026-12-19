import { describe, expect, it } from 'vitest';
import { MetadataSchema } from './schemas';

describe('MetadataSchema cursorSessionProtocol', () => {
    const base = {
        path: '/tmp',
        host: 'test'
    };

    it('accepts acp and stream-json protocol values', () => {
        expect(MetadataSchema.safeParse({ ...base, cursorSessionProtocol: 'acp' }).success).toBe(true);
        expect(MetadataSchema.safeParse({ ...base, cursorSessionProtocol: 'stream-json' }).success).toBe(true);
    });

    it('rejects unknown protocol values', () => {
        expect(MetadataSchema.safeParse({ ...base, cursorSessionProtocol: 'websocket' }).success).toBe(false);
    });

    it('persists Pi native history entry ids', () => {
        const result = MetadataSchema.safeParse({
            ...base,
            conversationHistoryEntryIds: { 'local-user-id': 'pi-entry-id' },
        });
        expect(result.success).toBe(true);
        expect(result.data?.conversationHistoryEntryIds).toEqual({ 'local-user-id': 'pi-entry-id' });
    });

    it('accepts the Hub-owned automatic title attempt marker', () => {
        const result = MetadataSchema.safeParse({
            ...base,
            titleSuggestionAutoAttemptedAt: 1234,
            titleSuggestionTurn: { first: true, completed: false },
        });

        expect(result.success).toBe(true);
        expect(result.data?.titleSuggestionAutoAttemptedAt).toBe(1234);
        expect(result.data?.titleSuggestionTurn).toEqual({ first: true, completed: false });
    });
});

describe('MetadataSchema claudeRewind', () => {
    const base = {
        path: '/tmp',
        host: 'test',
        flavor: 'claude',
    };

    const validIntent = {
        targetLocalId: 'local-1',
        truncateFromLocalId: 'local-1',
        keepBoundary: 'boundary-uuid',
        droppedPrompts: ['prompt-uuid'],
    };

    it('parses a valid rewind intent unchanged', () => {
        const result = MetadataSchema.safeParse({ ...base, claudeRewind: validIntent });
        expect(result.success).toBe(true);
        expect(result.data?.claudeRewind).toEqual(validIntent);
        expect(result.data?.flavor).toBe('claude');
    });

    it('ignores a legacy-shaped claudeRewind instead of failing the whole metadata', () => {
        const result = MetadataSchema.safeParse({
            ...base,
            claudeRewind: {
                operationId: 'op-1',
                phase: 'pending',
                requestedLocalId: 'local-1',
                truncateFromLocalId: 'local-1',
                keepBoundary: 'boundary-uuid',
                cutoffSeq: 7,
            },
        });
        expect(result.success).toBe(true);
        expect(result.data?.claudeRewind).toBeUndefined();
        expect(result.data?.path).toBe('/tmp');
        expect(result.data?.host).toBe('test');
        expect(result.data?.flavor).toBe('claude');
    });

    it('ignores a garbage claudeRewind value instead of failing the whole metadata', () => {
        const result = MetadataSchema.safeParse({ ...base, claudeRewind: 'legacy' });
        expect(result.success).toBe(true);
        expect(result.data?.claudeRewind).toBeUndefined();
        expect(result.data?.path).toBe('/tmp');
        expect(result.data?.host).toBe('test');
    });
});

describe('MetadataSchema restartPendingAt', () => {
    // Hub-owned restart-all marker: declared here so the hub cache's
    // MetadataSchema parse keeps it instead of stripping it as unknown.
    it('keeps the restart-all pending marker on a session metadata round-trip', () => {
        const result = MetadataSchema.safeParse({
            path: '/tmp',
            host: 'test',
            restartPendingAt: { at: 1_765_000_000_000, runId: 'run-1', by: 'operator' },
        });

        expect(result.success).toBe(true);
        expect(result.data?.restartPendingAt).toEqual({
            at: 1_765_000_000_000,
            runId: 'run-1',
            by: 'operator',
        });
    });

    it('accepts the marker without the optional requester and rejects a missing runId', () => {
        expect(MetadataSchema.safeParse({
            path: '/tmp',
            host: 'test',
            restartPendingAt: { at: 1, runId: 'run-2' },
        }).success).toBe(true);

        expect(MetadataSchema.safeParse({
            path: '/tmp',
            host: 'test',
            restartPendingAt: { at: 1 },
        }).success).toBe(false);
    });
});


describe('MetadataSchema codexResumePending timestamps', () => {
    const base = { path: '/tmp', host: 'test' };

    it('keeps valid timestamps', () => {
        const result = MetadataSchema.safeParse({
            ...base,
            codexResumePending: {
                machineId: 'm1',
                nativeSessionId: 'n1',
                startedAt: 1000,
                runnerStartedAt: 2000,
            },
        });
        expect(result.success).toBe(true);
        expect(result.data?.codexResumePending).toEqual({
            machineId: 'm1',
            nativeSessionId: 'n1',
            startedAt: 1000,
            runnerStartedAt: 2000,
        });
    });

    it.each([
        ['negative', -1, -2],
        ['string', 'bad', 'worse'],
        ['infinite', Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]
    ])('degrades %s timestamps to absent instead of failing the whole metadata', (_label, startedAt, runnerStartedAt) => {
        const result = MetadataSchema.safeParse({
            ...base,
            flavor: 'codex',
            codexResumePending: {
                machineId: 'm1',
                nativeSessionId: 'n1',
                startedAt,
                runnerStartedAt,
            },
        });
        expect(result.success).toBe(true);
        expect(result.data?.path).toBe('/tmp');
        expect(result.data?.flavor).toBe('codex');
        const pending = result.data?.codexResumePending;
        expect(pending).toEqual({
            machineId: 'm1',
            nativeSessionId: 'n1',
            ...(typeof startedAt === 'number' && Number.isFinite(startedAt) && startedAt >= 0
                ? { startedAt } : {}),
            ...(typeof runnerStartedAt === 'number' && Number.isFinite(runnerStartedAt) && runnerStartedAt >= 0
                ? { runnerStartedAt } : {}),
        });
    });
});
