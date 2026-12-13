import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'

describe('the sync engine\'s five-second tick', () => {
    beforeEach(() => jest.useFakeTimers())
    afterEach(() => jest.useRealTimers())

    it('a lock error in it is let go of instead of ending the hub, the gate holds until the database answers, and the next tick runs', () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            const tick = spyOn(engine as unknown as { expireInactive: () => void }, 'expireInactive').mockImplementation(() => {
                throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
            })
            // Before the gate: this throw, in a timer, was the hub's death.
            expect(() => jest.advanceTimersByTime(5_000)).not.toThrow()
            expect(tick).toHaveBeenCalledTimes(1)
            expect(store.writeGate.current).toBe('hesitating')
            // The gate asks again, and lets go.
            jest.advanceTimersByTime(25)
            expect(store.writeGate.current).toBe('open')
            tick.mockImplementation(() => undefined)
            jest.advanceTimersByTime(5_000)
            expect(tick).toHaveBeenCalledTimes(2)
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('an error in the tick that is not about a lock is still thrown, as it always was', () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            spyOn(engine as unknown as { expireInactive: () => void }, 'expireInactive').mockImplementation(() => { throw new TypeError('a bug') })
            expect(() => jest.advanceTimersByTime(5_000)).toThrow('a bug')
            expect(store.writeGate.current).toBe('open')
        } finally {
            engine.stop()
            store.close()
        }
    })
})
