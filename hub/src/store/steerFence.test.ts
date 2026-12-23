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

it('answers a request that changes nothing with "done" while every row is already in the state asked for', () => {
    const store = new Store(':memory:')
    try {
        // 2026-12-22: a steer launcher asked to put a row back that had never been moved — its first request never left
        // a dropped line — and the hub answered `false`, because no row changed. The launcher read a refusal, and
        // recorded one: a mark of "outcome unknown" on a row nobody had touched, which then refused every replay of it.
        const id = store.sessions.getOrCreateSession('steered', {flavor:'claude'}, null,'default').id
        store.messages.addMessage(id,{role:'user',content:{type:'text',text:'steer'}},'waiting')
        expect(store.recordSteerDeliveryState(id,['waiting'],'dispatching','default')).toBe(true)
        // Asked for the state it is already in: done, not refused.
        expect(store.recordSteerDeliveryState(id,['waiting'],'dispatching','default')).toBe(true)
        expect(store.recordSteerDeliveryState(id,['waiting'],'queued','default')).toBe(true)
        expect(store.recordSteerDeliveryState(id,['waiting'],'queued','default')).toBe(true)
        expect(store.messages.lookupQueuedMessage(id,'waiting').status).toBe('queued')
        // A row the request cannot put there is still a refusal: one that is consumed, or one that does not exist.
        store.messages.markMessagesInvoked(id,['waiting'],Date.now())
        expect(store.recordSteerDeliveryState(id,['waiting'],'queued','default')).toBe(false)
        store.messages.addMessage(id,{role:'user',content:{type:'text',text:'other'}},'other')
        expect(store.recordSteerDeliveryState(id,['other','missing'],'queued','default')).toBe(false)
    } finally { store.close() }
})
