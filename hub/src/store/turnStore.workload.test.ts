import { describe, expect, it } from 'bun:test'
import { Store } from './index'

function setup() {
    const store = new Store(':memory:')
    return { store }
}

describe('TurnStore conversation workload', () => {
    it('counts open turns and pending agent requests across namespaces', () => {
        const { store } = setup()
        try {
            const first = store.sessions.getOrCreateSession('tag-w1', { path: '/tmp/w1', host: 'mac' }, null, 'default')
            const second = store.sessions.getOrCreateSession('tag-w2', { path: '/tmp/w2', host: 'mac' }, null, 'default')
            store.turns.open(first.id, 'default', 1_000, 'hub_prompt')
            store.turns.open(second.id, 'default', 2_000, 'agent')
            store.turns.close(second.id, 2_500, 'idle')

            store.sessions.updateSessionAgentState(first.id, { requests: [{ tool: 'ask_user_question', createdAt: 1_500 }] }, 1, 'default')

            const workload = store.turns.conversationWorkload()
            expect(workload).toEqual({ openTurns: 1, pendingRequests: 1 })
            expect(store.turns.busySessionIds()).toEqual([first.id])
        } finally {
            store.close()
        }
    })

    it('says nothing is busy when every turn has ended and no agent waits', () => {
        const { store } = setup()
        try {
            const session = store.sessions.getOrCreateSession('tag-w3', { path: '/tmp/w3', host: 'mac' }, null, 'default')
            store.turns.open(session.id, 'default', 1_000, 'hub_prompt')
            store.turns.close(session.id, 2_000, 'idle')
            store.sessions.updateSessionAgentState(session.id, { requests: [] }, 1, 'default')

            expect(store.turns.conversationWorkload()).toEqual({ openTurns: 0, pendingRequests: 0 })
            expect(store.turns.busySessionIds()).toEqual([])
        } finally {
            store.close()
        }
    })
})
