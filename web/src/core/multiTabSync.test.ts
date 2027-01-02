import { describe, expect, it } from 'vitest'
import { idbDelete, idbGet, idbSet, MultiTabCoordinator } from './multiTabSync'

describe('multiTabSync (WB-P7)', () => {
    it('elects a leader gracefully when Web Locks is unavailable and cleans up on close', async () => {
        const coord = new MultiTabCoordinator('tab-a')
        expect(coord.isLeader()).toBe(false)
        const elected = await coord.acquireLeadership()
        expect(elected).toBe(true)
        expect(coord.isLeader()).toBe(true)
        coord.close()
        expect(coord.isLeader()).toBe(false)
    })

    it('falls back safely when indexedDB is absent in unit environments', async () => {
        expect(await idbGet('cursor:s1')).toBeNull()
        expect(await idbSet('cursor:s1', '42')).toBe(false)
        expect(await idbDelete('cursor:s1')).toBe(false)
    })
})
