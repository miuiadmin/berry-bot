import { describe, expect, it, vi } from 'vitest'
import { notifyTurnAborted, onTurnAborted } from './turnAbort'

describe('what the hub\'s "abort" means for the session\'s model proxy', () => {
    it('does what the wrapper registered, each time the hub asks for the turn to be aborted', () => {
        const stop = vi.fn()
        onTurnAborted(stop)
        notifyTurnAborted()
        notifyTurnAborted()
        expect(stop).toHaveBeenCalledTimes(2)
    })

    it('is nothing when the wrapper registered nothing — a session without a proxy', () => {
        onTurnAborted(null)
        expect(() => notifyTurnAborted()).not.toThrow()
    })

    it('never keeps the agent from being stopped: a proxy that throws is the proxy\'s problem', () => {
        onTurnAborted(() => { throw new Error('the proxy is gone') })
        expect(() => notifyTurnAborted()).not.toThrow()
        onTurnAborted(null)
    })
})
