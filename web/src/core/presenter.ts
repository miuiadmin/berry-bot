/**
 * W1-07 `TimelinePresenterWasm` consumption (W2-03/W3-02).
 *
 * The Rust kernel renders the shared `RenderItem[]` contract and streams
 * incremental `TimelinePatch` JSON from each reducer step's `StateChange[]`.
 * This module is the thin browser-side consumer: it owns the wasm handle,
 * parses the patch/model JSON and keeps the latest patch so the shell (and
 * the core event hub) can consume Rust-presented timeline deltas instead of
 * re-deriving them in TS.
 */

import type { ClientHandle, TimelinePresenterHandle, WasmClientModule } from './wasm'

export interface TimelinePatchOp {
    op: string
    [key: string]: unknown
}

export interface TimelinePatch {
    sessionId?: string
    epoch?: number
    headSeq?: number
    resync?: boolean
    ops: TimelinePatchOp[]
}

export interface TimelineRenderModel {
    sessionId?: string
    epoch?: number
    headSeq?: number
    rows: Array<Record<string, unknown>>
}

function parseJson<T>(raw: string | null | undefined): T | null {
    if (typeof raw !== 'string' || raw.length === 0) return null
    try {
        return JSON.parse(raw) as T
    } catch {
        return null
    }
}

/** Wrap one wasm `TimelinePresenterWasm` handle with parsed JSON accessors. */
export class TimelinePresenterConsumer {
    private latest: TimelinePatch | null = null
    private disposed = false

    constructor(private readonly handle: TimelinePresenterHandle) {}

    /** Feed one reducer step's `StateChange[]` and return the incremental patch. */
    applyChanges(changes: readonly unknown[] | string): TimelinePatch | null {
        if (this.disposed) return null
        const json = typeof changes === 'string' ? changes : JSON.stringify(changes)
        try {
            const patch = parseJson<TimelinePatch>(this.handle.apply(json))
            if (patch) this.latest = patch
            return patch
        } catch {
            return null
        }
    }

    /** The full `TimelineRenderModel` snapshot the presenter currently holds. */
    snapshot(): TimelineRenderModel | null {
        if (this.disposed) return null
        try {
            return parseJson<TimelineRenderModel>(this.handle.snapshotJson())
        } catch {
            return null
        }
    }

    /** The current `RenderItem[]` rows. */
    rows(): Array<Record<string, unknown>> {
        if (this.disposed) return []
        try {
            return parseJson<Array<Record<string, unknown>>>(this.handle.rowsJson()) ?? []
        } catch {
            return []
        }
    }

    lastPatch(): TimelinePatch | null {
        return this.latest
    }

    dispose(): void {
        if (this.disposed) return
        this.disposed = true
        try {
            this.handle.free?.()
        } catch {
            /* ignore */
        }
    }
}

/** Build a consumer from a loaded wasm module + live client handle, or null when absent. */
export function createTimelinePresenterConsumer(
    module: Pick<WasmClientModule, 'TimelinePresenterWasm'> | null | undefined,
    client: ClientHandle | null | undefined,
    sessionId: string,
    maxRows?: number | null
): TimelinePresenterConsumer | null {
    if (!module?.TimelinePresenterWasm || !client) return null
    try {
        const handle = new module.TimelinePresenterWasm(client, sessionId, maxRows ?? null)
        return new TimelinePresenterConsumer(handle)
    } catch {
        return null
    }
}

/** Presenter contract version shared by Web/Android/iOS, when the module exposes it. */
export function presenterContractVersion(module: Pick<WasmClientModule, 'presenterContractVersion'> | null | undefined): number | null {
    if (!module?.presenterContractVersion) return null
    try {
        return module.presenterContractVersion()
    } catch {
        return null
    }
}

/**
 * Per-session registry of `TimelinePresenterWasm` consumers owned by the core
 * bridge. Keeps the wasm module reference and frees every handle on dispose.
 */
export class TimelinePresenterRegistry {
    private module: Pick<WasmClientModule, 'TimelinePresenterWasm'> | null = null
    private readonly presenters = new Map<string, TimelinePresenterConsumer>()

    setModule(module: WasmClientModule | null): void {
        this.module = module
    }

    presenterFor(client: ClientHandle | null, sessionId: string, maxRows?: number | null): TimelinePresenterConsumer | null {
        const existing = this.presenters.get(sessionId)
        if (existing) return existing
        const consumer = createTimelinePresenterConsumer(this.module, client, sessionId, maxRows)
        if (consumer) this.presenters.set(sessionId, consumer)
        return consumer
    }

    modelJson(client: ClientHandle | null, sessionId: string, maxRows?: number | null): string | null {
        if (!client?.timelineModelJson) return null
        try {
            return client.timelineModelJson(sessionId, maxRows ?? null) ?? null
        } catch {
            return null
        }
    }

    drop(sessionId: string): void {
        const consumer = this.presenters.get(sessionId)
        if (!consumer) return
        this.presenters.delete(sessionId)
        consumer.dispose()
    }

    disposeAll(): void {
        for (const consumer of this.presenters.values()) consumer.dispose()
        this.presenters.clear()
    }
}
