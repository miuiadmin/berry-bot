import { describe, expect, it, vi } from 'vitest'
import { createTimelinePresenterConsumer, presenterContractVersion } from './presenter'
import type { ClientHandle, TimelinePresenterHandle, WasmClientModule } from './wasm'

function fakeHandle(): TimelinePresenterHandle & { freed: boolean } {
    const rows = [{ rowKey: 'stream:st1', kind: 'assistant_message', text: 'Hello' }]
    return {
        freed: false,
        apply(changesJson: string) {
            const changes = JSON.parse(changesJson) as Array<{ type: string }>
            return JSON.stringify({
                sessionId: 's1',
                epoch: 1,
                headSeq: changes.length,
                ops: changes.map((change, index) => ({ op: 'upsert_item', index, type: change.type }))
            })
        },
        snapshotJson() {
            return JSON.stringify({ sessionId: 's1', epoch: 1, headSeq: 2, rows })
        },
        rowsJson() {
            return JSON.stringify(rows)
        },
        free() {
            this.freed = true
        }
    }
}

describe('W1-07 TimelinePresenterWasm consumption', () => {
    it('parses incremental TimelinePatch, snapshot and rows from the wasm presenter', () => {
        const handle = fakeHandle()
        const module = {
            TimelinePresenterWasm: vi.fn(function () { return handle })
        } as unknown as Pick<WasmClientModule, 'TimelinePresenterWasm'>
        const consumer = createTimelinePresenterConsumer(module, {} as ClientHandle, 's1', 50)
        expect(consumer).not.toBeNull()
        expect(module.TimelinePresenterWasm).toHaveBeenCalledWith({}, 's1', 50)

        const patch = consumer!.applyChanges([{ type: 'stream_delta' }, { type: 'tool_updated' }])
        expect(patch).toMatchObject({ sessionId: 's1', headSeq: 2 })
        expect(patch?.ops.map((op) => op.op)).toEqual(['upsert_item', 'upsert_item'])
        expect(consumer!.lastPatch()).toEqual(patch)

        const patchFromJson = consumer!.applyChanges(JSON.stringify([{ type: 'usage_changed' }]))
        expect(patchFromJson?.headSeq).toBe(1)

        expect(consumer!.snapshot()).toMatchObject({ sessionId: 's1', headSeq: 2 })
        expect(consumer!.rows()).toEqual([{ rowKey: 'stream:st1', kind: 'assistant_message', text: 'Hello' }])

        consumer!.dispose()
        expect(handle.freed).toBe(true)
        expect(consumer!.applyChanges([{ type: 'x' }])).toBeNull()
        expect(consumer!.rows()).toEqual([])
    })

    it('returns null when the wasm module or client lacks the presenter, and survives bad JSON', () => {
        expect(createTimelinePresenterConsumer(null, {} as ClientHandle, 's1')).toBeNull()
        expect(createTimelinePresenterConsumer({}, null, 's1')).toBeNull()
        expect(createTimelinePresenterConsumer({
            TimelinePresenterWasm: function () { throw new Error('unknown session') }
        } as unknown as Pick<WasmClientModule, 'TimelinePresenterWasm'>, {} as ClientHandle, 'missing')).toBeNull()

        const broken: TimelinePresenterHandle = {
            apply: () => 'not json',
            snapshotJson: () => { throw new Error('broken') },
            rowsJson: () => '[]'
        }
        const consumer = createTimelinePresenterConsumer({
            TimelinePresenterWasm: function () { return broken }
        } as unknown as Pick<WasmClientModule, 'TimelinePresenterWasm'>, {} as ClientHandle, 's1')
        expect(consumer).not.toBeNull()
        expect(consumer!.applyChanges([])).toBeNull()
        expect(consumer!.snapshot()).toBeNull()
        expect(consumer!.rows()).toEqual([])
    })

    it('reads the presenter contract version when exposed', () => {
        expect(presenterContractVersion({ presenterContractVersion: () => 3 })).toBe(3)
        expect(presenterContractVersion({})).toBeNull()
        expect(presenterContractVersion({ presenterContractVersion: () => { throw new Error('no') } })).toBeNull()
    })
})
