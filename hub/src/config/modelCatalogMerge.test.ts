import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ModelCatalog } from '@berry/protocol/modelCatalog'
import { canonicalGatewayId, keyHoldersOf, mergeCollectedSetup, readModelCatalog, type MachineReport } from './modelCatalog'
import { __resetSettingsReadCacheForTests, getSettingsFile } from './settings'

/**
 * One gateway is one gateway however its address is spelled; a gateway on a
 * machine's own loopback address is that machine's, and two machines with a
 * gateway on the same loopback address have two gateways. A catalog stored by
 * an earlier version, merged by the string of the address, is put right when
 * it is read.
 */

const claudeOn = (baseUrl: string, model = 'm'): MachineReport => ({
    claude: { status: 'managed', baseUrl, authEnvName: 'ANTHROPIC_AUTH_TOKEN', hasKey: true, seats: { ANTHROPIC_MODEL: model } },
})

describe('gateways by address', () => {
    it('one address spelled five ways is one gateway', () => {
        const spellings = ['https://gw.example.com', 'https://gw.example.com/', 'https://GW.example.com', 'https://gw.example.com:443', 'http://localhost:8787', 'http://127.0.0.1:8787/']
        let catalog: ModelCatalog | null = null
        spellings.forEach((baseUrl, index) => {
            catalog = mergeCollectedSetup(catalog, `m${index}`, `machine-${index}`, claudeOn(baseUrl), index + 1, { readWith: 3 })
        })
        const remote = catalog!.sources.filter((source) => !source.machineId)
        const local = catalog!.sources.filter((source) => source.machineId)
        // The four spellings of the remote address are one gateway; the two of the loopback address are one gateway
        // on each machine that reported them (they were two machines here).
        expect(remote.map((source) => source.baseUrl)).toEqual(['https://gw.example.com'])
        // Each keeps the address as its machine wrote it (plans name it by that); they are told apart by the normalized form.
        expect(local.map((source) => [source.baseUrl, source.machineId])).toEqual([['http://localhost:8787', 'm4'], ['http://127.0.0.1:8787', 'm5']])
        expect(remote[0]!.name).toBe('machine-0的网关')
    })

    it('a gateway on a loopback address belongs to the machine that reported it: two machines, the same address, two gateways', () => {
        let two: ModelCatalog | null = mergeCollectedSetup(null, 'home', 'Home', claudeOn('http://127.0.0.1:3000', 'home-model'), 1, { readWith: 3 })
        two = mergeCollectedSetup(two, 'work', 'Work', claudeOn('http://localhost:3000', 'work-model'), 2, { readWith: 3 })
        expect(two.sources).toHaveLength(2)
        expect(two.sources.map((source) => [source.machineId, keyHoldersOf(two!, source.id, 'claude')])).toEqual([['home', ['home']], ['work', ['work']]])
        expect(two.models.map((row) => [row.model, row.sourceId])).toEqual([['home-model', two.sources[0]!.id], ['work-model', two.sources[1]!.id]])
        // Read again, spelled the other way: still its own gateway.
        const again = mergeCollectedSetup(two, 'work', 'Work', claudeOn('http://127.0.0.1:3000/', 'work-model'), 3, { readWith: 3 })
        expect(again.sources.map((source) => source.id)).toEqual(two.sources.map((source) => source.id))
    })

    it('names the hub gives itself never collide', () => {
        let catalog: ModelCatalog | null = null
        // Three machines with one display name, each with a gateway on its own loopback address.
        ;['m1', 'm2', 'm3'].forEach((machineId, index) => {
            catalog = mergeCollectedSetup(catalog, machineId, 'Mac', claudeOn(`http://127.0.0.1:${3000 + index}`), index + 1, { readWith: 3 })
        })
        expect(catalog!.sources.map((source) => source.name)).toEqual(['Mac的网关', '127.0.0.1', '127.0.0.1 (2)'])
    })
})

describe('a catalog stored by an earlier version, read now', () => {
    const dirs: string[] = []
    /** What the service's load reads: the parse of a settings file, by the same function. */
    const read = (settings: Record<string, unknown>): ModelCatalog | null => {
        const module = require('./modelCatalog') as typeof import('./modelCatalog')
        return module.readModelCatalogFromSettings(settings as never)
    }
    it('merges the spellings of one address, keeping the ticks and the name the owner gave', () => {
        const catalog: ModelCatalog = {
            revision: 7, updatedAt: 1,
            sources: [
                { id: 'src_aaaaaaaa', name: 'My gateway', baseUrl: 'https://gw.example.com', claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false }, discoveredAt: null },
                { id: 'src_bbbbbbbb', name: 'gw.example.com', baseUrl: 'https://GW.example.com/', claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: true }, discoveredAt: null },
            ],
            models: [
                { id: 'm_00000001', sourceId: 'src_aaaaaaaa', model: 'big', agents: ['claude'], shownInPicker: true, tickChosen: true, origin: 'machine', name: 'Big' },
                { id: 'm_00000002', sourceId: 'src_bbbbbbbb', model: 'big', agents: ['claude'], shownInPicker: false, tickChosen: true, origin: 'machine' },
                { id: 'm_00000003', sourceId: 'src_bbbbbbbb', model: 'small', agents: ['claude'], shownInPicker: true, origin: 'machine' },
            ],
            machines: { 'm-old': { name: 'Old', collectedAt: 1 } },
        }
        const merged = read({ modelCatalog: catalog })!
        expect(merged.sources).toHaveLength(1)
        expect(merged.sources[0]).toMatchObject({ baseUrl: 'https://gw.example.com' })
        // The owner's name is kept; the spelling of the address is not a name.
        expect(merged.sources[0]!.name).toBe('My gateway')
        expect(merged.models.map((row) => [row.model, row.shownInPicker, row.tickChosen, row.name])).toEqual([
            ['big', true, true, 'Big'],
            ['small', true, undefined, undefined],
        ])
    })

    it('splits a loopback gateway two machines were merged into, one for each', () => {
        const catalog: ModelCatalog = {
            revision: 7, updatedAt: 1,
            sources: [{ id: 'src_aaaaaaaa', name: 'Home的网关', baseUrl: 'http://127.0.0.1:3000', claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false }, discoveredAt: null }],
            models: [
                { id: 'm_00000001', sourceId: 'src_aaaaaaaa', model: 'home-model', agents: ['claude'], shownInPicker: true, origin: 'machine' },
                { id: 'm_00000002', sourceId: 'src_aaaaaaaa', model: 'work-model', agents: ['claude'], shownInPicker: true, origin: 'machine' },
            ],
            machines: {
                home: { name: 'Home', collectedAt: 1, claude: { status: 'managed', ownSourceId: 'src_aaaaaaaa', seats: { ANTHROPIC_MODEL: 'home-model' } } },
                work: { name: 'Work', collectedAt: 1, claude: { status: 'managed', ownSourceId: 'src_aaaaaaaa', seats: { ANTHROPIC_MODEL: 'work-model' } } },
            },
        }
        const split = read({ modelCatalog: catalog })!
        expect(split.sources).toHaveLength(2)
        expect(split.sources.map((source) => [source.machineId, source.name])).toEqual([['home', 'Home的网关'], ['work', 'Work的网关']])
        expect(keyHoldersOf(split, split.sources[0]!.id, 'claude')).toEqual(['home'])
        expect(keyHoldersOf(split, split.sources[1]!.id, 'claude')).toEqual(['work'])
        const ofHome = split.sources[0]!.id
        expect(split.models.map((row) => [row.model, row.sourceId === ofHome, row.shownInPicker]).sort()).toEqual([['home-model', true, true], ['work-model', false, true], ['work-model', true, false]])
        // Read again: the same ids — the split does not depend on when it is read.
        const again = read({ modelCatalog: split })!
        expect(again.sources.map((source) => [source.id, source.machineId])).toEqual(split.sources.map((source) => [source.id, source.machineId]))
        // No alias for the id the second machine's gateway was split off: that id is the first machine's gateway still.
        expect(split.sources.every((source) => source.formerIds === undefined)).toBe(true)
    })

    it('keeps the id each spelling was merged away under as a former id of the gateway it became part of, and names the gateway such an id stands for', () => {
        const catalog: ModelCatalog = {
            revision: 7, updatedAt: 1,
            sources: [
                { id: 'src_aaaaaaaa', name: 'My gateway', baseUrl: 'https://gw.example.com', claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false }, discoveredAt: null },
                { id: 'src_bbbbbbbb', name: 'gw.example.com', baseUrl: 'https://GW.example.com/', claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: true }, discoveredAt: null },
                { id: 'src_cccccccc', name: 'gw.example.com (2)', baseUrl: 'https://gw.example.com:443', claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false }, discoveredAt: null },
                { id: 'src_dddddddd', name: 'Other', baseUrl: 'https://other.example.com', claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false }, discoveredAt: null, formerIds: ['src_eeeeeeee'] },
            ],
            models: [], machines: {},
        }
        const merged = read({ modelCatalog: catalog })!
        expect(merged.sources.map((source) => source.id)).toEqual(['src_aaaaaaaa', 'src_dddddddd'])
        // The ids merged into the first gateway, in the order they went; a gateway nothing was merged into keeps what it had.
        expect(merged.sources[0]!.formerIds).toEqual(['src_bbbbbbbb', 'src_cccccccc'])
        expect(merged.sources[1]!.formerIds).toEqual(['src_eeeeeeee'])
        // What an id stands for: a former id is the gateway it became part of; anything else is itself.
        for (const former of ['src_bbbbbbbb', 'src_cccccccc']) expect(canonicalGatewayId(merged, former)).toBe('src_aaaaaaaa')
        expect(canonicalGatewayId(merged, 'src_aaaaaaaa')).toBe('src_aaaaaaaa')
        expect(canonicalGatewayId(merged, 'src_eeeeeeee')).toBe('src_dddddddd')
        expect(canonicalGatewayId(merged, 'src_dddddddd')).toBe('src_dddddddd')
        expect(canonicalGatewayId(merged, 'src_zzzzzzzz')).toBe('src_zzzzzzzz')
        // A catalog without former ids: every id is its own.
        const plain = mergeCollectedSetup(null, 'home', 'Home', claudeOn('https://home.example.com'), 1, { readWith: 3 })
        expect(canonicalGatewayId(plain, plain.sources[0]!.id)).toBe(plain.sources[0]!.id)
    })

    describe('a gateway no machine holds a key for any more', () => {
        const GW = 'https://llm-gateway.example.com/v1'
        /** Two machines as a real pair: the company one with dsh routes of its own, the home one managed. */
        const machines = (companyRouteSourceId: string): ModelCatalog['machines'] => ({
            company: {
                name: '公司', collectedAt: 5,
                claude: { status: 'managed', ownSourceId: 'src_8a1cdb8b', seats: { ANTHROPIC_MODEL: 'qwen4-max' } },
                dsh: { status: 'routes', ownSourceId: 'src_d4981a1a', defaultModelId: 'deepseek-v4-flash', ownRoutes: [{ routeId: 'gateway', displayName: 'gateway', sourceId: companyRouteSourceId, models: [{ id: 'gpt-6.2-sol' }, { id: 'gpt-6.2-astra' }] }] },
            },
            home: { name: '家里', collectedAt: 6, claude: { status: 'managed', ownSourceId: 'src_2a4de0c9', seats: { ANTHROPIC_MODEL: 'glm-5.4' } } },
        })
        /** The list as an upgrade left it: the company's route filed again under a new id, the old id still there with the owner's ticks. */
        const stranded = (): ModelCatalog => ({
            revision: 9, updatedAt: 1,
            sources: [
                { id: 'src_a8498be4', name: '模型网关-gpt', baseUrl: GW, discoveredAt: null, dsh: { protocol: 'openai-responses', routeName: 'gateway' } },
                { id: 'src_c12b178c', name: 'gateway', baseUrl: GW, discoveredAt: null, dsh: { protocol: 'openai-responses', routeName: 'gateway' }, dshRoute: 'gateway' },
                { id: 'src_8a1cdb8b', name: '公司的网关', baseUrl: 'https://gw.example.com', discoveredAt: null, claude: { authEnvName: 'ANTHROPIC_API_KEY', context1m: false }, dsh: {} },
                { id: 'src_69706024', name: 'gateway-copy-2', baseUrl: 'https://gw.example.com/', discoveredAt: null, dsh: {}, dshRoute: 'gateway-copy-2' },
                { id: 'src_d4981a1a', name: 'DeepSeek', baseUrl: 'https://api.deepseek.example.com/anthropic', discoveredAt: null, dsh: {} },
                { id: 'src_2a4de0c9', name: '家里的网关', baseUrl: 'https://home.example.com', discoveredAt: null, claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false }, formerIds: ['src_1a2b3c4d'] },
            ],
            models: [
                // Ticked by the owner on the old id; the new id lists the same model, never decided about.
                { id: 'm_00000001', sourceId: 'src_a8498be4', model: 'gpt-6.2-sol', agents: ['dsh'], shownInPicker: true, tickChosen: true, origin: 'machine', dshModel: { id: 'gpt-6.2-sol', name: 'Sol' } },
                { id: 'm_00000011', sourceId: 'src_c12b178c', model: 'gpt-6.2-sol', agents: ['dsh'], shownInPicker: false, origin: 'machine', dshModel: { id: 'gpt-6.2-sol', name: 'Sol' } },
                // Ticked on the old id, and the new id does not have it.
                { id: 'm_00000002', sourceId: 'src_a8498be4', model: 'gpt-6.1-sol', agents: ['dsh'], shownInPicker: true, tickChosen: true, origin: 'machine' },
                // Unticked by the owner on the old id, and in use on the new one (the route lists it).
                { id: 'm_00000003', sourceId: 'src_a8498be4', model: 'gpt-6.2-astra', agents: ['dsh'], shownInPicker: false, tickChosen: true, origin: 'machine' },
                // A bare listing on the old id: nobody showed it, nobody decided about it.
                { id: 'm_00000004', sourceId: 'src_a8498be4', model: 'gpt-6.0-sol', agents: ['dsh'], shownInPicker: false, origin: 'discovered' },
                // The claude gateway's dsh side: ticked on the old id, held by nobody; the new id is held through the machine's route.
                { id: 'm_00000005', sourceId: 'src_8a1cdb8b', model: 'qwen4-max', agents: ['claude', 'dsh'], shownInPicker: true, tickChosen: true, origin: 'machine' },
                { id: 'm_00000006', sourceId: 'src_8a1cdb8b', model: 'glm-5.4-glm', agents: ['dsh'], shownInPicker: true, tickChosen: true, origin: 'machine' },
                { id: 'm_00000007', sourceId: 'src_69706024', model: 'glm-5.4-glm', agents: ['dsh'], shownInPicker: false, origin: 'machine' },
            ],
            machines: { ...machines('src_c12b178c'), company: { ...machines('src_c12b178c').company!, dsh: { ...machines('src_c12b178c').company!.dsh!, ownRoutes: [
                { routeId: 'gateway', displayName: 'gateway', sourceId: 'src_c12b178c', models: [{ id: 'gpt-6.2-sol' }, { id: 'gpt-6.2-astra' }] },
                { routeId: 'gateway-copy-2', displayName: 'gateway-copy-2', sourceId: 'src_69706024', models: [{ id: 'glm-5.4-glm' }] },
            ] } } },
        })

        it('is not a group of its own: its models go to the gateways at the same address that are held, with the owner\'s ticks, and its id means the gateway that took them', () => {
            const settled = read({ modelCatalog: stranded() })!
            expect(settled.sources.map((source) => [source.id, source.dsh !== undefined, source.claude !== undefined])).toEqual([
                ['src_c12b178c', true, false], ['src_8a1cdb8b', false, true], ['src_69706024', true, false], ['src_d4981a1a', true, false], ['src_2a4de0c9', false, true],
            ])
            const gpt = settled.models.filter((row) => row.sourceId === 'src_c12b178c')
            // Ticked on the old id: ticked on the new one, and the row that is there keeps its definition and its id.
            expect(gpt.find((row) => row.model === 'gpt-6.2-sol')).toMatchObject({ id: 'm_00000011', shownInPicker: true, tickChosen: true, dshModel: { id: 'gpt-6.2-sol', name: 'Sol' } })
            // Ticked on the old id and not on the new one: carried, under an id derived from both.
            expect(gpt.find((row) => row.model === 'gpt-6.1-sol')).toMatchObject({ shownInPicker: true, tickChosen: true, origin: 'machine' })
            expect(gpt.find((row) => row.model === 'gpt-6.1-sol')!.id).not.toBe('m_00000002')
            // The owner unticked it: the new gateway's use of it does not tick it.
            expect(gpt.find((row) => row.model === 'gpt-6.2-astra')).toMatchObject({ shownInPicker: false, tickChosen: true })
            // A bare listing is not carried: the gateway that stands in lists its own.
            expect(gpt.some((row) => row.model === 'gpt-6.0-sol')).toBe(false)
            // What the old id means now, for dsh alone; its claude side is its own still.
            expect(settled.sources.find((source) => source.id === 'src_c12b178c')).toMatchObject({ dshFormerIds: ['src_a8498be4'] })
            expect(canonicalGatewayId(settled, 'src_a8498be4', 'dsh')).toBe('src_c12b178c')
            expect(canonicalGatewayId(settled, 'src_a8498be4')).toBe('src_c12b178c')
            // The claude gateway keeps its Claude side (held) and loses its dsh side (held by nobody) to the route's gateway.
            expect(settled.sources.find((source) => source.id === 'src_8a1cdb8b')).toMatchObject({ claude: { authEnvName: 'ANTHROPIC_API_KEY' } })
            expect(settled.sources.find((source) => source.id === 'src_69706024')).toMatchObject({ dshFormerIds: ['src_8a1cdb8b'] })
            expect(canonicalGatewayId(settled, 'src_8a1cdb8b', 'claude')).toBe('src_8a1cdb8b')
            expect(canonicalGatewayId(settled, 'src_8a1cdb8b', 'dsh')).toBe('src_69706024')
            expect(settled.models.find((row) => row.model === 'qwen4-max')).toMatchObject({ sourceId: 'src_8a1cdb8b', agents: ['claude'], shownInPicker: true, tickChosen: true })
            expect(settled.models.find((row) => row.model === 'glm-5.4-glm')).toMatchObject({ sourceId: 'src_69706024', shownInPicker: true, tickChosen: true })
            expect(settled.models.every((row) => row.sourceId !== 'src_a8498be4')).toBe(true)
            // Read again: the same, under the same ids.
            expect(read({ modelCatalog: settled })).toEqual(settled)
        })

        it('stays while no machine was read since it was stored and nothing else is at its address: a machine may hold its key again at its next read', () => {
            const catalog = stranded()
            for (const source of catalog.sources) if (source.id !== 'src_a8498be4') source.baseUrl = `https://${source.id}.example.com`
            const kept = read({ modelCatalog: catalog })!
            expect(kept.sources.some((source) => source.id === 'src_a8498be4')).toBe(true)
        })

        it("names the gateway the plain name again when what it was told apart from is gone", () => {
            const catalog = stranded()
            catalog.sources.find((source) => source.id === 'src_c12b178c')!.name = 'gateway (2)'
            // Another gateway of that name stays: the number stays too.
            const two = read({ modelCatalog: { ...structuredClone(catalog), sources: [...structuredClone(catalog.sources).filter((source) => source.id !== 'src_a8498be4'), { id: 'src_0a0b0c0d', name: 'gateway', baseUrl: 'https://other.example.com', discoveredAt: null, claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false } }] } })!
            expect(two.sources.find((source) => source.id === 'src_c12b178c')!.name).toBe('gateway (2)')
            expect(read({ modelCatalog: catalog })!.sources.find((source) => source.id === 'src_c12b178c')!.name).toBe('gateway')
        })
    })

    it("keeps the owner's untick when two spellings are merged: the other spelling having the model in use does not tick it", () => {
        const catalog: ModelCatalog = {
            revision: 3, updatedAt: 1,
            sources: [
                { id: 'src_aaaaaaaa', name: 'Home GW', baseUrl: 'https://gw.example.com', claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false }, discoveredAt: null },
                { id: 'src_bbbbbbbb', name: 'Work GW', baseUrl: 'https://GW.example.com/', claude: { authEnvName: 'ANTHROPIC_AUTH_TOKEN', context1m: false }, discoveredAt: null },
            ],
            models: [
                // The owner unticked x on the first spelling.
                { id: 'm_00000001', sourceId: 'src_aaaaaaaa', model: 'x', agents: ['claude'], shownInPicker: false, tickChosen: true, origin: 'machine' },
                // Work runs on x, filed under the other spelling.
                { id: 'm_00000002', sourceId: 'src_bbbbbbbb', model: 'x', agents: ['claude'], shownInPicker: true, origin: 'machine' },
            ],
            machines: {
                'm-home': { name: 'Home', collectedAt: 1, readWith: 3, claude: { status: 'managed', seats: { ANTHROPIC_MODEL: 'x' }, ownSourceId: 'src_aaaaaaaa' } },
                'm-work': { name: 'Work', collectedAt: 1, readWith: 3, claude: { status: 'managed', seats: { ANTHROPIC_MODEL: 'x' }, ownSourceId: 'src_bbbbbbbb' } },
            },
        }
        const merged = read({ modelCatalog: catalog })!
        const row = merged.models.find((model) => model.model === 'x')!
        expect(merged.models.filter((model) => model.model === 'x')).toHaveLength(1)
        expect(row).toMatchObject({ shownInPicker: false, tickChosen: true })
        // And a later read of a machine that runs on it does not tick it either: the tick is the owner's.
        const again = mergeCollectedSetup(merged, 'm-work', 'Work', claudeOn('https://gw.example.com', 'x'), 2, { readWith: 3 })
        expect(again.models.find((model) => model.model === 'x')).toMatchObject({ shownInPicker: false, tickChosen: true })
        // The other way round: ticked by the owner on one side, in use on the other: shown, as the owner decided.
        const ticked: ModelCatalog = { ...catalog, models: [{ ...catalog.models[0]!, shownInPicker: true }, { ...catalog.models[1]!, shownInPicker: false }] }
        expect(read({ modelCatalog: ticked })!.models.find((model) => model.model === 'x')).toMatchObject({ shownInPicker: true, tickChosen: true })
        // Neither side decided: in use on either is enough, as before.
        const undecided: ModelCatalog = { ...catalog, models: [{ ...catalog.models[0]!, tickChosen: undefined }, { ...catalog.models[1]!, shownInPicker: false }] }
        expect(read({ modelCatalog: undecided })!.models.find((model) => model.model === 'x')?.shownInPicker).toBe(false)
    })

})
