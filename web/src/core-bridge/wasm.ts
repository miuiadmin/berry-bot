/**
 * Berry Core (wasm) loader.
 *
 * The wasm artifact lives outside `web/` in the Rust workspace:
 * `rust/crates/berry-client-wasm/pkg/{berry_client_wasm.js, berry_client_wasm_bg.wasm}`.
 * Vite resolves the relative dynamic import + `new URL(..., import.meta.url)`
 * (the repo root is a bun/npm workspace, so dev-server fs.allow includes it);
 * `tsc` resolves the sibling `berry_client_wasm.d.ts`.
 *
 * Everything here is lazy and injectable: importing this module never fetches
 * or instantiates wasm. Unit tests pass `importModule` / `init` fakes (or use
 * the bridge's `loadCore` option) and never load the real binary.
 */

import { CoreBridgeError, errorMessage } from './transport'
import { registerWasmSemantics } from '@/lib/semantics'

/** Minimal `BerryCoreWasm` surface the bridge relies on (see pkg/*.d.ts). */
export interface CoreHandle {
    applyEventJson(event_json: string): string
    ingestHubFrameJson(frame_json: string): string
    applySnapshotJson?(session_id: string, snapshot_json: string): string
    applySnapshotStateJson(session_id: string, state_json: string): string
    /** W1.5 wasm export: atomic REST snapshot apply (optional; the bridge falls back to the step sequence). */
    applyRemoteSnapshotJson?(session_id: string, snapshot_json: string): string
    /** W1.5 wasm export: local optimistic user row, deduped by `local_id`. */
    appendLocalUserMessage?(session_id: string, text: string, local_id?: string | null): string
    /** W1.5 wasm export: connection state mirror + `connection` notification. */
    setConnectionJson?(connection_json: string): string
    resetSessionForResync(session_id: string, reason?: string | null): string
    handleSnapshotRequired?(session_id: string, reason: string): string
    sessionViewJson(session_id: string): string | undefined
    snapshotJson(): string
    setListener?(listener: ((kind: string, payloadJson: string) => void) | null): void
    clearListener?(): void
    free?(): void
}

export interface LoadedCore {
    core: CoreHandle
    protocolVersion: number
    apiVersion: number
    coreVersion: string
    dispose?: () => void
    source?: 'wasm' | 'injected'
}

/** Minimal `BerryClientWasm` surface the bridge relies on (see pkg/*.d.ts).
 *  The browser handle over the shared `berry_client_core::BerryClient`:
 *  REST (fetch), WebSocket, reconnect + heartbeat, subscriptions, snapshot
 *  sync, outbox and state all live in Rust; the bridge only adapts. */
export interface ClientHandle {
    setListener(listener: ((kind: string, payloadJson: string) => void) | null): void
    clearListener(): void
    free?(): void

    connectWsPersistent(): Promise<void>
    connectWsWithReconnect(): Promise<void>
    connectWs(): Promise<void>
    disconnectWs(): Promise<void>
    shutdown(): Promise<void>
    loadPersistedState(): Promise<boolean>
    savePersistedState(): Promise<void>

    openSession(sessionId: string, afterJson?: string | null): Promise<string>
    wsSubscribe(sessionId: string, afterJson?: string | null): Promise<string>
    wsUnsubscribe(sessionId: string): Promise<string>
    wsPing(): Promise<string>
    wsSendNotification(method: string, paramsJson: string): Promise<void>
    subscribeNamespace(namespace?: string | null): Promise<void>
    unsubscribeNamespace(): Promise<void>
    setVisibility(visible: boolean): Promise<void>

    listSessionsFiltered(queryJson: string): Promise<string>
    syncFromSnapshotOutcome(sessionId: string, limit?: number | null): Promise<string>
    sendPromptWith(
        sessionId: string,
        prompt: string,
        clientMessageId?: string | null,
        commandId?: string | null,
        attachmentsJson?: string | null
    ): Promise<string>
    cancel(sessionId: string, reason?: string | null): Promise<string>
    respondPermission(
        sessionId: string,
        requestId: string,
        optionId?: string | null,
        payloadJson?: string | null,
        commandId?: string | null
    ): Promise<string>
    respondQuestion(
        sessionId: string,
        requestId: string,
        answersJson?: string | null,
        commandId?: string | null
    ): Promise<string>
    retryPrompt(clientMessageId: string): Promise<string>
    retryOutbox(): Promise<string>

    sessionViewJsonSync(sessionId: string): string | null | undefined
    snapshotJsonSync(): string | null | undefined
    outboxJson(): string
    applyEventJson(eventJson: string): Promise<string>
}

/** Module constructor surface of `BerryClientWasm` (see pkg/*.d.ts). */
export interface WasmClientModule {
    default: (input?: { module_or_path?: unknown } | unknown) => Promise<unknown>
    BerryClientWasm: {
        new (configJson: string): ClientHandle
        withLocalStorage(configJson: string, prefix: string): ClientHandle
    }
    protocolVersion: () => number
    apiVersion: () => number
    coreVersion: () => string
}

export interface WasmCoreModule {
    default: (input?: { module_or_path?: unknown } | unknown) => Promise<unknown>
    BerryCoreWasm: new () => CoreHandle
    BerryClientWasm?: WasmClientModule['BerryClientWasm']
    protocolVersion: () => number
    apiVersion: () => number
    coreVersion: () => string
}

export interface LoadBerryCoreOptions {
    /** Override the module import (tests). */
    importModule?: () => Promise<WasmCoreModule>
    /** Override the wasm binary URL passed to `init` (defaults to the repo pkg). */
    wasmUrl?: string
    /** Override the wasm-bindgen `init` function (tests). */
    init?: (input: { module_or_path: unknown }) => Promise<unknown>
}

export const WASM_GLUE_RELATIVE_PATH = '../../../rust/crates/berry-client-wasm/pkg/berry_client_wasm.js'
export const WASM_BINARY_FILE_NAME = 'berry_client_wasm_bg.wasm'

/** Default module importer: dynamic import of the repo's wasm-bindgen glue. */
export async function importDefaultWasmModule(): Promise<WasmCoreModule> {
    const mod = await import('../../../rust/crates/berry-client-wasm/pkg/berry_client_wasm.js')
    return mod as unknown as WasmCoreModule
}

/** Default wasm binary URL (resolved by Vite via `new URL(..., import.meta.url)`). */
export function defaultWasmBinaryUrl(): string {
    return new URL('../../../rust/crates/berry-client-wasm/pkg/berry_client_wasm_bg.wasm', import.meta.url).href
}

/** Wrap an instantiated wasm-bindgen module into a `LoadedCore` handle. */
export function createWasmCoreHandle(mod: WasmCoreModule): LoadedCore {
    if (typeof mod.BerryCoreWasm !== 'function') {
        throw new CoreBridgeError('Berry Core wasm module is missing BerryCoreWasm', { code: 'wasm_init_failed' })
    }
    const core = new mod.BerryCoreWasm()
    let disposed = false
    return {
        core,
        protocolVersion: typeof mod.protocolVersion === 'function' ? mod.protocolVersion() : 0,
        apiVersion: typeof mod.apiVersion === 'function' ? mod.apiVersion() : 0,
        coreVersion: typeof mod.coreVersion === 'function' ? mod.coreVersion() : 'unknown',
        source: 'wasm',
        dispose() {
            if (disposed) return
            disposed = true
            try {
                core.clearListener?.()
            } catch {
                /* ignore */
            }
            try {
                core.free?.()
            } catch {
                /* ignore */
            }
        }
    }
}

export interface LoadedClientModule {
    module: WasmClientModule
    protocolVersion: number
    apiVersion: number
    coreVersion: string
}

export interface LoadBerryClientModuleOptions extends LoadBerryCoreOptions {
    importClientModule?: () => Promise<WasmClientModule>
}

/** Load the wasm module (init + shared semantics) for the full client binding. */
export async function loadBerryClientModule(
    options: LoadBerryClientModuleOptions = {}
): Promise<LoadedClientModule> {
    try {
        const mod = options.importClientModule
            ? await options.importClientModule()
            : ((await importDefaultWasmModule()) as unknown as WasmClientModule)
        const initFn = options.init ?? mod.default
        if (typeof initFn !== 'function') {
            throw new CoreBridgeError('Berry Core wasm module is missing the default init export', { code: 'wasm_init_failed' })
        }
        const wasmUrl = options.wasmUrl ?? defaultWasmBinaryUrl()
        await initFn({ module_or_path: wasmUrl })
        registerWasmSemantics(mod as unknown as WasmCoreModule)
        if (!mod.BerryClientWasm || typeof mod.BerryClientWasm.withLocalStorage !== 'function') {
            throw new CoreBridgeError('Berry Core wasm module is missing BerryClientWasm', { code: 'wasm_init_failed' })
        }
        return {
            module: mod,
            protocolVersion: typeof mod.protocolVersion === 'function' ? mod.protocolVersion() : 0,
            apiVersion: typeof mod.apiVersion === 'function' ? mod.apiVersion() : 0,
            coreVersion: typeof mod.coreVersion === 'function' ? mod.coreVersion() : 'unknown'
        }
    } catch (error) {
        if (error instanceof CoreBridgeError) throw error
        throw new CoreBridgeError(`Failed to load Berry Core wasm: ${errorMessage(error)}`, {
            code: 'wasm_init_failed',
            cause: error
        })
    }
}

/**
 * Load (once per call) the Berry Core wasm module and return a handle.
 * Callers are expected to keep a single handle / call this once.
 */
export async function loadBerryCore(options: LoadBerryCoreOptions = {}): Promise<LoadedCore> {
    try {
        const mod = options.importModule ? await options.importModule() : await importDefaultWasmModule()
        const initFn = options.init ?? mod.default
        if (typeof initFn !== 'function') {
            throw new CoreBridgeError('Berry Core wasm module is missing the default init export', { code: 'wasm_init_failed' })
        }
        const wasmUrl = options.wasmUrl ?? defaultWasmBinaryUrl()
        await initFn({ module_or_path: wasmUrl })
        // The pure shared semantics (K1-2): the shell asks these instead of
        // its own TS copies once the module is live.
        registerWasmSemantics(mod)
        return createWasmCoreHandle(mod)
    } catch (error) {
        if (error instanceof CoreBridgeError) throw error
        throw new CoreBridgeError(`Failed to load Berry Core wasm: ${errorMessage(error)}`, {
            code: 'wasm_init_failed',
            cause: error
        })
    }
}