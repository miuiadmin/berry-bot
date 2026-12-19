import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@berry/protocol'
import type { DecryptedMessage, StreamBaselineEvent, SSEStreamKind } from '@berry/protocol'

export const DEFAULT_ACTIVE_STREAM_MAX_BYTES = 2 * 1024 * 1024
export const DEFAULT_ACTIVE_STREAM_IDLE_TIMEOUT_MS = 30_000
export const DEFAULT_LEGACY_SNAPSHOT_THROTTLE_MS = 400
export const DEFAULT_MAX_ACTIVE_STREAMS = 512

export type ActiveStreamEntry = {
    sessionId: string
    streamId: string
    kind: SSEStreamKind
    seq: number
    text: string
    bytes: number
    createdAt: number
    lastUpdatedAt: number
    lastLegacySnapshotAt: number
    legacySnapshotDirty: boolean
}

export type AppendStreamDeltaInput = {
    sessionId: string
    streamId: string
    kind: SSEStreamKind
    seq: number
    offset: number
    delta: string
    createdAt?: number
    now?: number
}

export type AppendStreamDeltaResult =
    | { status: 'appended'; entry: ActiveStreamEntry; isNew: boolean }
    | { status: 'offset-mismatch'; expectedOffset: number; entry: ActiveStreamEntry | null }
    | { status: 'kind-mismatch'; expectedKind: SSEStreamKind; entry: ActiveStreamEntry }
    | { status: 'overflow'; entry: ActiveStreamEntry | null }

export type ActiveStreamBufferOptions = {
    maxStreamBytes?: number
    idleTimeoutMs?: number
    legacySnapshotThrottleMs?: number
    maxStreams?: number
}

function streamKey(sessionId: string, streamId: string): string {
    return `${sessionId}:${streamId}`
}

/**
 * Synthesizes a legacy-compatible `DecryptedMessage` live snapshot from an
 * in-memory stream buffer entry. Non-`streamDelta=1` clients render and fold
 * these identically to pre-delta CLI snapshots without touching SQLite.
 */
export function buildLegacyLiveSnapshotMessage(entry: ActiveStreamEntry): DecryptedMessage {
    const data = entry.kind === 'text'
        ? {
            type: 'message' as const,
            id: entry.streamId,
            message: entry.text,
            streamSnapshot: true as const,
            live: true as const
        }
        : {
            type: 'reasoning' as const,
            id: entry.streamId,
            message: entry.text,
            live: true as const
        }

    return {
        id: `live-stream:${entry.streamId}`,
        seq: null,
        localId: null,
        createdAt: entry.createdAt,
        content: {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data
            },
            meta: {
                sentFrom: 'cli'
            }
        }
    }
}

export function toStreamBaselineEvent(entry: ActiveStreamEntry, namespace?: string): StreamBaselineEvent {
    return {
        type: 'stream-baseline',
        ...(namespace !== undefined ? { namespace } : {}),
        sessionId: entry.sessionId,
        streamId: entry.streamId,
        kind: entry.kind,
        seq: entry.seq,
        offset: entry.text.length,
        text: entry.text,
        createdAt: entry.createdAt
    }
}

/**
 * Hub-side in-memory accumulator for live CLI delta streams (`R3-08`).
 *
 * Keyed by `${sessionId}:${streamId}`. Enforces strict offset contiguity
 * (`offset === buf.text.length`), per-stream OOM byte cap (default 2 MiB),
 * total stream cap, and idle eviction (default 30s).
 */
export class ActiveStreamBuffer {
    private readonly streams = new Map<string, ActiveStreamEntry>()
    private readonly maxStreamBytes: number
    private readonly idleTimeoutMs: number
    private readonly legacySnapshotThrottleMs: number
    private readonly maxStreams: number

    constructor(options: ActiveStreamBufferOptions = {}) {
        this.maxStreamBytes = options.maxStreamBytes ?? DEFAULT_ACTIVE_STREAM_MAX_BYTES
        this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_ACTIVE_STREAM_IDLE_TIMEOUT_MS
        this.legacySnapshotThrottleMs = options.legacySnapshotThrottleMs ?? DEFAULT_LEGACY_SNAPSHOT_THROTTLE_MS
        this.maxStreams = options.maxStreams ?? DEFAULT_MAX_ACTIVE_STREAMS
    }

    get size(): number {
        return this.streams.size
    }

    get(sessionId: string, streamId: string): ActiveStreamEntry | null {
        return this.streams.get(streamKey(sessionId, streamId)) ?? null
    }

    appendDelta(input: AppendStreamDeltaInput): AppendStreamDeltaResult {
        const now = input.now ?? Date.now()
        const key = streamKey(input.sessionId, input.streamId)
        const existing = this.streams.get(key)
        const deltaBytes = Buffer.byteLength(input.delta, 'utf8')

        if (!existing) {
            if (input.offset !== 0) {
                return { status: 'offset-mismatch', expectedOffset: 0, entry: null }
            }
            if (deltaBytes > this.maxStreamBytes) {
                return { status: 'overflow', entry: null }
            }
            if (this.streams.size >= this.maxStreams) {
                this.evictOldestStream()
            }
            const entry: ActiveStreamEntry = {
                sessionId: input.sessionId,
                streamId: input.streamId,
                kind: input.kind,
                seq: input.seq,
                text: input.delta,
                bytes: deltaBytes,
                createdAt: input.createdAt ?? now,
                lastUpdatedAt: now,
                lastLegacySnapshotAt: 0,
                legacySnapshotDirty: true
            }
            this.streams.set(key, entry)
            return { status: 'appended', entry, isNew: true }
        }

        if (existing.kind !== input.kind) {
            return { status: 'kind-mismatch', expectedKind: existing.kind, entry: existing }
        }

        if (input.offset !== existing.text.length) {
            return { status: 'offset-mismatch', expectedOffset: existing.text.length, entry: existing }
        }

        if (existing.bytes + deltaBytes > this.maxStreamBytes) {
            this.streams.delete(key)
            return { status: 'overflow', entry: existing }
        }

        existing.text += input.delta
        existing.bytes += deltaBytes
        existing.seq = input.seq
        existing.lastUpdatedAt = now
        existing.legacySnapshotDirty = true
        return { status: 'appended', entry: existing, isNew: false }
    }

    shouldEmitLegacySnapshot(sessionId: string, streamId: string, now = Date.now()): boolean {
        const entry = this.streams.get(streamKey(sessionId, streamId))
        if (!entry || !entry.legacySnapshotDirty) {
            return false
        }
        return entry.lastLegacySnapshotAt === 0
            || (now - entry.lastLegacySnapshotAt) >= this.legacySnapshotThrottleMs
    }

    markLegacySnapshotEmitted(sessionId: string, streamId: string, now = Date.now()): void {
        const entry = this.streams.get(streamKey(sessionId, streamId))
        if (!entry) {
            return
        }
        entry.lastLegacySnapshotAt = now
        entry.legacySnapshotDirty = false
    }

    endStream(sessionId: string, streamId: string): ActiveStreamEntry | null {
        const key = streamKey(sessionId, streamId)
        const entry = this.streams.get(key) ?? null
        if (entry) {
            this.streams.delete(key)
        }
        return entry
    }

    clearSession(sessionId: string): ActiveStreamEntry[] {
        const removed: ActiveStreamEntry[] = []
        const prefix = `${sessionId}:`
        for (const [key, entry] of this.streams) {
            if (key.startsWith(prefix) && entry.sessionId === sessionId) {
                this.streams.delete(key)
                removed.push(entry)
            }
        }
        return removed
    }

    sweepIdle(now = Date.now()): ActiveStreamEntry[] {
        const evicted: ActiveStreamEntry[] = []
        for (const [key, entry] of this.streams) {
            if (now - entry.lastUpdatedAt >= this.idleTimeoutMs) {
                this.streams.delete(key)
                evicted.push(entry)
            }
        }
        return evicted
    }

    getSessionStreams(sessionId: string): ActiveStreamEntry[] {
        const entries: ActiveStreamEntry[] = []
        const prefix = `${sessionId}:`
        for (const [key, entry] of this.streams) {
            if (key.startsWith(prefix) && entry.sessionId === sessionId) {
                entries.push(entry)
            }
        }
        return entries
    }

    getAllStreams(): ActiveStreamEntry[] {
        return Array.from(this.streams.values())
    }

    clear(): void {
        this.streams.clear()
    }

    private evictOldestStream(): void {
        let oldestKey: string | null = null
        let oldestUpdatedAt: number | null = null
        for (const [key, entry] of this.streams) {
            if (oldestUpdatedAt === null || entry.lastUpdatedAt < oldestUpdatedAt) {
                oldestUpdatedAt = entry.lastUpdatedAt
                oldestKey = key
            }
        }
        if (oldestKey !== null) {
            this.streams.delete(oldestKey)
        }
    }
}
