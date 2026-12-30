import { describe, expect, it, vi } from 'vitest'
import { CoreBridgeError } from './transport'
import {
    WASM_BINARY_FILE_NAME,
    WASM_GLUE_RELATIVE_PATH,
    defaultWasmBinaryUrl,
    loadBerryClientModule,
    type ClientHandle,
    type WasmClientModule
} from './wasm'

function createFakeClientModule(): { module: WasmClientModule; init: ReturnType<typeof vi.fn> } {
    const init = vi.fn(async () => ({}))
    const BerryClientWasm = {
        withLocalStorage: vi.fn(() => ({}) as ClientHandle)
    } as unknown as WasmClientModule['BerryClientWasm']
    const module: WasmClientModule = {
        default: init,
        BerryClientWasm,
        protocolVersion: () => 7,
        apiVersion: () => 1,
        coreVersion: () => '0.2.87'
    }
    return { module, init }
}

describe('wasm loader', () => {
    it('exports default paths without eagerly loading wasm', () => {
        expect(WASM_BINARY_FILE_NAME).toBe('berry_client_wasm_bg.wasm')
        expect(WASM_GLUE_RELATIVE_PATH).toContain('berry_client_wasm.js')
        expect(defaultWasmBinaryUrl()).toContain('berry_client_wasm_bg.wasm')
    })

    it('loadBerryClientModule imports the module, calls init with the wasm URL and reports versions', async () => {
        const { module, init } = createFakeClientModule()
        const importClientModule = vi.fn(async () => module)
        const loaded = await loadBerryClientModule({
            importClientModule,
            wasmUrl: 'https://cdn.test/berry_client_wasm_bg.wasm'
        })

        expect(importClientModule).toHaveBeenCalledTimes(1)
        expect(init).toHaveBeenCalledWith({ module_or_path: 'https://cdn.test/berry_client_wasm_bg.wasm' })
        expect(loaded.module).toBe(module)
        expect(loaded.protocolVersion).toBe(7)
        expect(loaded.apiVersion).toBe(1)
        expect(loaded.coreVersion).toBe('0.2.87')
    })

    it('loadBerryClientModule honours an explicit init override', async () => {
        const { module } = createFakeClientModule()
        const init = vi.fn(async () => ({}))
        await loadBerryClientModule({ importClientModule: async () => module, init, wasmUrl: 'blob:test' })
        expect(init).toHaveBeenCalledWith({ module_or_path: 'blob:test' })
    })

    it('wraps import and init failures as CoreBridgeError(wasm_init_failed)', async () => {
        await expect(
            loadBerryClientModule({
                importClientModule: async () => {
                    throw new Error('import boom')
                }
            })
        ).rejects.toMatchObject({
            name: 'CoreBridgeError',
            code: 'wasm_init_failed'
        })

        const { module } = createFakeClientModule()
        const failingInit = vi.fn(async () => {
            throw new Error('compile failed')
        })
        await expect(
            loadBerryClientModule({ importClientModule: async () => module, init: failingInit, wasmUrl: 'x' })
        ).rejects.toMatchObject({ code: 'wasm_init_failed' })

        const brokenModule: WasmClientModule = {
            ...module,
            default: undefined as unknown as WasmClientModule['default']
        }
        await expect(
            loadBerryClientModule({ importClientModule: async () => brokenModule, wasmUrl: 'x' })
        ).rejects.toBeInstanceOf(CoreBridgeError)
    })

    it('rejects a module without BerryClientWasm and tolerates missing version getters', async () => {
        const { module } = createFakeClientModule()
        await expect(
            loadBerryClientModule({
                importClientModule: async () => ({
                    ...module,
                    BerryClientWasm: undefined as unknown as WasmClientModule['BerryClientWasm']
                }),
                wasmUrl: 'x'
            })
        ).rejects.toThrow(/BerryClientWasm/)

        const loaded = await loadBerryClientModule({
            importClientModule: async () =>
                ({
                    default: async () => ({}),
                    BerryClientWasm: module.BerryClientWasm
                }) as unknown as WasmClientModule,
            wasmUrl: 'x'
        })
        expect(loaded.protocolVersion).toBe(0)
        expect(loaded.apiVersion).toBe(0)
        expect(loaded.coreVersion).toBe('unknown')
    })
})
