/**
 * Berry Core (wasm) loader (`BerryClientWasm` single entry point).
 *
 * The wasm artifact lives outside `web/` in the Rust workspace:
 * `rust/crates/berry-client-wasm/pkg/{berry_client_wasm.js, berry_client_wasm_bg.wasm}`.
 * Vite resolves the relative dynamic import + `new URL(..., import.meta.url)`
 * (the repo root is a bun/npm workspace, so dev-server fs.allow includes it);
 * `tsc` resolves the sibling `berry_client_wasm.d.ts`.
 *
 * Everything here is lazy and injectable: importing this module never fetches
 * or instantiates wasm. Unit tests pass `importClientModule` / `init` fakes
 * and never load the real binary.
 */

import { CoreBridgeError, errorMessage } from './transport'
import { registerWasmSemantics } from '@/lib/semantics'

/** Minimal `BerryClientWasm` surface the bridge relies on (see pkg/*.d.ts).
 *  The browser handle over the shared `berry_client_core::BerryClient`:
 *  REST (fetch), WebSocket, reconnect + heartbeat, subscriptions, snapshot
 *  sync, outbox and state all live in Rust; the bridge only adapts. */
export interface ClientHandle {
    setListener(listener: ((kind: string, payloadJson: string) => void) | null): void
    clearListener(): void
    free?(): void

    connectWsPersistent(): Promise<void>
    disconnectWs(): Promise<void>
    shutdown(): Promise<void>

    openSession(sessionId: string, afterJson?: string | null): Promise<string>
    wsUnsubscribe(sessionId: string): Promise<string>
    wsPing(): Promise<string>
    subscribeNamespace(namespace?: string | null): Promise<void>
    unsubscribeNamespace(): Promise<void>
    setVisibility(visible: boolean): Promise<void>

    listSessionsFiltered(queryJson: string): Promise<string>
    syncFromSnapshotOutcome(sessionId: string, limit?: number | null): Promise<string>
    /** Fetch `GET /snapshot?light=1` (bounded state header); absent on older/fake clients. */
    syncFromSnapshotLightOutcome?(sessionId: string): Promise<string>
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

    sessionViewJsonSync(sessionId: string): string | null | undefined
    snapshotJsonSync(): string | null | undefined

    // W1-07 presenters (optional: older wasm builds / test doubles omit them)
    timelineModelJson?(sessionId: string, maxRows?: number | null): string | null | undefined
    interactionJson?(sessionId: string): string | null | undefined
    composerJson?(sessionId: string, modelsJson?: string | null, capabilitiesJson?: string | null): string | null | undefined
    draftsOutboxJson?(sessionId: string, draftsJson?: string | null, outboxJson?: string | null, now?: number | null): string | null | undefined
    turnViewJson?(sessionId: string, now?: number | null): string | null | undefined
}

/** Stateful incremental `TimelinePresenterWasm` handle (W1-07). */
export interface TimelinePresenterHandle {
    apply(changesJson: string): string
    snapshotJson(): string
    rowsJson(): string
    free?(): void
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
    // W1-07 presenter exports (optional on older/fake modules)
    TimelinePresenterWasm?: new (
        client: ClientHandle,
        sessionId: string,
        maxRows?: number | null
    ) => TimelinePresenterHandle
    presenterContractVersion?: () => number
    sidebarViewJson?: (rowsJson: string, paramsJson?: string | null) => string
    pushRouteJson?: (url: string, sessionId?: string | null, requestId?: string | null) => string
}

export const WASM_GLUE_RELATIVE_PATH = '../../../rust/crates/berry-client-wasm/pkg/berry_client_wasm.js'
export const WASM_BINARY_FILE_NAME = 'berry_client_wasm_bg.wasm'

/** Default module importer: dynamic import of the repo's wasm-bindgen glue. */
export async function importDefaultWasmModule(): Promise<WasmClientModule> {
    const mod = await import('../../../rust/crates/berry-client-wasm/pkg/berry_client_wasm.js')
    return mod as unknown as WasmClientModule
}

/** Default wasm binary URL (resolved by Vite via `new URL(..., import.meta.url)`). */
export function defaultWasmBinaryUrl(): string {
    return new URL('../../../rust/crates/berry-client-wasm/pkg/berry_client_wasm_bg.wasm', import.meta.url).href
}

export interface LoadedClientModule {
    module: WasmClientModule
    protocolVersion: number
    apiVersion: number
    coreVersion: string
}

export interface LoadBerryClientModuleOptions {
    /** Override the module import (tests). */
    importClientModule?: () => Promise<WasmClientModule>
    /** Override the wasm binary URL passed to `init` (defaults to the repo pkg). */
    wasmUrl?: string
    /** Override the wasm-bindgen `init` function (tests). */
    init?: (input: { module_or_path: unknown }) => Promise<unknown>
}

/** Load the wasm module (init + shared semantics) for the full client binding. */
export async function loadBerryClientModule(
    options: LoadBerryClientModuleOptions = {}
): Promise<LoadedClientModule> {
    try {
        const mod = options.importClientModule
            ? await options.importClientModule()
            : await importDefaultWasmModule()
        const initFn = options.init ?? mod.default
        if (typeof initFn !== 'function') {
            throw new CoreBridgeError('Berry Core wasm module is missing the default init export', { code: 'wasm_init_failed' })
        }
        const wasmUrl = options.wasmUrl ?? defaultWasmBinaryUrl()
        await initFn({ module_or_path: wasmUrl })
        registerWasmSemantics(mod)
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
