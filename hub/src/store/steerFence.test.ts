import { it, expect } from 'bun:test'
import { Store } from './index'

it('holds a DSH cancel with unknown outcome through stale queue restore and immediate dispatch until explicit retry', () => {
    const store = new Store(':memory:')
    try {
        const {id} = store.sessions.getOrCreateSession('prior', {flavor:'dsh'}, null,'default')
        for (const local of ['unknown','other']) store.messages.addMessage(id, {role:'user',content:{type:'text',text:'test'}},local)
        store.messages.setMessagesDeliveryState(id,['unknown'],'indeterminate')
        expect(store.recordSteerDeliveryState(id,['unknown'],'queued','default')).toBe(false)
        expect(store.recordSteerDeliveryState(id,['other','unknown'],'dispatching','default')).toBe(false)
        expect(store.messages.lookupQueuedMessage(id,'unknown').status).toBe('indeterminate')
        expect(store.messages.lookupQueuedMessage(id,'other').status).toBe('queued')
        expect(store.messages.claimIndeterminateMessage(id,'unknown')).not.toBeNull()
        expect(store.recordSteerDeliveryState(id,['unknown'],'dispatching','default')).toBe(true)
        expect(store.recordSteerDeliveryState(id,['unknown'],'queued','default')).toBe(true)
        store.messages.markMessagesInvoked(id,['unknown'],Date.now())
        expect(store.recordSteerDeliveryState(id,['unknown'],'dispatching','default')).toBe(false)
    } finally { store.close() }
})
