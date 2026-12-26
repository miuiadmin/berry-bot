import { describe, expect, it, vi } from 'vitest'
import { CoreBridgeError } from './transport'
import {
    createWasmCoreHandle,
    defaultWasmBinaryUrl,
    loadBerryCore,
    WASM_BINARY_FILE_NAME,
    type CoreHandle,
    type WasmCoreModule
} from './wasm'

function createStubHandle(): CoreHandle & { freed: boolean; listenerCleared: boolean } {
    const handle = {
        freed: false,
        listenerCleared: false,
        applyEventJson: () => '[]',
        ingestHubFrameJson: () => '[]',
        applySnapshotStateJson: () => '[]',
        resetSessionForResync: () => '[]',
        sessionViewJson: () => undefined,
        snapshotJson: () => '{"connection":{"status":"disconnected"},"sessions":[]}',
        clearListener() {
            handle.listenerCleared = true
        },
        free() {
            handle.freed = true
        }
    }
    return handle
}

function createFakeModule(): { module: WasmCoreModule; core: CoreHandle & { freed: boolean }; init: ReturnType<typeof vi.fn> } {
    const core = createStubHandle()
    const init = vi.fn(async () => undefined)
    const BerryCoreWasm = function BerryCoreWasm(): CoreHandle {
        return core
    } as unknown as new () => CoreHandle
    const module: WasmCoreModule = {
        default: init,
        BerryCoreWasm,
        protocolVersion: () => 3,
        apiVersion: () => 4,
        coreVersion: () => '9.9.9'
    }
    return { module, core, init }
}

describe('wasm loader (injected fakes — never loads the real binary)', () => {
    it('points the default binary URL at the repo pkg wasm file', () => {
        const url = defaultWasmBinaryUrl()
        expect(url).toContain(WASM_BINARY_FILE_NAME)
    })

    it('loadBerryCore imports the module, calls init with the wasm URL and reports versions', async () => {
        const { module, init, core } = createFakeModule()
        const importModule = vi.fn(async () => module)
        const loaded = await loadBerryCore({ importModule, wasmUrl: 'https://cdn.test/berry_client_wasm_bg.wasm' })
        expect(importModule).toHaveBeenCalledTimes(1)
        expect(init).toHaveBeenCalledTimes(1)
        expect(init).toHaveBeenCalledWith({ module_or_path: 'https://cdn.test/berry_client_wasm_bg.wasm' })
        expect(loaded.core).toBe(core)
        expect(loaded.protocolVersion).toBe(3)
        expect(loaded.apiVersion).toBe(4)
        expect(loaded.coreVersion).toBe('9.9.9')
        expect(loaded.source).toBe('wasm')
        loaded.dispose?.()
        expect(core.freed).toBe(true)
        expect((core as unknown as { listenerCleared: boolean }).listenerCleared).toBe(true)
        // dispose is idempotent
        loaded.dispose?.()
    })

    it('supports an injected init function', async () => {
        const { module } = createFakeModule()
        const init = vi.fn(async () => undefined)
        await loadBerryCore({ importModule: async () => module, init, wasmUrl: 'blob:test' })
        expect(init).toHaveBeenCalledWith({ module_or_path: 'blob:test' })
    })

    it('wraps init/import failures into CoreBridgeError(wasm_init_failed)', async () => {
        await expect(loadBerryCore({ importModule: async () => { throw new Error('import boom') } })).rejects.toMatchObject({
            name: 'CoreBridgeError',
            code: 'wasm_init_failed'
        })
        const { module } = createFakeModule()
        const failingInit = vi.fn(async () => {
            throw new Error('instantiate boom')
        })
        await expect(loadBerryCore({ importModule: async () => module, init: failingInit, wasmUrl: 'x' })).rejects.toMatchObject({
            name: 'CoreBridgeError',
            code: 'wasm_init_failed'
        })
        const brokenModule: WasmCoreModule = {
            ...module,
            default: undefined as unknown as WasmCoreModule['default']
        }
        await expect(loadBerryCore({ importModule: async () => brokenModule, wasmUrl: 'x' })).rejects.toBeInstanceOf(CoreBridgeError)
    })

    it('createWasmCoreHandle rejects a module without BerryCoreWasm and tolerates optional methods', () => {
        expect(() => createWasmCoreHandle({
            default: async () => undefined,
            protocolVersion: () => 1,
            apiVersion: () => 1,
            coreVersion: () => 'x'
        } as unknown as WasmCoreModule)).toThrow(/BerryCoreWasm/)

        const core = createStubHandle()
        const BerryCoreWasm = function BerryCoreWasm(): CoreHandle {
            return core
        } as unknown as new () => CoreHandle
        const loaded = createWasmCoreHandle({
            default: async () => undefined,
            BerryCoreWasm,
            protocolVersion: () => 1,
            apiVersion: () => 2,
            coreVersion: () => 'v'
        })
        expect(loaded.protocolVersion).toBe(1)
        expect(loaded.apiVersion).toBe(2)
        expect(loaded.coreVersion).toBe('v')
        loaded.dispose?.()
        expect(core.freed).toBe(true)
    })
})