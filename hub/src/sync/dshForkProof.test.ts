import { describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { Store } from '../store'
import type { StoredMessage } from '../store/types'
import { projectDshForkProof } from './dshForkProof'

const user = (text: string, extra = {}, meta = {}) => ({ role: 'user', content: { type: 'text', text, ...extra }, meta: { sentFrom: 'webapp', deliveryMode: 'queue', ...meta } })
const agent = (data: unknown) => ({ role: 'agent', content: { type: 'codex', data }, meta: { sentFrom: 'cli' } })
const answer = (message: string, extra = {}) => agent({ type: 'message', message, ...extra })
const ready = { role: 'agent', content: { type: 'event', id: 'ready', data: { type: 'ready' } } }
const call = (callId: string) => agent({ type: 'tool-call', name: 'fixture_tool', callId, input: {}, status: 'completed' })
const result = (callId: string) => agent({ type: 'tool-call-result', callId, output: 'fixture output', is_error: false })

function rows(...contents: unknown[]): StoredMessage[] {
    return contents.map((content, i) => ({
        content, seq: i + 1, id: `stored-${i}`, sessionId: 'dsh-test', localId: `local-${i}`,
        // Intentionally decreasing; the strict projection does not use these.
        createdAt: 1_000 - i, invokedAt: 1_000 - i, scheduledAt: null
    }))
}

function digest(domain: string, value: unknown): string {
    return createHash('sha256').update(JSON.stringify([`dsh-fork-${domain}-v1`, value])).digest('hex')
}

const history = () => rows(user('same user'), answer('first assistant'), ready, user('same user'), answer('second assistant'))

describe('Berry Bot historical DSH proof projection', () => {
    it('uses exact invoked user localId and copies only the before-prefix', () => {
        const messages = history()
        expect(projectDshForkProof(messages, 'local-3')).toEqual({
            turns: [
                { inputDigest: digest('input', 'same user'), outputDigest: digest('output', ['first assistant']), toolCallIds: [] },
                { inputDigest: digest('input', 'same user'), outputDigest: digest('output', ['second assistant']), toolCallIds: [] }
            ],
            keptTurnCount: 1,
            prefix: messages.slice(0, 3)
        })
        for (const anchor of ['local-0', 'local-1', 'stored-3', 'same user', 'missing', '']) {
            expect(() => projectDshForkProof(messages, anchor)).toThrow('No completed DSH turn')
        }
    })

    it('preserves exact text, separates text by tool calls, and ignores reasoning, usage and ready only', () => {
        const messages = rows(user('  first\r\n🐇  '), answer(' A'), agent({ type: 'reasoning', message: 'private', id: 'think-1' }),
            answer('B '), call('call-z'), call('call-a'), result('call-a'), result('call-z'), answer('done', { id: 'text-1', streamSnapshot: true }),
            agent({ type: 'token_count' }), ready, user('second'), answer('tail'))
        expect(projectDshForkProof(messages, 'local-11').turns[0]).toEqual({
            inputDigest: digest('input', '  first\r\n🐇  '), outputDigest: digest('output', [' AB ', '', 'done']), toolCallIds: ['call-z', 'call-a']
        })
    })

    it('excludes ordinary pending rows and rejects pending anchor or ambiguous delivery', () => {
        const messages = rows(user('first'), user('pending'), answer('first response'), user('second'), answer('second response'))
        messages[1]!.invokedAt = null
        expect(projectDshForkProof(messages, 'local-3').prefix.map(row => row.localId)).toEqual(['local-0', 'local-2'])
        expect(() => projectDshForkProof(messages, 'local-1')).toThrow()
        messages[1]!.deliveryState = 'indeterminate'
        expect(() => projectDshForkProof(messages, 'local-3')).toThrow()
    })

    it('rejects missing leading rows, gaps, time-reordered rows, and duplicate local IDs', () => {
        const messages = history()
        for (const partial of [messages.slice(1), messages.filter((_, index) => index !== 2), [messages[1]!, messages[0]!, ...messages.slice(2)]]) {
            expect(() => projectDshForkProof(partial, 'local-3')).toThrow('verifiable DSH turn shape')
        }
        messages[0]!.localId = messages[3]!.localId
        expect(() => projectDshForkProof(messages, 'local-3')).toThrow('verifiable DSH turn shape')
    })

    it('can prove a persisted fork child with a copied ready row and new ACP turns', () => {
        const store = new Store(':memory:')
        try {
            const source = store.sessions.getOrCreateSession('proof-source', { path: '/synthetic' }, null, 'default')
            const child = store.sessions.getOrCreateSession('proof-child', { path: '/synthetic' }, null, 'default')
            const turn = (sessionId: string, id: string, response: string) => {
                store.messages.addMessage(sessionId, user(id), id)
                store.messages.markMessagesInvoked(sessionId, [id], 1)
                store.messages.addMessage(sessionId, answer(response))
                store.messages.addMessage(sessionId, ready)
            }
            turn(source.id, 'root-kept', 'root answer')
            turn(source.id, 'root-excluded', 'excluded answer')
            const root = projectDshForkProof(store.messages.getAllMessages(source.id), 'root-excluded')
            store.messages.copyMessagesToSession(child.id, root.prefix)
            turn(child.id, 'child-kept', 'child answer')
            turn(child.id, 'child-excluded', 'excluded answer')
            const proof = projectDshForkProof(store.messages.getAllMessages(child.id), 'child-excluded')
            expect(proof.keptTurnCount).toBe(2)
            expect(proof.turns[0]).toEqual(root.turns[0]!)
            expect(proof.prefix.map(row => row.content)).toEqual([
                user('root-kept'), answer('root answer'), ready, user('child-kept'), answer('child answer'), ready
            ])
        } finally {
            store.close()
        }
    })

    it('does not copy the idle archive notice, but still rejects an interruption before a turn is ready', () => {
        const archive = { role: 'agent', content: { type: 'event', data: { type: 'message', message: 'Session aborted' } } }
        const complete = rows(user('first'), answer('first response'), ready, archive, user('second'), answer('second response'), ready, archive)
        const proof = projectDshForkProof(complete, 'local-4')
        expect(proof.turns).toHaveLength(2)
        expect(proof.prefix).toEqual(complete.slice(0, 3))
        expect(() => projectDshForkProof(rows(user('first'), answer('partial'), archive, user('second'), answer('later')), 'local-3'))
            .toThrow('verifiable DSH turn shape')
    })

    it('rejects unsupported shapes even when they occur beyond the selected prefix', () => {
        const messages = history()
        for (const changed of [
            user('same user', { attachments: [{ path: '/fiction' }] }),
            user('same user', {}, { translatedFrom: 'original' }),
            user('same user', {}, { deliveryMode: 'steer' }),
            user('same user', {}, { sentFrom: 'berry-system' })
        ]) {
            expect(() => projectDshForkProof([...messages.slice(0, 3), { ...messages[3]!, content: changed }, messages[4]!], 'local-3')).toThrow()
        }
        for (const changed of [answer('live', { live: true }), answer('head\n…[berry: truncated 2 chars]…\ntail'),
            answer('head\n…[berry: truncated 2 chars]…\ntail'),
            call('unfinished'), result('orphan'), agent({ type: 'generated-image' }), agent({ type: 'error' }),
            { role: 'agent', content: { type: 'event', data: { type: 'message', message: 'retrying' } } }]) {
            expect(() => projectDshForkProof([...messages.slice(0, 4), { ...messages[4]!, content: changed }], 'local-3')).toThrow()
        }
        expect(() => projectDshForkProof(messages.slice(0, 4), 'local-3')).toThrow()
        expect(() => projectDshForkProof(rows(user('first'), user('second'), answer('one batch reply')), 'local-1')).toThrow()
    })

    it('skips DSH ACP generated-image rows, profile-reload notices, and replayed duplicate tool-call-results', () => {
        const dshImage = agent({
            type: 'generated-image',
            imageId: 'img-1',
            fileName: 'shot.png',
            mimeType: 'image/webp',
            id: 'evt-1',
            source: { ingress: 'acp', flavor: 'dsh' }
        })
        const mcpMedia = agent({
            type: 'generated-image',
            imageId: 'img-2',
            fileName: 'clip.mp4',
            mimeType: 'video/mp4',
            id: 'evt-2',
            source: { ingress: 'mcp', toolName: 'display_media' }
        })
        const reload = { role: 'agent', content: { id: 'reload-1', type: 'event', data: { type: 'message', message: 'DSH profile changed; reloading the session…' } } }
        const callA = call('call_100#aaa')
        const resA = result('call_100#aaa')
        const replayedResA = result('call_100#bbb')
        const messages = rows(
            user('first'),
            callA,
            dshImage,
            mcpMedia,
            resA,
            answer('first done'),
            ready,
            user('second'),
            reload,
            replayedResA,
            answer('second done'),
            ready
        )
        const proof = projectDshForkProof(messages, 'local-7')
        expect(proof.anchorMode).toBeUndefined()
        expect(proof.turns).toEqual([
            { inputDigest: digest('input', 'first'), outputDigest: digest('output', ['', 'first done']), toolCallIds: ['call_100#aaa'] },
            { inputDigest: digest('input', 'second'), outputDigest: digest('output', ['second done']), toolCallIds: [] }
        ])
        expect(proof.prefix.map(row => row.localId)).toEqual(['local-0', 'local-1', 'local-2', 'local-3', 'local-4', 'local-5', 'local-6'])
    })

    it('projects a verified tail_suffix when allowTrimmedHead is set on a head-trimmed or pre-anchor-interrupted history', () => {
        const base = rows(
            result('pretrim-call#old'), // seq 4200: orphan tail of pruned turn
            user('pre-anchor interrupted'),
            call('call_1#x'),
            result('call_1#x'), // no final text before next user
            user('clean-1'),
            answer('clean-answer-1'),
            ready,
            user('clean-2'),
            answer('clean-answer-2'),
            ready
        ).map((row, idx) => ({ ...row, seq: 4200 + idx }))

        // Without allowTrimmedHead, trimmed head still fails closed.
        expect(() => projectDshForkProof(base, 'local-7')).toThrow('verifiable DSH turn shape')

        const proof = projectDshForkProof(base, 'local-7', { allowTrimmedHead: true })
        expect(proof.anchorMode).toBe('tail_suffix')
        expect(proof.keptTurnCount).toBe(1)
        expect(proof.turns).toEqual([
            { inputDigest: digest('input', 'clean-1'), outputDigest: digest('output', ['clean-answer-1']), toolCallIds: [] },
            { inputDigest: digest('input', 'clean-2'), outputDigest: digest('output', ['clean-answer-2']), toolCallIds: [] }
        ])
        expect(proof.prefix.map(row => row.localId)).toEqual(['local-4', 'local-5', 'local-6'])
        // Anchoring on the discarded pre-anchor interrupted turn still fails.
        expect(() => projectDshForkProof(base, 'local-4', { allowTrimmedHead: true })).toThrow('No completed DSH turn')
    })

    it('recovers a clean tail_suffix past pre-anchor truncated tool calls, Session aborted, and DSH connection-lost notices', () => {
        const eventMsg = (message: string) => ({ role: 'agent', content: { type: 'event', data: { type: 'message', message } } })
        const messages = rows(
            user('broken turn'),
            agent({ type: 'tool-call', callId: 'c1', name: 'read', input: 'x…[berry: truncated 999 chars]…' }),
            eventMsg('DSH connection lost; reconnecting…'),
            eventMsg('Session aborted'),
            ready,
            user('clean tail turn'),
            eventMsg('DSH connection lost; reconnecting…'),
            answer('clean answer'),
            ready,
            user('anchor prompt'),
            answer('anchor answer'),
        )
        const proof = projectDshForkProof(messages, 'local-9', { allowTrimmedHead: true })
        expect(proof.anchorMode).toBe('tail_suffix')
        expect(proof.keptTurnCount).toBe(1)
        expect(proof.prefix.map(row => row.seq)).toEqual([6, 8, 9])
    })

    it('resets pre-anchor suffix cleanly across a trimmed seq gap while failing closed on post-anchor gaps', () => {
        const messages = [
            { ...rows(user('older'))[0]!, seq: 4313, localId: 'local-4313' },
            // seq 4314 deleted/cancelled before anchor
            { ...rows(user('clean-1'))[0]!, seq: 4315, localId: 'local-4315' },
            { ...rows(answer('answer-1'))[0]!, seq: 4316, localId: 'local-4316' },
            { ...rows(ready)[0]!, seq: 4317, localId: 'local-4317' },
            { ...rows(user('anchor'))[0]!, seq: 4318, localId: 'local-4318' },
            { ...rows(answer('answer-2'))[0]!, seq: 4319, localId: 'local-4319' },
        ]
        const proof = projectDshForkProof(messages, 'local-4318', { allowTrimmedHead: true })
        expect(proof.anchorMode).toBe('tail_suffix')
        expect(proof.keptTurnCount).toBe(1)
        expect(proof.prefix.map(row => row.seq)).toEqual([4315, 4316, 4317])

        // A seq gap after the anchor still fails closed.
        const postAnchorGap = [
            ...messages.slice(0, -1),
            { ...rows(answer('answer-2'))[0]!, seq: 4320, localId: 'local-4320' },
        ]
        expect(() => projectDshForkProof(postAnchorGap, 'local-4318', { allowTrimmedHead: true })).toThrow('verifiable DSH turn shape')

        // Second-generation child forked from a pruned parent has rows starting at seq=1 with trimmedHead=true
        // and must still emit anchorMode: 'tail_suffix'.
        const childRows = rows(
            user('clean-1'),
            answer('answer-1'),
            ready,
            user('anchor'),
            answer('answer-2')
        )
        const childProof = projectDshForkProof(childRows, 'local-3', { allowTrimmedHead: true, trimmedHead: true })
        expect(childProof.anchorMode).toBe('tail_suffix')
    })
})
