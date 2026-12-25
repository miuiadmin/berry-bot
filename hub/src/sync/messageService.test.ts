/**
 * MessageService.cancelQueuedMessage race scenario tests
 *
 * Race-A: CLI ack returns { removed: true }  → DB DELETE + status='cancelled'
 * Race-B: CLI ack returns { removed: false } → indeterminate + status='busy'
 * Race-C: CLI ack times out (2000 ms)        → indeterminate + status='busy'
 * Race-D (CLI offline): no CLI socket in room → immediate DELETE, message-cancelled emit, no ack call
 * Race-E (partial ack): broadcast ack receives err + [{ removed: true }] → DELETE + status='cancelled'
 */
import { describe, expect, it, setSystemTime } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_MESSAGE_PAYLOAD_TYPE, SESSION_TASK_MESSAGE_LOCAL_ID_PREFIX } from '@berry/protocol'
import { CANCEL_PROBE_DEFAULT_MS, CANCELLED_BEFORE_ARRIVAL_TTL_MS, MessageService } from './messageService'
import type { EventPublisher } from './eventPublisher'
import { JOB_WAKE_MESSAGE_LOCAL_ID_PREFIX } from './sessionJobWake'
import { Store } from '../store'
import type { Server } from 'socket.io'
import { SESSION_EXPORT_MESSAGE_LIMIT } from '@berry/protocol/sessionExport'
import type { Session, SyncEvent } from '@berry/protocol/types'

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function makeStore(): Store {
    return new Store(':memory:')
}

function makeSession(store: Store, tag: string) {
    return store.sessions.getOrCreateSession(tag, { path: `/tmp/${tag}` }, null, 'default')
}

function toProtocolSession(session: ReturnType<typeof makeSession>): Session {
    return {
        id: session.id,
        namespace: session.namespace,
        seq: session.seq,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        active: session.active,
        activeAt: session.activeAt ?? session.updatedAt,
        metadata: {
            path: `/tmp/${session.tag ?? session.id}`,
            host: 'localhost'
        },
        metadataVersion: session.metadataVersion,
        agentState: null,
        agentStateVersion: session.agentStateVersion,
        thinking: false,
        thinkingAt: session.updatedAt,
        model: session.model,
        modelReasoningEffort: session.modelReasoningEffort,
        effort: session.effort,
        serviceTier: session.serviceTier,
        permissionMode: 'default',
        collaborationMode: 'default'
    }
}

type AckCallback = (
    err: Error | null,
    responses: Array<{
        removed: boolean
        inFlight?: boolean
        indeterminate?: boolean
        consumed?: boolean
        accepted?: boolean
        socketId?: string
    }>
) => void

function makeIo(onEmit: (ack: AckCallback) => void, socketCount = 1): Server {
    const broadcastRoom = {
        timeout: (_ms: number) => ({
            emit: (_event: string, _data: unknown, callback: AckCallback) => {
                onEmit(callback)
            }
        }),
        emit: () => {}
    }

    // Pre-built set reused on every rooms.get() call (socketCount=0 → undefined)
    const socketSet = socketCount > 0
        ? new Set(Array.from({ length: socketCount }, (_, i) => `socket-${i}`))
        : undefined

    return {
        of: (_ns: string) => ({
            to: (_room: string) => broadcastRoom,
            adapter: { rooms: { get: (_roomName: string) => socketSet } }
        })
    } as unknown as Server
}

function makePublisher() {
    const events: SyncEvent[] = []
    return {
        emit: (event: SyncEvent) => { events.push(event) },
        events
    }
}

/**
 * A room whose cancel probe behaves like socket.io's: the ack is called once,
 * with the CLI's answer `answerAfterMs` after the request, or with the timeout
 * error when `timeout()`'s budget runs out first. The budgets asked for are
 * recorded in `timeouts`.
 */
function makeTimedIo(answerAfterMs: number, answer: (callback: AckCallback) => void, socketCount = 1) {
    const timeouts: number[] = []
    const socketSet = socketCount > 0 ? new Set(['socket-0']) : undefined
    const io = {
        of: (_ns: string) => ({
            to: (_room: string) => ({
                timeout: (ms: number) => {
                    timeouts.push(ms)
                    return {
                        emit: (_event: string, _data: unknown, callback: AckCallback) => {
                            const answerTimer = setTimeout(() => answer(callback), answerAfterMs)
                            setTimeout(() => {
                                clearTimeout(answerTimer)
                                callback(new Error('operation has timed out'), [])
                            }, ms)
                        }
                    }
                },
                emit: () => {}
            }),
            adapter: { rooms: { get: (_roomName: string) => socketSet } }
        })
    } as unknown as Server
    return { io, timeouts }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('MessageService goal status filtering', () => {
    it('does not discard or replay an uncertain shared input on a not-found cancellation ACK', async () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession('shared-unknown', { capabilities: { concurrentClients: true } }, null, 'default')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'possibly executing' } }, 'shared-q')
        store.messages.setMessagesDeliveryState(session.id, ['shared-q'], 'indeterminate')
        const service = new MessageService(store, makeIo(ack => ack(null, [{ removed: false }])), makePublisher() as unknown as EventPublisher)
        expect(await service.cancelQueuedMessage(session.id, 'shared-q')).toEqual({ status: 'busy', localId: 'shared-q' })
        expect(await service.retryIndeterminateMessage(session.id, 'shared-q')).toEqual({ status: 'retry-unavailable', localId: 'shared-q' })
        expect(store.messages.lookupQueuedMessage(session.id, 'shared-q').status).toBe('indeterminate')
    })
    it('does not discard a shared native queue when the worker is disconnected from the hub', async () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession('shared-offline', { capabilities: { concurrentClients: true } }, null, 'default')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'may be executing' } }, 'shared-q')
        const service = new MessageService(store, makeIo(() => { throw new Error('offline') }, 0), makePublisher() as unknown as EventPublisher)
        expect(await service.cancelQueuedMessage(session.id, 'shared-q')).toEqual({ status: 'busy', localId: 'shared-q' })
        expect(store.messages.lookupQueuedMessage(session.id, 'shared-q').status).toBe('indeterminate')
    })
    function redundantGoalStatusContent(message: string): unknown {
        return {
            role: 'agent',
            content: {
                id: `event-${message}`,
                type: 'event',
                data: { type: 'message', message }
            }
        }
    }

    it('hides stored redundant goal status events but keeps actionable goal messages', () => {
        const store = makeStore()
        const session = makeSession(store, 'goal-status-filter')

        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: '/goal ship it' } })
        store.messages.addMessage(session.id, redundantGoalStatusContent('Goal active · 8016 tokens'))
        store.messages.addMessage(session.id, redundantGoalStatusContent('Goal blocked'))
        store.messages.addMessage(session.id, redundantGoalStatusContent('Goal limited by usage · 8016 tokens'))
        store.messages.addMessage(session.id, redundantGoalStatusContent('No goal to clear'))

        const service = new MessageService(store, makeIo(() => {}), makePublisher() as any)
        const page = service.getMessagesPage(session.id, { limit: 10, before: null })

        expect(page.messages.map(message => message.content)).toEqual([
            { role: 'user', content: { type: 'text', text: '/goal ship it' } },
            redundantGoalStatusContent('No goal to clear')
        ])
    })

    it('exports chronological visible messages and omits queued user rows', () => {
        const store = makeStore()
        const session = makeSession(store, 'session-export-visible')

        const first = store.messages.addMessage(session.id, { role: 'user', content: 'Hello' })
        const queued = store.messages.addMessage(session.id, { role: 'user', content: 'Queued' }, 'local-queued')
        store.messages.addMessage(session.id, redundantGoalStatusContent('Goal active'))
        const hiddenSystem = store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'system', subtype: 'init', uuid: 'sys-init' }
            }
        })
        const second = store.messages.addMessage(session.id, { role: 'agent', content: 'Hi' })

        const service = new MessageService(store, makeIo(() => {}), makePublisher() as any)
        const result = service.getSessionExport(session.id, toProtocolSession(session))

        expect(result.type).toBe('success')
        if (result.type !== 'success') throw new Error('Expected success export')
        expect(result.payload.messages.map((message) => message.id)).toEqual([first.id, second.id])
        expect(result.payload.messages.some((message) => message.id === queued.id)).toBe(false)
        expect(result.payload.messages.some((message) => message.id === hiddenSystem.id)).toBe(false)
    })

    it('orders invoked scheduled messages by display time, not insertion seq', () => {
        const store = makeStore()
        const session = makeSession(store, 'session-export-scheduled-order')

        const scheduled = store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'Scheduled' } },
            'local-scheduled',
            Date.now() + 60_000
        )
        const normal = store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'Normal' } },
            'local-normal'
        )
        store.messages.markMessagesInvoked(session.id, ['local-normal'], 2_000)
        store.messages.markMessagesInvoked(session.id, ['local-scheduled'], 3_000)

        const service = new MessageService(store, makeIo(() => {}), makePublisher() as any)
        const result = service.getSessionExport(session.id, toProtocolSession(session))

        expect(result.type).toBe('success')
        if (result.type !== 'success') throw new Error('Expected success export')
        expect(result.payload.messages.map((message) => message.id)).toEqual([normal.id, scheduled.id])
    })

    it('warns above the recommended threshold and exports the full history after confirmation', () => {
        const sessionStore = makeStore()
        const session = makeSession(sessionStore, 'session-export-warning')
        const rows = Array.from({ length: SESSION_EXPORT_MESSAGE_LIMIT + 1 }, (_, index) => ({
            id: `message-${index}`,
            sessionId: session.id,
            content: { role: 'user', content: `Message ${index}` },
            createdAt: index + 1,
            seq: index + 1,
            localId: null,
            invokedAt: index + 1,
            scheduledAt: null
        })) as ReturnType<Store['messages']['getAllMessages']>
        const store = {
            messages: { getAllMessages: () => rows },
            scratchlist: { list: () => [] }
        } as unknown as Store

        const service = new MessageService(store, makeIo(() => {}), makePublisher() as any)
        const warning = service.getSessionExport(session.id, toProtocolSession(session))

        if (warning.type !== 'warning') throw new Error('Expected export warning')
        expect(typeof warning.estimatedBytes).toBe('number')
        expect(warning).toMatchObject({
            type: 'warning',
            count: SESSION_EXPORT_MESSAGE_LIMIT + 1,
            limit: SESSION_EXPORT_MESSAGE_LIMIT
        })

        const confirmed = service.getSessionExport(session.id, toProtocolSession(session), { force: true })
        expect(confirmed.type).toBe('success')
        if (confirmed.type !== 'success') throw new Error('Expected confirmed export')
        expect(confirmed.payload.messages).toHaveLength(SESSION_EXPORT_MESSAGE_LIMIT + 1)
    })

    it('includes scratchlist text and attachment metadata in chronological order (tiann/hapi#1235)', () => {
        const store = makeStore()
        const session = makeSession(store, 'session-export-scratchlist')

        store.messages.addMessage(session.id, { role: 'user', content: 'Hello' })
        const older = store.scratchlist.create(session.id, 'Park this idea', {
            entryId: 'entry-older',
            createdAt: 1_000,
            attachments: [{
                id: 'att-1',
                filename: 'note.png',
                mimeType: 'image/png',
                size: 42,
                path: 'berry-bot:scratchlist/att-1'
            }]
        })
        const newer = store.scratchlist.create(session.id, 'Follow up tomorrow', {
            entryId: 'entry-newer',
            createdAt: 2_000
        })
        expect(older.outcome).toBe('created')
        expect(newer.outcome).toBe('created')

        const service = new MessageService(store, makeIo(() => {}), makePublisher() as any)
        const result = service.getSessionExport(session.id, toProtocolSession(session))

        expect(result.type).toBe('success')
        if (result.type !== 'success') throw new Error('Expected success export')
        expect(result.payload.schemaVersion).toBe(2)
        expect(result.payload.scratchlist).toEqual([
            {
                entryId: 'entry-older',
                text: 'Park this idea',
                createdAt: 1_000,
                updatedAt: expect.any(Number),
                attachments: [{
                    id: 'att-1',
                    filename: 'note.png',
                    mimeType: 'image/png',
                    size: 42,
                    path: 'berry-bot:scratchlist/att-1'
                }]
            },
            {
                entryId: 'entry-newer',
                text: 'Follow up tomorrow',
                createdAt: 2_000,
                updatedAt: expect.any(Number),
                attachments: []
            }
        ])
    })

    it('emits an empty scratchlist array when the session has no notes', () => {
        const store = makeStore()
        const session = makeSession(store, 'session-export-no-scratchlist')

        const service = new MessageService(store, makeIo(() => {}), makePublisher() as any)
        const result = service.getSessionExport(session.id, toProtocolSession(session))

        expect(result.type).toBe('success')
        if (result.type !== 'success') throw new Error('Expected success export')
        expect(result.payload.scratchlist).toEqual([])
    })

    it('pages past hidden-only goal status rows', () => {
        const store = makeStore()
        const session = makeSession(store, 'goal-status-pagination')

        const user = store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: '/goal ship it' } })
        store.messages.addMessage(session.id, redundantGoalStatusContent('Goal active'))

        const service = new MessageService(store, makeIo(() => {}), makePublisher() as any)
        const latest = service.getMessagesPage(session.id, { limit: 1, before: null })

        expect(latest.messages).toHaveLength(1)
        expect(latest.messages[0]?.id).toBe(user.id)
        expect(latest.page.nextBeforeSeq).toBe(user.seq)
        expect(latest.page.hasMore).toBe(false)
    })

    it('pages past hidden-only goal status rows in position pagination', () => {
        const store = makeStore()
        const session = makeSession(store, 'goal-status-position-pagination')

        const user = store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: '/goal ship it' } })
        store.messages.addMessage(session.id, redundantGoalStatusContent('Goal active · 8016 tokens'))

        const service = new MessageService(store, makeIo(() => {}), makePublisher() as any)
        expect(service.getBackgroundTail(session.id, 1)).toBe('deferred')
        const latest = service.getMessagesPage(session.id, { limit: 1, before: null })

        expect(latest.messages).toHaveLength(1)
        expect(latest.messages[0]?.id).toBe(user.id)
        expect(latest.page.nextBeforeSeq).toBe(user.seq)
        expect(latest.page.hasMore).toBe(false)
    })
})

describe('MessageService message pagination', () => {
    function makeService(store: Store): MessageService {
        return new MessageService(store, makeIo(() => {}), makePublisher() as any)
    }

    it('returns the latest page with a composite cursor at send time', () => {
        const store = makeStore()
        const session = makeSession(store, 'page-first')
        const first = store.messages.addMessage(session.id, 'first', 'local-first', null, 1_000)
        const second = store.messages.addMessage(session.id, 'second', 'local-second', null, 2_000)
        const third = store.messages.addMessage(session.id, 'third', 'local-third', null, 3_000)
        // Later invocations do not move any of them.
        store.messages.markMessagesInvoked(session.id, ['local-first'], 11_000)
        store.messages.markMessagesInvoked(session.id, ['local-second'], 12_000)
        store.messages.markMessagesInvoked(session.id, ['local-third'], 13_000)

        const page = makeService(store).getMessagesPage(session.id, { limit: 2, before: null })

        expect(page.messages.map((message) => message.id)).toEqual([second.id, third.id])
        expect(page.page.nextBeforeAt).toBe(2_000)
        expect(page.page.nextBeforeSeq).toBe(second.seq)
        expect(page.page.direction).toBe('latest')
        expect(page.page.epoch).toBe(0)
        expect(page.page.reset).toBe(false)
        expect(page.page.snapshotHeadAt).toBe(3_000)
        expect(page.page.snapshotHeadSeq).toBe(third.seq)
        expect(page.page.hasMore).toBe(true)
        expect(first.id).toBeDefined()
    })

    it('uses the composite cursor for older pages', () => {
        const store = makeStore()
        const session = makeSession(store, 'page-older')
        const first = store.messages.addMessage(session.id, 'first', 'local-first', null, 1_000)
        const second = store.messages.addMessage(session.id, 'second', 'local-second', null, 2_000)
        const third = store.messages.addMessage(session.id, 'third', 'local-third', null, 3_000)

        const latest = makeService(store).getMessagesPage(session.id, { limit: 2, before: null })
        const older = makeService(store).getMessagesPage(session.id, {
            limit: 2,
            before: { at: latest.page.nextBeforeAt!, seq: latest.page.nextBeforeSeq! }
        })

        expect(older.messages.map((message) => message.id)).toEqual([first.id])
        expect(older.page.nextBeforeAt).toBe(1_000)
        expect(older.page.nextBeforeSeq).toBe(first.seq)
        expect(older.page.direction).toBe('before')
        expect(older.page.hasMore).toBe(false)
        expect(second.id).toBeDefined()
        expect(third.id).toBeDefined()
    })

    it('returns a bounded context around a searched message without scanning the full transcript into the response', () => {
        const store = makeStore()
        const session = makeSession(store, 'page-context')
        const messages = Array.from({ length: 105 }, (_, index) => {
            return store.messages.addMessage(session.id, `message-${index}`, `local-${index}`, null, (index + 1) * 1_000)
        })
        store.messages.markMessagesInvoked(session.id, messages.map((_, index) => `local-${index}`), 9_000_000)
        const target = messages[54]!

        const context = makeService(store).getMessageContext(session.id, target.id)

        expect(context?.targetMessageId).toBe(target.id)
        expect(context?.messages).toHaveLength(41)
        expect(context?.messages[0]?.id).toBe(messages[34]!.id)
        expect(context?.messages.at(-1)?.id).toBe(messages[74]!.id)
        expect(context?.messages.map((message) => message.id)).toContain(target.id)
        expect(context?.page).toMatchObject({
            epoch: 0,
            nextBeforeAt: 35_000,
            nextBeforeSeq: messages[34]!.seq,
            snapshotHeadAt: 105_000,
            snapshotHeadSeq: messages[104]!.seq,
            hasMore: true
        })

        const otherSession = makeSession(store, 'page-context-other')
        expect(makeService(store).getMessageContext(otherSession.id, target.id)).toBeNull()
    })

    it('resolves a pending tool-call anchor to the stored message that contains it', () => {
        const store = makeStore()
        const session = makeSession(store, 'tool-call-context')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'before' } }, 'before')
        const target = store.messages.addMessage(session.id, {
            role: 'agent',
            content: [{
                type: 'tool-call',
                id: 'call-question',
                name: 'request_user_input',
                input: { questions: [{ id: 'choice', question: 'Pick one' }] },
                description: null,
                uuid: 'agent-message',
                parentUUID: null,
            }],
        }, 'target')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'after' } }, 'after')

        const context = makeService(store).getMessageContext(session.id, 'tool-call:call-question')

        expect(context?.targetMessageId).toBe(target.id)
        expect(context?.messages.map(message => message.id)).toContain(target.id)
    })

    it('resolves a Claude tool_use anchor to its stored message', () => {
        const store = makeStore()
        const session = makeSession(store, 'claude-tool-use-context')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'before' } }, 'before')
        const target = store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'tool_use',
                            id: 'call-claude-question',
                            name: 'AskUserQuestion',
                            input: { questions: [{ id: 'choice', question: 'Pick one' }] }
                        }]
                    }
                }
            }
        }, 'target')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'after' } }, 'after')

        const context = makeService(store).getMessageContext(session.id, 'tool-call:call-claude-question')

        expect(context?.targetMessageId).toBe(target.id)
        expect(context?.messages.map(message => message.id)).toContain(target.id)
    })
    it('includes pending local messages without changing the context pagination cursor', () => {
        const store = makeStore()
        const session = makeSession(store, 'page-context-pending')
        const messages = Array.from({ length: 105 }, (_, index) => {
            return store.messages.addMessage(session.id, `message-${index}`, `local-${index}`, null, (index + 1) * 1_000)
        })
        store.messages.markMessagesInvoked(session.id, messages.map((_, index) => `local-${index}`), 9_000_000)
        const target = messages[54]!
        const immediate = store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'pending immediate' } },
            'pending-immediate'
        )
        const scheduled = store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'pending scheduled' } },
            'pending-scheduled',
            Date.now() + 60_000
        )

        const context = makeService(store).getMessageContext(session.id, target.id)

        expect(context?.messages.map((message) => message.id)).toEqual(expect.arrayContaining([
            immediate.id,
            scheduled.id,
            target.id
        ]))
        expect(context?.page).toMatchObject({
            nextBeforeAt: 35_000,
            nextBeforeSeq: messages[34]!.seq
        })
    })

    it('breaks equal timestamp ties by seq', () => {
        const store = makeStore()
        const session = makeSession(store, 'page-tie')
        const first = store.messages.addMessage(session.id, 'first', 'local-first', null, 1_000)
        const second = store.messages.addMessage(session.id, 'second', 'local-second', null, 1_000)
        const third = store.messages.addMessage(session.id, 'third', 'local-third', null, 1_000)
        store.messages.markMessagesInvoked(session.id, ['local-first', 'local-second', 'local-third'], 9_000_000)

        const latest = makeService(store).getMessagesPage(session.id, { limit: 2, before: null })
        const older = makeService(store).getMessagesPage(session.id, {
            limit: 2,
            before: { at: latest.page.nextBeforeAt!, seq: latest.page.nextBeforeSeq! }
        })

        expect(latest.messages.map((message) => message.id)).toEqual([second.id, third.id])
        expect(latest.page.nextBeforeAt).toBe(1_000)
        expect(latest.page.nextBeforeSeq).toBe(second.seq)
        expect(older.messages.map((message) => message.id)).toEqual([first.id])
    })

    it('positions a scheduled message at its scheduled moment and keeps the cursor on the page', () => {
        const store = makeStore()
        const session = makeSession(store, 'page-scheduled')
        const created = Date.now()
        const invoked = store.messages.addMessage(session.id, 'invoked', 'local-invoked', null, created - 1_000)
        const scheduled = store.messages.addMessage(session.id, 'scheduled', 'local-scheduled', created + 60_000, created)
        store.messages.markMessagesInvoked(session.id, ['local-invoked'], created + 5_000)

        const page = makeService(store).getMessagesPage(session.id, { limit: 1, before: null })

        // The scheduled row's position is its scheduled moment (later than now), so it leads the page;
        // the invoked row's later invocation does not move it ahead of its send time.
        expect(page.messages.map((message) => message.id)).toEqual([scheduled.id])
        expect(page.page.nextBeforeAt).toBe(created + 60_000)
        expect(page.page.nextBeforeSeq).toBe(scheduled.seq)
        expect(page.page.hasMore).toBe(true)

        const older = makeService(store).getMessagesPage(session.id, {
            limit: 2,
            before: { at: page.page.nextBeforeAt!, seq: page.page.nextBeforeSeq! }
        })
        expect(older.messages.map((message) => message.id)).toEqual([invoked.id])
        expect(older.page.nextBeforeAt).toBe(created - 1_000)
    })

    it('pages forward to a fixed snapshot head', () => {
        const store = makeStore()
        const session = makeSession(store, 'page-after')
        const first = store.messages.addMessage(session.id, 'first', 'local-first', null, 1_000)
        const second = store.messages.addMessage(session.id, 'second', 'local-second', null, 2_000)
        const third = store.messages.addMessage(session.id, 'third', 'local-third', null, 3_000)
        const fourth = store.messages.addMessage(session.id, 'fourth', 'local-fourth', null, 4_000)

        const service = makeService(store)
        const firstDelta = service.getMessagesPage(session.id, {
            limit: 1,
            after: { at: 1_000, seq: first.seq },
            epoch: 0
        })

        expect(firstDelta.messages.map((message) => message.id)).toEqual([second.id])
        expect(firstDelta.page).toMatchObject({
            direction: 'after',
            nextAfterAt: 2_000,
            nextAfterSeq: second.seq,
            snapshotHeadAt: 4_000,
            snapshotHeadSeq: fourth.seq,
            hasMore: true,
            reset: false
        })

        const fifth = store.messages.addMessage(session.id, 'fifth', 'local-fifth', null, 5_000)

        const secondDelta = service.getMessagesPage(session.id, {
            limit: 10,
            after: { at: firstDelta.page.nextAfterAt!, seq: firstDelta.page.nextAfterSeq! },
            until: { at: firstDelta.page.snapshotHeadAt!, seq: firstDelta.page.snapshotHeadSeq! },
            epoch: firstDelta.page.epoch
        })

        expect(secondDelta.messages.map((message) => message.id)).toEqual([third.id, fourth.id])
        expect(secondDelta.page.hasMore).toBe(false)
        expect(secondDelta.messages.some((message) => message.id === fifth.id)).toBe(false)
    })

    it('completes a fixed snapshot when no raw row remains before its head', () => {
        const store = makeStore()
        const session = makeSession(store, 'page-after-empty-snapshot-gap')
        const first = store.messages.addMessage(session.id, 'first', 'local-first')
        const latest = store.messages.addMessage(session.id, 'latest', 'local-latest')
        store.messages.markMessagesInvoked(session.id, ['local-first'], 1_000)
        store.messages.markMessagesInvoked(session.id, ['local-latest'], 4_000)

        const response = makeService(store).getMessagesPage(session.id, {
            limit: 10,
            after: { at: 2_000, seq: first.seq },
            until: { at: 3_000, seq: latest.seq },
            epoch: 0
        })

        expect(response.messages).toEqual([])
        expect(response.page).toMatchObject({
            direction: 'after',
            nextAfterAt: 3_000,
            nextAfterSeq: latest.seq,
            snapshotHeadAt: 3_000,
            snapshotHeadSeq: latest.seq,
            hasMore: false
        })
    })

    it('returns a reset latest page when the structural epoch changed', () => {
        const store = makeStore()
        const session = makeSession(store, 'page-after-reset')
        const first = store.messages.addMessage(session.id, 'first', 'local-first')
        store.messages.markMessagesInvoked(session.id, ['local-first'], 1_000)
        const queued = store.messages.addMessage(session.id, 'queued', 'local-queued')
        store.messages.cancelQueuedMessage(session.id, queued.id)

        const response = makeService(store).getMessagesPage(session.id, {
            limit: 10,
            after: { at: 1_000, seq: first.seq },
            epoch: 0
        })

        expect(response.page.direction).toBe('latest')
        expect(response.page.reset).toBe(true)
        expect(response.page.epoch).toBe(1)
        expect(response.messages.map((message) => message.id)).toEqual([first.id])
    })
})

describe('MessageService.getQueuedState', () => {
    it('returns requested queued and invoked local IDs from the requested session', () => {
        const store = makeStore()
        const session = makeSession(store, 'queued-state')
        const otherSession = makeSession(store, 'queued-state-other')
        store.messages.addMessage(session.id, 'queued', 'local-queued')
        store.messages.addMessage(session.id, 'invoked', 'local-invoked')
        store.messages.addMessage(
            session.id,
            'future scheduled',
            'local-future',
            Date.now() + 60_000
        )
        store.messages.addMessage(otherSession.id, 'other session', 'local-other')
        store.messages.markMessagesInvoked(session.id, ['local-invoked'], 1_000)

        const service = new MessageService(store, makeIo(() => {}), makePublisher() as any)

        expect(service.getQueuedState(session.id, [
            'local-queued',
            'local-invoked',
            'local-absent',
            'local-future',
            'local-other'
        ])).toEqual({
            queuedLocalIds: ['local-queued', 'local-future'],
            indeterminateLocalIds: [],
            invokedLocalMessages: [{ localId: 'local-invoked', invokedAt: 1_000 }]
        })
        expect(service.getQueuedState(session.id, [])).toEqual({
            queuedLocalIds: [],
            indeterminateLocalIds: [],
            invokedLocalMessages: []
        })
    })
})

describe('MessageService.cancelQueuedMessage race scenarios', () => {
    describe('queued row with an unresolved CLI reservation', () => {
        for (const flag of ['indeterminate', 'inFlight'] as const) {
            it(`holds ${flag} once across repeated cancels and accepts the late consumption of the same row`, async () => {
                const store = makeStore()
                try {
                    const session = store.sessions.getOrCreateSession('legacy-dsh', { flavor: 'dsh' }, null, 'default')
                    const localId = 'private-id'
                    const row = store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'private-text' } }, localId)
                    const publisher = makePublisher()
                    const io = makeIo(ack => ack(null, [{ removed: false, [flag]: true }]))
                    const service = new MessageService(store, io, publisher as unknown as EventPublisher)
                    for (let i = 0; i < 2; i++) {
                        expect(await service.cancelQueuedMessage(session.id, row.id)).toEqual({ status: 'busy', localId })
                        expect(store.messages.lookupQueuedMessage(session.id, localId).status).toBe('indeterminate')
                        expect(service.replayImmediateQueuedMessages(session.id)).toBe(0)
                        expect(service.getDeliverableMessagesAfter(session.id, { afterSeq: 0, limit: 10, now: Date.now() })).toEqual([])
                    }
                    expect(publisher.events).toEqual([{ type: 'messages-indeterminate', sessionId: session.id, localIds: [localId] }])
                    expect(service.wasCancelledBeforeArrival(session.id, localId)).toBe(false)
                    store.messages.markMessagesInvoked(session.id, [localId], 1234)
                    expect(await service.cancelQueuedMessage(session.id, row.id)).toMatchObject({
                        status: 'invoked', message: { id: row.id, invokedAt: 1234 }
                    })
                } finally { store.close() }
            })
        }

        for (const outcome of ['consumed', 'indeterminate', 'inFlight', 'removed'] as const) {
            it(`does not let a stale ${outcome} probe affect a replacement with the same localId`, async () => {
                const store = makeStore()
                try {
                    const { id } = makeSession(store, 'replacement')
                    const row = store.messages.addMessage(id, { role: 'user' }, 'reused')
                    const publisher = makePublisher()
                    const service = new MessageService(store, makeIo(ack => {
                        store.messages.deleteQueuedMessageById(id, row.id)
                        store.messages.addMessage(id, { role: 'user' }, 'reused')
                        ack(null, [{ removed: false, [outcome]: true }])
                    }), publisher as unknown as EventPublisher)
                    expect(await service.cancelQueuedMessage(id, 'reused')).toEqual({ status: 'busy', localId: 'reused' })
                    expect(store.messages.lookupQueuedMessage(id, 'reused').status).toBe('queued')
                    expect(publisher.events).toEqual([])
                } finally { store.close() }
            })
        }

        it('preserves a newer dispatch and returns an invocation winning the ambiguous probe', async () => {
            const store = makeStore()
            try {
                const { id } = makeSession(store, 'new-dispatch')
                const publisher = makePublisher()
                for (const state of ['dispatching', 'invoked'] as const) {
                    store.messages.addMessage(id, { role: 'user' }, state)
                    const service = new MessageService(store, makeIo(ack => {
                        if (state === 'dispatching') store.messages.setMessagesDeliveryState(id, [state], state)
                        else store.messages.markMessagesInvoked(id, [state], 4321)
                        ack(null, [{ removed: false, indeterminate: true }])
                    }), publisher as unknown as EventPublisher)
                    expect((await service.cancelQueuedMessage(id, state)).status).toBe(state === 'invoked' ? 'invoked' : 'busy')
                    expect(store.messages.lookupQueuedMessage(id, state).status).toBe(state)
                }
                expect(publisher.events).toEqual([])
            } finally { store.close() }
        })

        it('diagnoses all six ACK results without raw message identifiers or exceptions', async () => {
            const store = makeStore()
            try {
                const logs: Array<Record<string, unknown>> = []
                const outcomes = ['removed', 'not-found', 'timeout', 'indeterminate', 'in-flight', 'consumed']
                for (const result of outcomes) {
                    const io = makeIo(ack => {
                        if (result === 'timeout') ack(new Error('private error'), [])
                        else ack(null, [{ removed: result === 'removed', consumed: result === 'consumed',
                            inFlight: result === 'in-flight', indeterminate: result === 'indeterminate' }])
                    })
                    const service = new MessageService(store, io, makePublisher() as unknown as EventPublisher,
                        undefined, undefined, undefined, undefined, (event, detail) => logs.push({ event, ...detail }))
                    await service.requestCliCancelAck('session', 'private localId', 'private messageId', 100)
                }
                expect(logs.map(log => log.result)).toEqual(outcomes)
                expect(JSON.stringify(logs)).not.toContain('private')
                expect(logs[2]).toMatchObject({ event: '[message-cancel] probe', sockets: 1, answered: 0 })
            } finally { store.close() }
        })
    })

    describe('indeterminate cancel recheck', () => {
        it('returns invoked when consumption wins during the cancel ACK wait', async () => {
            const store = makeStore()
            const session = makeSession(store, 'race-indeterminate-cancel')
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'hello' } },
                'local-indeterminate-cancel'
            )
            store.messages.markMessagesIndeterminate(session.id, [msg.localId!])
            const publisher = makePublisher()
            const io = makeIo((callback) => {
                store.messages.markMessagesInvoked(session.id, [msg.localId!], 2_000)
                callback(null, [{ removed: false }])
            })

            const service = new MessageService(store, io, publisher as any)
            const result = await service.cancelQueuedMessage(session.id, msg.id)

            expect(result.status).toBe('invoked')
            expect(publisher.events.some((event) => event.type === 'message-cancelled')).toBe(false)
            // Nor is a cancel remembered for it: the message was sent after all. One remembered here would
            // turn away a later attempt of it as cancelled before its arrival, and the page that sent that
            // attempt would drop its row.
            expect(service.wasCancelledBeforeArrival(session.id, 'local-indeterminate-cancel')).toBe(false)
            const later = await service.sendMessage(session.id, { text: 'hello', localId: 'local-indeterminate-cancel' })
            expect(later.cancelledBeforeArrival).toBeUndefined()
        })
    })

    describe('indeterminate explicit cancel', () => {
        /** A row the hub holds as indeterminate, and a service whose CLI answers as told. */
        function heldRow(tag: string, onEmit: Parameters<typeof makeIo>[0]) {
            const store = makeStore()
            const session = makeSession(store, tag)
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'held' } },
                `local-${tag}`
            )
            store.messages.markMessagesIndeterminate(session.id, [msg.localId!])
            const publisher = makePublisher()
            const makeService = () => new MessageService(store, makeIo(onEmit), publisher as any)
            return { store, session, msg, publisher, makeService }
        }

        it('is left alone by a request the page makes on its own: the CLI cannot say, and the row stands for the user to resolve', async () => {
            // Asked as it was the first time, the CLI again has no answer that proves anything. A tap of the
            // user's own settles the row by that; a request of the page's own does not, or a cancel the user
            // never confirmed would be reported as final while the agent may have had the message.
            const { store, session, msg, publisher, makeService } = heldRow('held-automatic', (callback) => { callback(null, [{ removed: false }]) })
            expect(await makeService().cancelQueuedMessage(session.id, msg.id, { automatic: true })).toEqual({ status: 'busy', localId: msg.localId! })
            expect(store.messages.lookupQueuedMessage(session.id, msg.id).status).toBe('indeterminate')
            expect(publisher.events.some((event) => event.type === 'message-cancelled')).toBe(false)
            // The user's own tap resolves it, as before.
            expect(await makeService().cancelQueuedMessage(session.id, msg.id)).toEqual({ status: 'cancelled', localId: msg.localId! })
            expect(store.messages.lookupQueuedMessage(session.id, msg.id)).toEqual({ status: 'absent' })
        })

        it('and is settled by such a request when the CLI does say: removed, it is cancelled; consumed, it was taken', async () => {
            const removed = heldRow('held-automatic-removed', (callback) => { callback(null, [{ removed: true }]) })
            expect(await removed.makeService().cancelQueuedMessage(removed.session.id, removed.msg.id, { automatic: true })).toEqual({ status: 'cancelled', localId: removed.msg.localId })
            expect(removed.store.messages.lookupQueuedMessage(removed.session.id, removed.msg.id)).toEqual({ status: 'absent' })
            const consumed = heldRow('held-automatic-consumed', (callback) => { callback(null, [{ removed: false, consumed: true }]) })
            expect((await consumed.makeService().cancelQueuedMessage(consumed.session.id, consumed.msg.id, { automatic: true })).status).toBe('invoked')
        })

        it('releases and deletes a held reservation after confirmed removal', async () => {
            const store = makeStore()
            const session = makeSession(store, 'indeterminate-cancel')
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'discard' } },
                'local-indeterminate'
            )
            store.messages.markMessagesIndeterminate(session.id, [msg.localId!])
            const publisher = makePublisher()
            const service = new MessageService(store, makeIo((callback) => {
                callback(null, [{ removed: true }])
            }), publisher as any)

            const result = await service.cancelQueuedMessage(session.id, msg.id)
            expect(result).toEqual({ status: 'cancelled', localId: 'local-indeterminate' })
            expect(store.messages.lookupQueuedMessage(session.id, msg.id)).toEqual({ status: 'absent' })
            expect(publisher.events.some((event) => event.type === 'message-cancelled')).toBe(true)
        })
    })

    describe('Race-A: CLI ack removed:true → DELETE + status=cancelled', () => {
        it('returns cancelled and emits message-cancelled SSE after CLI confirms removal', async () => {
            const store = makeStore()
            const session = makeSession(store, 'race-a')
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'hello' } },
                'local-a'
            )

            const publisher = makePublisher()
            const io = makeIo((callback) => {
                // CLI confirms it removed the item
                callback(null, [{ removed: true }])
            })

            const service = new MessageService(store, io, publisher as any)
            const result = await service.cancelQueuedMessage(session.id, msg.id)

            expect(result.status).toBe('cancelled')

            // Row must be gone from the DB
            const remaining = store.messages.getUninvokedLocalMessages(session.id)
            expect(remaining).toHaveLength(0)

            // message-cancelled SSE must have been broadcast
            const cancelled = publisher.events.find(e => e.type === 'message-cancelled')
            expect(cancelled).toBeDefined()

            // No messages-consumed for cancelled path (row is deleted, not invoked)
            const consumedCount = publisher.events.filter(e => e.type === 'messages-consumed').length
            expect(consumedCount).toBe(0)
        })
    })

    describe('Race-B: CLI ack removed:false is ambiguous → indeterminate + status=busy', () => {
        it('does not claim delivery when the CLI cannot find the item', async () => {
            const store = makeStore()
            const session = makeSession(store, 'race-b')
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'hello' } },
                'local-b'
            )

            const publisher = makePublisher()
            const io = makeIo((callback) => {
                // Not found does not distinguish a reservation from consumption.
                callback(null, [{ removed: false }])
            })

            const service = new MessageService(store, io, publisher as any)
            const result = await service.cancelQueuedMessage(session.id, msg.id)

            expect(result).toEqual({ status: 'busy', localId: 'local-b' })

            // The durable row remains held and is never presented as sent.
            const rows = store.messages.getMessages(session.id)
            const row = rows.find(r => r.id === msg.id)
            expect(row).toBeDefined()
            expect(row!.invokedAt).toBeNull()
            expect(row!.deliveryState).toBe('indeterminate')

            // No message-cancelled SSE should have been emitted
            const cancelled = publisher.events.find(e => e.type === 'message-cancelled')
            expect(cancelled).toBeUndefined()

            const consumedCount = publisher.events.filter(e => e.type === 'messages-consumed').length
            expect(consumedCount).toBe(0)
            const held = publisher.events.find(e => e.type === 'messages-indeterminate')
            expect(held).toBeDefined()
        })
    })

    describe('Race-C: CLI ack timeout → indeterminate + status=busy', () => {
        it('does not claim delivery when the CLI does not respond', async () => {
            const store = makeStore()
            const session = makeSession(store, 'race-c')
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'hello' } },
                'local-c'
            )

            const publisher = makePublisher()
            const io = makeIo((callback) => {
                // Simulate timeout: socket.io passes an error as first arg
                callback(new Error('operation has timed out'), [])
            })

            const service = new MessageService(store, io, publisher as any)
            const result = await service.cancelQueuedMessage(session.id, msg.id)

            expect(result).toEqual({ status: 'busy', localId: 'local-c' })

            // Row remains held without invoked_at.
            const rows = store.messages.getMessages(session.id)
            const row = rows.find(r => r.id === msg.id)
            expect(row).toBeDefined()
            expect(row!.invokedAt).toBeNull()
            expect(row!.deliveryState).toBe('indeterminate')

            // No message-cancelled SSE
            const cancelled = publisher.events.find(e => e.type === 'message-cancelled')
            expect(cancelled).toBeUndefined()

            const consumedCount = publisher.events.filter(e => e.type === 'messages-consumed').length
            expect(consumedCount).toBe(0)
            const held = publisher.events.find(e => e.type === 'messages-indeterminate')
            expect(held).toBeDefined()
        })
    })

    describe('positive consumed ACK', () => {
        it('returns invoked only when the CLI explicitly confirms consumption', async () => {
            const store = makeStore()
            const session = makeSession(store, 'race-consumed')
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'hello' } },
                'local-consumed'
            )
            const publisher = makePublisher()
            const io = makeIo((callback) => {
                callback(null, [{ removed: false, consumed: true }])
            })

            const service = new MessageService(store, io, publisher as any)
            const result = await service.cancelQueuedMessage(session.id, msg.id)

            expect(result.status).toBe('invoked')
            if (result.status === 'invoked') {
                expect(result.message.localId).toBe('local-consumed')
                expect(result.message.invokedAt).not.toBeNull()
            }
            expect(publisher.events.filter(e => e.type === 'messages-consumed')).toHaveLength(1)
        })
    })

    describe('Race-D: CLI offline (room socket count === 0) → immediate DELETE, no ack', () => {
        it('returns cancelled and emits message-cancelled without calling ack when no CLI socket is connected', async () => {
            const store = makeStore()
            const session = makeSession(store, 'race-d-offline')
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'hello' } },
                'local-offline'
            )

            let ackCalled = false
            // socketCount=0 → adapter.rooms.get() returns undefined → cliCount = 0
            const io = makeIo(() => { ackCalled = true }, 0)
            const publisher = makePublisher()

            const service = new MessageService(store, io, publisher as any)
            const result = await service.cancelQueuedMessage(session.id, msg.id)

            // Hub must return cancelled immediately
            expect(result.status).toBe('cancelled')

            // CLI ack must NOT have been called
            expect(ackCalled).toBe(false)

            // Row must be gone from the DB (immediate DELETE)
            const remaining = store.messages.getUninvokedLocalMessages(session.id)
            expect(remaining).toHaveLength(0)

            // message-cancelled SSE must have been emitted with localId
            const cancelled = publisher.events.find(e => e.type === 'message-cancelled')
            expect(cancelled).toBeDefined()
            if (cancelled?.type === 'message-cancelled') {
                expect(cancelled.localId).toBe('local-offline')
            }

            // No messages-consumed (row was deleted, not invoked)
            const consumedCount = publisher.events.filter(e => e.type === 'messages-consumed').length
            expect(consumedCount).toBe(0)

            // No invoked_at stamped (row deleted, not marked invoked)
            const rows = store.messages.getMessages(session.id)
            expect(rows.find(r => r.id === msg.id)).toBeUndefined()
        })
    })

    describe('the cancel probe budget', () => {
        function queuedMessage(store: Store, tag: string) {
            const session = makeSession(store, tag)
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'hello' } },
                `local-${tag}`
            )
            return { session, msg }
        }

        it('confirms a CLI that answers after 700 ms with the default 2000 ms budget', async () => {
            const slow = makeTimedIo(700, (callback) => callback(null, [{ removed: true }]))
            const store = makeStore()
            try {
                const { session, msg } = queuedMessage(store, 'slow-700ms-default')
                const service = new MessageService(store, slow.io, makePublisher() as any)
                const started = Date.now()
                const result = await service.cancelQueuedMessage(session.id, msg.id)
                expect(result).toEqual({ status: 'cancelled', localId: 'local-slow-700ms-default' })
                expect(Date.now() - started).toBeGreaterThanOrEqual(650)
                expect(store.messages.lookupQueuedMessage(session.id, msg.id)).toEqual({ status: 'absent' })
            } finally {
                store.close()
            }
            expect(slow.timeouts).toEqual([2000])
        })

        it('confirms a CLI that answers after 2300 ms when the caller waits 3000 ms, and not with the default 2000 ms budget', async () => {
            const confirmed = makeTimedIo(2300, (callback) => callback(null, [{ removed: true }]))
            const impatient = makeTimedIo(2300, (callback) => callback(null, [{ removed: true }]))
            const store1 = makeStore()
            const store2 = makeStore()
            try {
                const c = queuedMessage(store1, 'slow-confirmed')
                const d = queuedMessage(store2, 'slow-default')
                const service1 = new MessageService(store1, confirmed.io, makePublisher() as any)
                const service2 = new MessageService(store2, impatient.io, makePublisher() as any)
                const started = Date.now()
                const [resConfirmed, resDefault] = await Promise.all([
                    service1.cancelQueuedMessage(c.session.id, c.msg.id, { probeTimeoutMs: 3000 }),
                    service2.cancelQueuedMessage(d.session.id, d.msg.id)
                ])
                expect(resConfirmed).toEqual({ status: 'cancelled', localId: 'local-slow-confirmed' })
                expect(Date.now() - started).toBeGreaterThanOrEqual(2200)
                expect(store1.messages.lookupQueuedMessage(c.session.id, c.msg.id)).toEqual({ status: 'absent' })
                // The hub gave up at 2000 ms: the row is held as indeterminate, not cancelled.
                expect(resDefault).toEqual({ status: 'busy', localId: 'local-slow-default' })
                expect(store2.messages.lookupQueuedMessage(d.session.id, d.msg.id)).toMatchObject({ status: 'indeterminate' })
            } finally {
                store1.close()
                store2.close()
            }
            expect(confirmed.timeouts).toEqual([3000])
            expect(impatient.timeouts).toEqual([2000])
        })

        it('passes the budget to the probe of a dispatching row and of an indeterminate row', async () => {
            const dispatching = makeTimedIo(0, (callback) => callback(null, [{ removed: true }]))
            {
                const store = makeStore()
                const { session, msg } = queuedMessage(store, 'dispatching')
                store.messages.setMessagesDeliveryState(session.id, [msg.localId!], 'dispatching')
                const service = new MessageService(store, dispatching.io, makePublisher() as any)
                // A live dispatch is never deleted on an ack; it only waits longer for one.
                expect(await service.cancelQueuedMessage(session.id, msg.id, { probeTimeoutMs: 3000 })).toEqual({ status: 'busy', localId: 'local-dispatching' })
                expect(dispatching.timeouts).toEqual([3000])
            }
            const indeterminate = makeTimedIo(0, (callback) => callback(null, [{ removed: true }]))
            {
                const store = makeStore()
                const { session, msg } = queuedMessage(store, 'indeterminate')
                store.messages.markMessagesIndeterminate(session.id, [msg.localId!])
                const service = new MessageService(store, indeterminate.io, makePublisher() as any)
                expect(await service.cancelQueuedMessage(session.id, msg.id, { probeTimeoutMs: 3000 })).toEqual({ status: 'cancelled', localId: 'local-indeterminate' })
                expect(indeterminate.timeouts).toEqual([3000])
            }
        })

        it('a caller without options gets the 2000 ms budget and the result as before', async () => {
            expect(CANCEL_PROBE_DEFAULT_MS).toBe(2000)
            const timed = makeTimedIo(0, (callback) => callback(null, [{ removed: true }]))
            const store = makeStore()
            const { session, msg } = queuedMessage(store, 'plain')
            const service = new MessageService(store, timed.io, makePublisher() as any)
            const result = await service.cancelQueuedMessage(session.id, msg.id)
            expect(result).toEqual({ status: 'cancelled', localId: 'local-plain' })
            expect('unconfirmed' in result).toBe(false)
            expect(timed.timeouts).toEqual([2000])
            // An empty options object is the same as none.
            const second = queuedMessage(store, 'plain2')
            expect(await service.cancelQueuedMessage(second.session.id, second.msg.id, {})).toEqual({ status: 'cancelled', localId: 'local-plain2' })
            expect(timed.timeouts).toEqual([2000, 2000])
        })

        it('uses the 2000 ms probe budget in retryIndeterminateMessage and deliverQueuedMessageNow (700 ms CLI answer)', async () => {
            const makeSlowProbeIo = () => {
                const timeouts: number[] = []
                const socketSet = new Set(['socket-0'])
                const io = {
                    of: (_ns: string) => ({
                        to: (_room: string) => ({
                            timeout: (ms: number) => {
                                timeouts.push(ms)
                                return {
                                    emit: (_event: string, data: { body?: { t?: string } }, callback: AckCallback) => {
                                        const isCancel = data?.body?.t === 'cancel-queued-message'
                                        const answerAfterMs = isCancel ? 700 : 10
                                        const answerTimer = setTimeout(() => {
                                            clearTimeout(timeoutTimer)
                                            callback(null, isCancel
                                                ? [{ removed: false }]
                                                : [{ removed: false, accepted: true }])
                                        }, answerAfterMs)
                                        const timeoutTimer = setTimeout(() => {
                                            clearTimeout(answerTimer)
                                            callback(new Error('operation has timed out'), [])
                                        }, ms)
                                    }
                                }
                            },
                            emit: () => {}
                        }),
                        adapter: { rooms: { get: (_roomName: string) => socketSet } }
                    })
                } as unknown as Server
                return { io, timeouts }
            }

            const retryIo = makeSlowProbeIo()
            const deliverIo = makeSlowProbeIo()
            const store1 = makeStore()
            const store2 = makeStore()
            try {
                const r = queuedMessage(store1, 'retry-700ms')
                store1.messages.markMessagesIndeterminate(r.session.id, [r.msg.localId!])
                const d = queuedMessage(store2, 'deliver-700ms')
                const retrySvc = new MessageService(store1, retryIo.io, makePublisher() as any)
                const deliverSvc = new MessageService(store2, deliverIo.io, makePublisher() as any)

                const [retryResult, deliverResult] = await Promise.all([
                    retrySvc.retryIndeterminateMessage(r.session.id, r.msg.id),
                    deliverSvc.deliverQueuedMessageNow(d.session.id, d.msg.id)
                ])
                expect(retryResult).toEqual({ status: 'retried', localId: 'local-retry-700ms' })
                expect(deliverResult).toEqual({ status: 'delivered', localId: 'local-deliver-700ms' })
            } finally {
                store1.close()
                store2.close()
            }
            expect(retryIo.timeouts).toEqual([2000, 5000])
            expect(deliverIo.timeouts).toEqual([2000, 5000])
        })

        it.each([false, true])('preserves the dispatch fence only for a DSH worker that owns its retry settlement (capable=%s)', async (capable) => {
            const store = makeStore()
            try {
                const session = store.sessions.getOrCreateSession('dsh-retry', {
                    path: '/tmp/dsh-retry', flavor: 'dsh', capabilities: { dshDurableDelivery: capable }
                }, null, 'default')
                const localId = 'uncertain-prompt'
                const row = store.messages.addMessage(session.id, { text: 'test' }, localId)
                store.messages.markMessagesIndeterminate(session.id, [localId])
                let calls = 0
                const publisher = makePublisher()
                const service = new MessageService(store, makeIo(ack => {
                    if (++calls === 1) ack(null, [{ removed: false }])
                    else ack(null, [{ removed: false, accepted: true }])
                }), publisher as unknown as EventPublisher)

                expect(await service.retryIndeterminateMessage(session.id, row.id)).toEqual({ status: 'retried', localId })
                expect(calls).toBe(2)
                expect(store.messages.lookupQueuedMessage(session.id, row.id).status).toBe(capable ? 'dispatching' : 'queued')
                expect(publisher.events.some(event => event.type === 'messages-requeued')).toBe(!capable)
                if (capable) {
                    expect(await service.deliverQueuedMessageNow(session.id, row.id)).toEqual({ status: 'unavailable', localId })
                    expect(calls).toBe(2)
                }
            } finally { store.close() }
        })

        it('reports unconfirmed when it removed the row with no CLI socket in the room', async () => {
            const store = makeStore()
            const { session, msg } = queuedMessage(store, 'no-socket')
            let ackCalled = false
            const service = new MessageService(store, makeIo(() => { ackCalled = true }, 0), makePublisher() as any)

            const result = await service.cancelQueuedMessage(session.id, msg.id, { probeTimeoutMs: 3000 })
            expect(result).toEqual({ status: 'cancelled', localId: 'local-no-socket', unconfirmed: true })
            expect(ackCalled).toBe(false)
            expect(store.messages.lookupQueuedMessage(session.id, msg.id)).toEqual({ status: 'absent' })

            // The row is gone, as before, so a second cancel has nothing to report on.
            expect(await service.cancelQueuedMessage(session.id, msg.id)).toEqual({ status: 'cancelled', localId: null })
        })

        it('hasCliSocket says whether a CLI is in the session\'s room', () => {
            const store = makeStore()
            const online = new MessageService(store, makeIo(() => {}), makePublisher() as any)
            const offline = new MessageService(store, makeIo(() => {}, 0), makePublisher() as any)
            expect(online.hasCliSocket('s1')).toBe(true)
            expect(offline.hasCliSocket('s1')).toBe(false)
        })
    })

    describe('existing store-level invoked guard (DB first-write-wins) still respected', () => {
        it('returns invoked without contacting CLI when DB row already has invoked_at', async () => {
            const store = makeStore()
            const session = makeSession(store, 'race-d-already-invoked')
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'hello' } },
                'local-d'
            )

            // DB row was already marked invoked (e.g. by a concurrent messages-consumed)
            const invokedAt = Date.now()
            store.messages.markMessagesInvoked(session.id, ['local-d'], invokedAt)

            let cliContacted = false
            const io = makeIo(() => { cliContacted = true })
            const publisher = makePublisher()

            const service = new MessageService(store, io, publisher as any)
            const result = await service.cancelQueuedMessage(session.id, msg.id)

            expect(result.status).toBe('invoked')
            // CLI must NOT have been contacted — DB guard should short-circuit before ack
            expect(cliContacted).toBe(false)

            if (result.status === 'invoked') {
                expect(result.message.invokedAt).toBe(invokedAt)
            }

            // DB guard path: messages-consumed was already published by the prior
            // messages-consumed flow that set invoked_at.  No additional emit here.
            const consumedCount = publisher.events.filter(e => e.type === 'messages-consumed').length
            expect(consumedCount).toBe(0)
        })
    })

    describe('Race-E: partial ack — broadcast callback receives err + [{ removed: true }]', () => {
        it('returns cancelled and deletes row when at least one socket acked removal, even if err is set', async () => {
            const store = makeStore()
            const session = makeSession(store, 'race-e')
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'hello' } },
                'local-e'
            )

            const publisher = makePublisher()
            // Reconnect-overlap scenario: one socket timed out (err set by Socket.IO),
            // but the live socket confirmed removal in responses.
            const io = makeIo((callback) => {
                callback(new Error('operation has timed out'), [{ removed: true }])
            })

            const service = new MessageService(store, io, publisher as any)
            const result = await service.cancelQueuedMessage(session.id, msg.id)

            // The live socket's ack must win — cancel is confirmed
            expect(result.status).toBe('cancelled')

            // Row must be deleted
            const remaining = store.messages.getUninvokedLocalMessages(session.id)
            expect(remaining).toHaveLength(0)

            // message-cancelled SSE must have been emitted
            const cancelled = publisher.events.find(e => e.type === 'message-cancelled')
            expect(cancelled).toBeDefined()

            // No messages-consumed (row deleted, not invoked)
            const consumedCount = publisher.events.filter(e => e.type === 'messages-consumed').length
            expect(consumedCount).toBe(0)
        })
    })
})

// ---------------------------------------------------------------------------
// #1 cancel × scheduled mature race (expected behavior documentation)
// ---------------------------------------------------------------------------

describe('MessageService — cancel × mature race (scheduled messages)', () => {
    // The 5-second mature tick widens the cancel race window for scheduled
    // messages compared to immediately-queued ones. When mature fires first,
    // a later not-found cancel ACK is ambiguous and must not claim delivery.
    it('holds a mature message as indeterminate after an ambiguous cancel ACK', async () => {
        const store = makeStore()
        const session = makeSession(store, 'race-sched-mature')
        const publisher = makePublisher()

        const now = Date.now()
        const past = now - 1000
        // Add a scheduled message that is already mature
        const msg = store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'sched' } },
            'local-sched-race',
            past
        )

        // Simulate: mature tick already emitted to CLI, CLI shifted the item.
        // Cancel arrives and CLI returns not-found (item already shift()-ed).
        const io = makeIo((callback) => {
            // CLI cannot remove — it already shift()-ed (mature tick beat the cancel)
            callback(null, [{ removed: false }])
        })

        const service = new MessageService(store, io, publisher as any)
        // Simulate the mature tick firing first (CLI now has the item)
        // Then cancel arrives — CLI says not-found
        const result = await service.cancelQueuedMessage(session.id, msg.id)

        expect(result).toEqual({ status: 'busy', localId: 'local-sched-race' })

        const held = store.messages.lookupQueuedMessage(session.id, msg.id)
        expect(held.status).toBe('indeterminate')
        expect(publisher.events.some(e => e.type === 'messages-consumed')).toBe(false)
        expect(publisher.events.some(e => e.type === 'messages-indeterminate')).toBe(true)
    })
})

// ---------------------------------------------------------------------------
// #1 cancel of future-scheduled message: must DELETE (not invoke)
// ---------------------------------------------------------------------------

describe('MessageService.cancelQueuedMessage — future-scheduled message', () => {
    // A future-scheduled message was never emitted to the CLI.
    // When the user clicks X, the hub contacts the CLI (room has sockets) and
    // CLI responds not-found — because the message was never there.
    // The hub MUST treat this as a clean delete (status='cancelled'), NOT as
    // "CLI already consumed it" (which would stamp invoked_at).
    it('cancel of future-scheduled msg with CLI online returns cancelled (not invoked)', async () => {
        const store = makeStore()
        const session = makeSession(store, 'cancel-future-sched')
        const publisher = makePublisher()

        const futureMs = Date.now() + 60_000
        const msg = store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'scheduled future' } },
            'local-future-cancel',
            futureMs
        )

        // CLI responds not-found: the message was never emitted there
        let ackCalled = false
        const io = makeIo((callback) => {
            ackCalled = true
            callback(null, [{ removed: false }])
        }, 1) // 1 CLI socket online

        const service = new MessageService(store, io, publisher as any)
        const result = await service.cancelQueuedMessage(session.id, msg.id)

        // Future-scheduled cancel must succeed as 'cancelled', not 'invoked'
        expect(result.status).toBe('cancelled')

        // Row must be gone from DB (not just invoked_at stamped)
        const rows = store.messages.getMessages(session.id)
        const remaining = rows.find(r => r.id === msg.id)
        expect(remaining).toBeUndefined()

        // message-cancelled SSE must be emitted
        const cancelled = publisher.events.find(e => e.type === 'message-cancelled')
        expect(cancelled).toBeDefined()

        // messages-consumed (invoked path) must NOT be emitted
        const consumedCount = publisher.events.filter(e => e.type === 'messages-consumed').length
        expect(consumedCount).toBe(0)

        // invoked_at must never have been stamped (row deleted)
        // (row is gone, so we just verify the cancel result is not invoked)
        expect(result.status).not.toBe('invoked')

        // Short-circuit must have bypassed the CLI ack round-trip entirely.
        // ackCalled being false proves the future-scheduled path deleted the row
        // without ever contacting the CLI.
        expect(ackCalled).toBe(false)
    })

    it('cancel of future-scheduled msg when CLI offline also returns cancelled', async () => {
        const store = makeStore()
        const session = makeSession(store, 'cancel-future-sched-offline')
        const publisher = makePublisher()

        const futureMs = Date.now() + 60_000
        const msg = store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'future offline' } },
            'local-future-offline',
            futureMs
        )

        let ackCalled = false
        const io = makeIo(() => { ackCalled = true }, 0) // CLI offline

        const service = new MessageService(store, io, publisher as any)
        const result = await service.cancelQueuedMessage(session.id, msg.id)

        expect(result.status).toBe('cancelled')
        expect(ackCalled).toBe(false)

        // Row must be deleted
        const rows = store.messages.getMessages(session.id)
        expect(rows.find(r => r.id === msg.id)).toBeUndefined()
    })
})

// ---------------------------------------------------------------------------
// sendMessage with scheduledAt
// ---------------------------------------------------------------------------

describe('MessageService.sendMessage with scheduledAt', () => {
    function makeNoopIo(): Server {
        let emittedUpdates: unknown[] = []
        return {
            of: (_ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => { emittedUpdates.push(data) },
                    timeout: (_ms: number) => ({
                        emit: () => {}
                    })
                }),
                adapter: { rooms: { get: () => undefined } }
            }),
            _emittedUpdates: emittedUpdates
        } as unknown as Server
    }

    it('future scheduledAt: stores message with scheduledAt, does NOT emit to /cli', async () => {
        const store = makeStore()
        const session = makeSession(store, 'sched-future')
        const publisher = makePublisher()

        const cliEmitted: unknown[] = []
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data)
                    },
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server

        const futureMs = Date.now() + 60_000

        const service = new MessageService(store, io, publisher as any)
        await service.sendMessage(session.id, {
            text: 'hello future',
            localId: 'local-sched',
            scheduledAt: futureMs
        })

        // DB must have the message with scheduledAt set
        const msgs = store.messages.getUninvokedLocalMessages(session.id)
        expect(msgs).toHaveLength(1)
        expect(msgs[0].scheduledAt).toBe(futureMs)

        // CLI must NOT receive the message yet (future scheduled)
        expect(cliEmitted).toHaveLength(0)

        // Web SSE must still receive message-received so the bar renders
        const received = publisher.events.find(e => e.type === 'message-received')
        expect(received).toBeDefined()
    })

    it('null scheduledAt: immediate send, emits to /cli normally', async () => {
        const store = makeStore()
        const session = makeSession(store, 'sched-null')
        const publisher = makePublisher()

        const cliEmitted: unknown[] = []
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data)
                    },
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server

        const service = new MessageService(store, io, publisher as any)
        await service.sendMessage(session.id, { text: 'immediate', localId: 'local-imm' })

        // CLI must receive the message immediately
        expect(cliEmitted).toHaveLength(1)

        // scheduledAt must be null in DB
        const msgs = store.messages.getMessages(session.id)
        expect(msgs[0].scheduledAt).toBeNull()
    })

    it('mints a localId for senders that omit one so the agent echo dedupes', async () => {
        const store = makeStore()
        const session = makeSession(store, 'no-local-id')
        const publisher = makePublisher()

        const cliEmitted: Array<{ body: { message: { localId: string | null } } }> = []
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data as typeof cliEmitted[number])
                    },
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server

        const service = new MessageService(store, io, publisher as any)
        await service.sendMessage(session.id, { text: 'peer ping' })
        await service.sendMessage(session.id, { text: 'peer ping' })

        const [first, second] = cliEmitted.map((update) => update.body.message.localId)
        expect(first).toEqual(expect.any(String))
        expect(second).toEqual(expect.any(String))
        expect(second).not.toBe(first)

        // Shared Codex echoes the user turn back under the id it received.
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'peer ping' }, meta: { sentFrom: 'cli' } }, first!)
        expect(store.messages.getMessages(session.id)).toHaveLength(2)
    })

    it('past scheduledAt (already mature): emits to /cli immediately', async () => {
        const store = makeStore()
        const session = makeSession(store, 'sched-past')
        const publisher = makePublisher()

        const cliEmitted: unknown[] = []
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data)
                    },
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server

        const pastMs = Date.now() - 5_000

        const service = new MessageService(store, io, publisher as any)
        await service.sendMessage(session.id, {
            text: 'past scheduled',
            localId: 'local-past',
            scheduledAt: pastMs
        })

        // Past scheduled_at is already mature → emit to CLI immediately
        expect(cliEmitted).toHaveLength(1)
    })

    // #11 TOCTOU: isFutureScheduled must use Date.now() at check time, not the
    // pre-addMessage `now` capture, to avoid a double-emit race window.
    it('#11 TOCTOU: scheduledAt exactly equal to Date.now() is treated as mature (not future)', async () => {
        const store = makeStore()
        const session = makeSession(store, 'sched-toctou')
        const publisher = makePublisher()

        const cliEmitted: unknown[] = []
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data)
                    },
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server

        // Use a scheduledAt in the past to simulate TOCTOU: addMessage inserts
        // a row, then the post-insert check should use a fresh Date.now() which
        // is >= scheduledAt, treating it as mature and emitting to CLI.
        const scheduledAt = Date.now() - 1
        const service = new MessageService(store, io, publisher as any)
        await service.sendMessage(session.id, {
            text: 'toctou',
            localId: 'local-toctou',
            scheduledAt
        })

        // scheduledAt is in the past at emit-check time → must emit to CLI
        expect(cliEmitted).toHaveLength(1)
    })

    // Defence-in-depth: REST already rejects scheduledAt + attachments at the
    // Zod layer, but non-REST callers (Telegram bot, MCP, internal) reach
    // sendMessage directly and must hit the same invariant — otherwise the CLI
    // session's upload directory could be purged before the mature emit lands,
    // leaving @path attachment references pointing at deleted files.
    it('rejects sendMessage when scheduledAt is set and attachments are non-empty', async () => {
        const store = makeStore()
        const session = makeSession(store, 'sched-with-attachments')
        const publisher = makePublisher()
        const service = new MessageService(store, makeNoopIo(), publisher as any)

        const futureMs = Date.now() + 60_000
        await expect(
            service.sendMessage(session.id, {
                text: 'hello',
                localId: 'local-att',
                scheduledAt: futureMs,
                attachments: [{
                    id: 'att-1',
                    filename: 'a.png',
                    mimeType: 'image/png',
                    size: 10,
                    path: '/tmp/a.png'
                }]
            })
        ).rejects.toThrow(/scheduled messages with attachments/)

        // Row must NOT have been inserted (throw is the first statement).
        const msgs = store.messages.getUninvokedLocalMessages(session.id)
        expect(msgs).toHaveLength(0)
    })

    it('accepts sendMessage with scheduledAt and an empty attachments array', async () => {
        const store = makeStore()
        const session = makeSession(store, 'sched-empty-attachments')
        const publisher = makePublisher()
        const service = new MessageService(store, makeNoopIo(), publisher as any)

        const futureMs = Date.now() + 60_000
        await service.sendMessage(session.id, {
            text: 'hello',
            localId: 'local-att-2',
            scheduledAt: futureMs,
            attachments: []
        })

        const msgs = store.messages.getUninvokedLocalMessages(session.id)
        expect(msgs).toHaveLength(1)
    })
})

describe('MessageService.sendMessage deliveryMode', () => {
    function makeTrackingIo(): { io: Server; cliEmitted: unknown[] } {
        const cliEmitted: unknown[] = []
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data)
                    },
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server
        return { io, cliEmitted }
    }

    it('skips the OpenCode delivery-gate scan when heartbeat replay has no queued messages', () => {
        const store = makeStore()
        const session = makeSession(store, 'empty-heartbeat-replay')
        const service = new MessageService(store, makeTrackingIo().io, makePublisher() as any)
        const originalGateCheck = store.isOpenCodeClearDeliveryGated.bind(store)
        let gateChecks = 0
        store.isOpenCodeClearDeliveryGated = (sessionId: string) => {
            gateChecks += 1
            return originalGateCheck(sessionId)
        }

        expect(service.replayImmediateQueuedMessages(session.id)).toBe(0)
        expect(gateChecks).toBe(0)
    })

    it('persists Pi steer provenance but downgrades every deferred CLI delivery to queue', async () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'delivery-mode-pi',
            { path: '/tmp/delivery-mode-pi', host: 'localhost', flavor: 'pi' },
            null,
            'default'
        )
        const publisher = makePublisher()
        const { io, cliEmitted } = makeTrackingIo()
        const service = new MessageService(store, io, publisher as any)

        await service.sendMessage(session.id, {
            text: 'steer this Pi turn',
            localId: 'pi-steer',
            deliveryMode: 'steer'
        })

        const stored = store.messages.getUninvokedLocalMessages(session.id)
        expect(stored).toHaveLength(1)
        expect(stored[0]?.content).toMatchObject({
            role: 'user',
            meta: { sentFrom: 'webapp', deliveryMode: 'steer' }
        })
        expect(cliEmitted).toHaveLength(1)
        expect(cliEmitted[0]).toMatchObject({
            body: { message: { content: { meta: { deliveryMode: 'steer' } } } }
        })

        expect(service.replayImmediateQueuedMessages(session.id)).toBe(1)
        expect(cliEmitted).toHaveLength(2)
        expect(cliEmitted[1]).toMatchObject({
            body: { message: { content: { meta: { deliveryMode: 'queue' } } } }
        })

        const backfill = service.getDeliverableMessagesAfter(session.id, {
            afterSeq: 0,
            limit: 10,
            now: Date.now()
        })
        expect(backfill).toHaveLength(1)
        expect(backfill[0]?.content).toMatchObject({ meta: { deliveryMode: 'queue' } })

        expect(service.releaseDeliverableQueuedMessages(session.id)).toBe(1)
        expect(cliEmitted).toHaveLength(3)
        expect(cliEmitted[2]).toMatchObject({
            body: { message: { content: { meta: { deliveryMode: 'queue' } } } }
        })

        // Deferred delivery is a view transformation only. The database keeps
        // the original provenance for Web display and diagnostics.
        expect(store.messages.getUninvokedLocalMessages(session.id)[0]?.content).toMatchObject({
            role: 'user',
            meta: { sentFrom: 'webapp', deliveryMode: 'steer' }
        })
    })

    it('delivers a duplicate-localId retry as queue even when the stored row retains steer', async () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'delivery-mode-duplicate-pi',
            { path: '/tmp/delivery-mode-duplicate-pi', host: 'localhost', flavor: 'pi' },
            null,
            'default'
        )
        const { io, cliEmitted } = makeTrackingIo()
        const service = new MessageService(store, io, makePublisher() as any)

        await service.sendMessage(session.id, {
            text: 'original steer whose response is lost',
            localId: 'duplicate-steer',
            deliveryMode: 'steer'
        })
        await service.sendMessage(session.id, {
            text: 'retry requests queue',
            localId: 'duplicate-steer',
            deliveryMode: 'queue'
        })

        expect(cliEmitted).toHaveLength(2)
        expect(cliEmitted[0]).toMatchObject({
            body: { message: { content: { meta: { deliveryMode: 'steer' } } } }
        })
        expect(cliEmitted[1]).toMatchObject({
            body: { message: { content: { meta: { deliveryMode: 'queue' } } } }
        })
        const rows = store.messages.getUninvokedLocalMessages(session.id)
        expect(rows).toHaveLength(1)
        expect(rows[0]?.content).toMatchObject({
            role: 'user',
            content: { text: 'original steer whose response is lost' },
            meta: { sentFrom: 'webapp', deliveryMode: 'steer' }
        })
    })

    it('downgrades a legacy persisted steer through the mature scheduled scan', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'delivery-mode-mature-pi',
            { path: '/tmp/delivery-mode-mature-pi', host: 'localhost', flavor: 'pi' },
            null,
            'default'
        )
        const publisher = makePublisher()
        const { io, cliEmitted } = makeTrackingIo()
        const service = new MessageService(store, io, publisher as any)
        const scheduledAt = Date.now() - 1_000

        store.messages.addMessage(
            session.id,
            {
                role: 'user',
                content: { type: 'text', text: 'legacy scheduled steer' },
                meta: { sentFrom: 'webapp', deliveryMode: 'steer' }
            },
            'mature-steer',
            scheduledAt
        )

        service.releaseMatureScheduledMessages(Date.now())

        expect(cliEmitted).toHaveLength(1)
        expect(cliEmitted[0]).toMatchObject({
            body: { message: { content: { meta: { deliveryMode: 'queue' } } } }
        })
        expect(store.messages.getUninvokedLocalMessages(session.id)[0]?.content).toMatchObject({
            role: 'user',
            meta: { sentFrom: 'webapp', deliveryMode: 'steer' }
        })
    })

    it('omits non-user rows and leaves already-queued user content unchanged during CLI backfill', () => {
        const store = makeStore()
        const session = makeSession(store, 'delivery-mode-backfill-guards')
        const service = new MessageService(store, makeTrackingIo().io, makePublisher() as any)
        const agentContent = {
            role: 'agent',
            content: { type: 'text', text: 'agent event' },
            meta: { deliveryMode: 'steer', marker: 'keep-agent' }
        }
        const userWithoutMeta = {
            role: 'user',
            content: { type: 'text', text: 'legacy user' }
        }
        const queuedUser = {
            role: 'user',
            content: { type: 'text', text: 'already queued' },
            meta: { sentFrom: 'webapp', deliveryMode: 'queue', marker: 'keep-user' }
        }

        store.messages.addMessage(session.id, agentContent)
        store.messages.addMessage(session.id, userWithoutMeta, 'legacy-user')
        store.messages.addMessage(session.id, queuedUser, 'queued-user')

        const backfill = service.getDeliverableMessagesAfter(session.id, {
            afterSeq: 0,
            limit: 10,
            now: Date.now()
        })

        expect(backfill.map((message) => message.content)).toEqual([
            userWithoutMeta,
            queuedUser
        ])
    })

    it('downgrades forged steer intent for non-Pi sessions and defaults omitted intent to queue', async () => {
        const store = makeStore()
        const session = makeSession(store, 'delivery-mode-non-pi')
        const service = new MessageService(store, makeTrackingIo().io, makePublisher() as any)

        await service.sendMessage(session.id, {
            text: 'forged steer',
            localId: 'non-pi-steer',
            deliveryMode: 'steer'
        })
        await service.sendMessage(session.id, {
            text: 'missing mode',
            localId: 'missing-mode'
        })

        const rows = store.messages.getUninvokedLocalMessages(session.id)
        expect(rows).toHaveLength(2)
        expect(rows.map((row) => {
            const content = row.content as { meta?: { deliveryMode?: unknown } }
            return content.meta?.deliveryMode
        })).toEqual(['queue', 'queue'])
    })

    it('normalizes direct scheduled steer requests to queue', async () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'delivery-mode-pi-scheduled',
            { path: '/tmp/delivery-mode-pi-scheduled', host: 'localhost', flavor: 'pi' },
            null,
            'default'
        )
        const service = new MessageService(store, makeTrackingIo().io, makePublisher() as any)

        await service.sendMessage(session.id, {
            text: 'scheduled steer',
            localId: 'pi-scheduled-steer',
            scheduledAt: Date.now() + 60_000,
            deliveryMode: 'steer'
        })

        expect(store.messages.getUninvokedLocalMessages(session.id)[0]?.content).toMatchObject({
            meta: { deliveryMode: 'queue' }
        })
    })
})

// ---------------------------------------------------------------------------
// releaseMatureScheduledMessages
// ---------------------------------------------------------------------------

describe('MessageService.releaseMatureScheduledMessages', () => {
    function makeTrackingIo(): { io: Server; cliEmitted: unknown[] } {
        const cliEmitted: unknown[] = []
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data)
                    },
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server
        return { io, cliEmitted }
    }

    it('emits mature messages to /cli', async () => {
        const store = makeStore()
        const session = makeSession(store, 'release-emit')
        const publisher = makePublisher()
        const { io, cliEmitted } = makeTrackingIo()

        const now = Date.now()
        const past = now - 1000
        // Insert mature scheduled message directly via store
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'hi' } }, 'local-r', past)

        const service = new MessageService(store, io, publisher as any)
        service.releaseMatureScheduledMessages(now)

        expect(cliEmitted).toHaveLength(1)
    })

    it('emits scheduled-matured once per session for web session-list refresh', async () => {
        const store = makeStore()
        const session = makeSession(store, 'release-sse')
        const publisher = makePublisher()
        const { io } = makeTrackingIo()

        const now = Date.now()
        const past = now - 1000
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'one' } }, 'local-a', past)
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'two' } }, 'local-b', past)

        const service = new MessageService(store, io, publisher as any)
        service.releaseMatureScheduledMessages(now)

        const matured = publisher.events.filter((event) => event.type === 'scheduled-matured')
        expect(matured).toEqual([{ type: 'scheduled-matured', sessionId: session.id }])
    })

    it('does NOT re-emit scheduled-matured on later ticks while CLI ack is pending', async () => {
        const store = makeStore()
        const session = makeSession(store, 'release-sse-no-repeat')
        const publisher = makePublisher()
        const { io } = makeTrackingIo()

        const now = Date.now()
        const past = now - 1000
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'hi' } }, 'local-repeat', past)

        const service = new MessageService(store, io, publisher as any)
        service.releaseMatureScheduledMessages(now)
        service.releaseMatureScheduledMessages(now + 60_000)

        const matured = publisher.events.filter((event) => event.type === 'scheduled-matured')
        expect(matured).toHaveLength(1)
    })

    it('emits scheduled-matured when first scan is long after scheduled_at', async () => {
        const store = makeStore()
        const session = makeSession(store, 'release-sse-late-scan')
        const publisher = makePublisher()
        const { io } = makeTrackingIo()

        const now = Date.now()
        const past = now - 60_000
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'hi' } }, 'local-late', past)

        const service = new MessageService(store, io, publisher as any)
        service.releaseMatureScheduledMessages(now)

        const matured = publisher.events.filter((event) => event.type === 'scheduled-matured')
        expect(matured).toEqual([{ type: 'scheduled-matured', sessionId: session.id }])
    })

    it('does NOT call markMessagesInvoked (pitfall #2 guard): message is re-emitted on next tick', async () => {
        const store = makeStore()
        const session = makeSession(store, 'release-no-mark')
        const publisher = makePublisher()
        const { io, cliEmitted } = makeTrackingIo()

        const now = Date.now()
        const past = now - 1000
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'hi' } }, 'local-nm', past)

        const service = new MessageService(store, io, publisher as any)

        // First tick
        service.releaseMatureScheduledMessages(now)
        expect(cliEmitted).toHaveLength(1)

        // Second tick (simulating hub restart without CLI ack): must re-emit
        service.releaseMatureScheduledMessages(now + 5_000)
        expect(cliEmitted).toHaveLength(2)

        // invoked_at must still be NULL (not marked)
        const msgs = store.messages.getMessages(session.id)
        const msg = msgs.find(m => m.localId === 'local-nm')!
        expect(msg.invokedAt).toBeNull()
    })

    it('does NOT emit future scheduled messages', async () => {
        const store = makeStore()
        const session = makeSession(store, 'release-future')
        const publisher = makePublisher()
        const { io, cliEmitted } = makeTrackingIo()

        const now = Date.now()
        const future = now + 60_000
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'hi' } }, 'local-f', future)

        const service = new MessageService(store, io, publisher as any)
        service.releaseMatureScheduledMessages(now)

        expect(cliEmitted).toHaveLength(0)
    })

    it('does NOT emit already-invoked messages', async () => {
        const store = makeStore()
        const session = makeSession(store, 'release-invoked')
        const publisher = makePublisher()
        const { io, cliEmitted } = makeTrackingIo()

        const now = Date.now()
        const past = now - 1000
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'hi' } }, 'local-inv', past)
        store.messages.markMessagesInvoked(session.id, ['local-inv'], now - 500)

        const service = new MessageService(store, io, publisher as any)
        service.releaseMatureScheduledMessages(now)

        expect(cliEmitted).toHaveLength(0)
    })

    // #10: true cold-start restart simulation — new Store + new MessageService
    // share the same SQLite file, replicating what hub restart actually does.
    it('#10 hub cold-start restart: mature message is re-emitted by new Store+Service (true restart sim)', () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-restart-test-'))
        const dbPath = join(dir, 'test.db')
        let store1: Store | undefined
        let store2: Store | undefined
        try {
            // First "run": write a mature scheduled message to disk
            store1 = new Store(dbPath)
            const session = store1.sessions.getOrCreateSession('restart-test', { path: '/tmp/restart' }, null, 'default')
            const sessionId = session.id
            const now = Date.now()
            const past = now - 2000
            store1.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: 'restart me' } }, 'local-restart', past)

            // Simulate hub shutdown before opening a fresh Store.
            store1.close()
            store1 = undefined

            // Second "run": fresh Store + fresh MessageService (cold start)
            store2 = new Store(dbPath)
            const cliEmitted: unknown[] = []
            const io2 = {
                of: (ns: string) => ({
                    to: (_room: string) => ({
                        emit: (_event: string, data: unknown) => {
                            if (ns === '/cli') cliEmitted.push(data)
                        },
                        timeout: (_ms: number) => ({ emit: () => {} })
                    }),
                    adapter: { rooms: { get: () => undefined } }
                })
            } as unknown as Server
            const publisher2 = { emit: () => {}, events: [] }

            const service2 = new MessageService(store2, io2, publisher2 as any)
            // After cold start, first tick should discover and emit the mature message
            service2.releaseMatureScheduledMessages(now + 5_000)

            expect(cliEmitted).toHaveLength(1)

            // invoked_at must still be null (CLI hasn't acked yet)
            const msgs = store2.messages.getMessages(sessionId)
            const msg = msgs.find(m => m.localId === 'local-restart')!
            expect(msg.invokedAt).toBeNull()
        } finally {
            store2?.close()
            store1?.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })
})

// ---------------------------------------------------------------------------
// Berry Bot R4: session-end sweep must not stamp mature scheduled rows
// ---------------------------------------------------------------------------

describe('MessageService queued-message preservation and replay', () => {
    function makeNoopIo(): Server {
        return {
            of: (_ns: string) => ({
                to: (_room: string) => ({
                    emit: () => {},
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server
    }

    function makeTrackingIo(): { io: Server; cliEmitted: unknown[] } {
        const cliEmitted: unknown[] = []
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data)
                    },
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server
        return { io, cliEmitted }
    }

    it('mature scheduled row stays uninvoked and is emitted by the next mature scan', () => {
        const store = makeStore()
        const session = makeSession(store, 'r4-mature-replay')
        const publisher = makePublisher()
        const now = Date.now()
        const past = now - 1000

        store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'mature scheduled' } },
            'local-mature',
            past
        )

        // Scheduled rows are excluded from immediate replay; mature scan owns delivery.
        const { io: ioImm, cliEmitted: immEmitted } = makeTrackingIo()
        const serviceImm = new MessageService(store, ioImm, publisher as any)
        expect(serviceImm.replayImmediateQueuedMessages(session.id)).toBe(0)
        expect(immEmitted).toHaveLength(0)

        const stillQueued = store.messages.getUninvokedLocalMessages(session.id)
        expect(stillQueued.find((m) => m.localId === 'local-mature')?.invokedAt).toBeNull()

        const { io, cliEmitted } = makeTrackingIo()
        const service2 = new MessageService(store, io, publisher as any)
        service2.releaseMatureScheduledMessages(now)
        expect(cliEmitted).toHaveLength(1)
    })

    it('mature scheduled row already emitted but not yet acked stays uninvoked and is re-emitted on the next tick', () => {
        // R4 race scenario B: mature scan emits at T+0, CLI dies before sending
        // messages-consumed. Only a real CLI ACK writes invoked_at, so the next
        // mature-scan tick re-emits the row.
        const store = makeStore()
        const session = makeSession(store, 'r4-emit-noack-replay')
        const publisher = makePublisher()
        const now = Date.now()
        const past = now - 1000

        store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'emit-noack' } },
            'local-noack',
            past
        )

        const { io: io1, cliEmitted: emitted1 } = makeTrackingIo()
        const service1 = new MessageService(store, io1, publisher as any)
        service1.releaseMatureScheduledMessages(now)
        expect(emitted1).toHaveLength(1)
        expect(
            store.messages.getUninvokedLocalMessages(session.id)
                .find(m => m.localId === 'local-noack')?.invokedAt
        ).toBeNull()

        const { io: io2, cliEmitted: emitted2 } = makeTrackingIo()
        const service2 = new MessageService(store, io2, publisher as any)
        service2.releaseMatureScheduledMessages(now + 5000)
        expect(emitted2).toHaveLength(1)
    })

    it('ordinary, peer, bot, job-wake, and session-task immediate rows all stay uninvoked until real ACK and replay on re-attach', () => {
        const store = makeStore()
        const session = makeSession(store, 'all-immediate-replay')
        const publisher = makePublisher()
        const now = Date.now()
        const localIds = [
            'local-ordinary',
            'ping-peer-abc123',
            'berry-receipt:r1',
            'berry-item-comment:7',
            'berry-worker-request:w:r',
            'berry-bot-kickoff:b1',
            'berry-job-wake:batch:claim-abc',
            'berry-task:11111111-1111-1111-1111-111111111111:1'
        ]
        for (const localId of localIds) {
            store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: localId }, meta: { sentFrom: 'webapp' } },
                localId
            )
        }

        // Every unconsumed row stays queued and is replayed when the CLI attaches.
        const { io, cliEmitted } = makeTrackingIo()
        const service = new MessageService(store, io, publisher as any)
        expect(service.replayImmediateQueuedMessages(session.id)).toBe(localIds.length)
        expect(cliEmitted).toHaveLength(localIds.length)
        expect(store.messages.getUninvokedLocalMessages(session.id).map((m) => m.localId)).toEqual(localIds)

        // Only a real runtime ACK stamps invoked_at and retires each row from replay.
        store.messages.markMessagesInvoked(session.id, localIds, now + 1000)
        expect(store.messages.getUninvokedLocalMessages(session.id)).toHaveLength(0)
        expect(service.replayImmediateQueuedMessages(session.id)).toBe(0)
    })

    it('duplicate ACK on a peer row preserves the original consumption timestamp (first-write-wins)', () => {
        const store = makeStore()
        const session = makeSession(store, 'peer-dup-ack')
        const now = Date.now()

        store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'peer nudge' } },
            'ping-peer-dup1'
        )

        // Actual hub consumption: first ACK stamps invoked_at.
        store.messages.markMessagesInvoked(session.id, ['ping-peer-dup1'], now)
        const first = store.messages.getMessages(session.id)
            .find((m) => m.localId === 'ping-peer-dup1')?.invokedAt
        expect(first).toBe(now)

        // Duplicate/late ACK must not move the timestamp.
        store.messages.markMessagesInvoked(session.id, ['ping-peer-dup1'], now + 60_000)
        expect(
            store.messages.getMessages(session.id)
                .find((m) => m.localId === 'ping-peer-dup1')?.invokedAt
        ).toBe(now)
    })

    it('future scheduled (scheduled_at > now) is neither released early nor included in immediate replay', () => {
        const store = makeStore()
        const session = makeSession(store, 'r4-future-replay')
        const publisher = makePublisher()
        const now = Date.now()
        const future = now + 60_000

        store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'future' } },
            'local-future',
            future
        )

        const { io, cliEmitted } = makeTrackingIo()
        const service = new MessageService(store, io, publisher as any)
        expect(service.replayImmediateQueuedMessages(session.id)).toBe(0)
        expect(service.releaseMatureScheduledMessages(now)).toEqual([])
        expect(cliEmitted).toHaveLength(0)

        const stillQueued = store.messages.getUninvokedLocalMessages(session.id)
        expect(stillQueued.find((m) => m.localId === 'local-future')?.invokedAt).toBeNull()
    })

    it('releaseMatureScheduledMessages reports the sessions it emitted to', () => {
        const store = makeStore()
        const released = makeSession(store, 'mature-released')
        const held = makeSession(store, 'mature-held')
        const future = makeSession(store, 'mature-future')
        const now = Date.now()

        for (const [session, localId, scheduledAt] of [
            [released, 'mature-a', now - 60_000],
            [released, 'mature-b', now - 1_000],
            [held, 'mature-held', now - 1_000],
            [future, 'mature-future', now + 60_000]
        ] as const) {
            store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: localId } },
                localId,
                scheduledAt
            )
        }

        const service = new MessageService(store, makeNoopIo(), makePublisher() as any)
        expect(service.releaseMatureScheduledMessages(now, new Set([held.id]))).toEqual([released.id])
        expect(service.releaseMatureScheduledMessages(now)).toEqual([released.id, held.id])
        // Once the CLI acknowledged every mature row there is nothing left to report.
        store.messages.markMessagesInvoked(released.id, ['mature-a', 'mature-b'], now)
        store.messages.markMessagesInvoked(held.id, ['mature-held'], now)
        expect(service.releaseMatureScheduledMessages(now)).toEqual([])
    })

    it('an enveloped user prompt with a lost ack is replayed on re-attach and stays uninvoked until real ACK', () => {
        // Role detection must match the sibling delivery logic: some rows carry the
        // role inside an envelope ({message: …}, {data:{message}}, {payload:{message}})
        // rather than at the top level, and unwrapRoleWrappedRecordEnvelope is the
        // one unwrapper both paths should agree on.
        const store = makeStore()
        const session = makeSession(store, 'r4-enveloped-replay')
        const { io, cliEmitted } = makeTrackingIo()
        const service = new MessageService(store, io, makePublisher() as any)

        const enveloped = { message: { role: 'user', content: { type: 'text', text: 'enveloped prompt' } } }
        store.messages.addMessage(session.id, enveloped, 'enveloped-lost-ack')

        // Replay delivers it to the CLI room like any queued prompt, without stamping invoked_at.
        expect(service.replayImmediateQueuedMessages(session.id)).toBe(1)
        expect(cliEmitted).toHaveLength(1)
        expect(store.messages.getLocalMessageStates(session.id, ['enveloped-lost-ack'])[0]?.invokedAt).toBeNull()
    })

    it('attach-time replay skips agent session-event rows and preserves their original position', () => {
        const store = makeStore()
        const session = makeSession(store, 'r4-enveloped-replay-excludes-events')
        const { io, cliEmitted } = makeTrackingIo()
        const service = new MessageService(store, io, makePublisher() as any)
        const oldCreated = Date.now() - 2 * 24 * 60 * 60 * 1000

        store.messages.addMessage(
            session.id,
            { role: 'agent', content: { id: 'e1', type: 'event', data: { type: 'message', message: '📦 Compaction started' } } },
            'opencode:ses_x:compaction:msg_1:started',
            undefined,
            oldCreated
        )

        expect(service.replayImmediateQueuedMessages(session.id)).toBe(0)
        expect(cliEmitted).toHaveLength(0)
        // The event row itself is untouched — still stored, still uninvoked at its original timestamp.
        const row = store.messages.getMessages(session.id).find((m) => m.localId === 'opencode:ses_x:compaction:msg_1:started')
        expect(row?.invokedAt).toBeNull()
        expect(row?.createdAt).toBe(oldCreated)
    })
})

it('preserves live confirmation state when an idempotent send repeats the same durable input', async () => {
    const store = makeStore()
    const session = makeSession(store, 'duplicate-pending-input')
    const events: SyncEvent[] = []
    const service = new MessageService(store, {} as Server, { emit(event: SyncEvent) { events.push(event) } } as EventPublisher)
    const message = store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'correction' } }, 'same-local')
    store.messages.setMessagesDeliveryState(session.id, ['same-local'], 'dispatching')
    try {
        await service.sendMessage(session.id, { text: 'correction', localId: 'same-local' })
        const event = events.find(item => item.type === 'message-received')
        if (!event || event.type !== 'message-received') throw new Error('missing message echo')
        expect(event.message).toMatchObject({ id: message.id, localId: 'same-local', invokedAt: null, deliveryState: 'indeterminate', deliveryPending: true })
        expect(store.messages.countMessages(session.id)).toBe(1)
        expect(store.messages.lookupQueuedMessage(session.id, message.id).status).toBe('dispatching')
    } finally { store.close() }
})

describe('observed read revision receipts', () => {
    it('latest and completed catch-up receipt cover only their observed head', () => {
        const store = makeStore()
        try {
            const { id } = makeSession(store, 'read-receipt')
            const reply = (text: string) => ({ role: 'agent', content: { type: 'codex', data: { type: 'message', message: text } } })
            store.messages.addMessage(id, reply('one'), 'one', null, 1)
            const service = new MessageService(store, makeIo(() => {}), makePublisher() as unknown as EventPublisher)
            const first = service.getMessagesPage(id, { limit: 1 })
            expect(first.page.readThroughRevision).toBe(1)
            const after = { at: first.page.snapshotHeadAt!, seq: first.page.snapshotHeadSeq! }
            store.messages.addMessage(id, reply('two'), 'two', null, 2)
            store.messages.addMessage(id, reply('three'), 'three', null, 3)
            const partial = service.getMessagesPage(id, { limit: 1, after })
            expect(partial.page.hasMore).toBe(true)
            expect(partial.page.readThroughRevision).toBeUndefined()
            const until = { at: partial.page.snapshotHeadAt!, seq: partial.page.snapshotHeadSeq! }
            store.messages.addMessage(id, reply('concurrent'), 'four', null, 4)
            const bounded = service.getMessagesPage(id, { limit: 20, after, until })
            expect(bounded.page.readThroughRevision).toBeUndefined()
            expect(service.getMessagesPage(id, { limit: 20, after }).page.readThroughRevision).toBe(4)
            expect(service.getMessagesPage(id, { limit: 20, before: until }).page.readThroughRevision).toBeUndefined()
            expect(first.page.readThroughRevision).toBe(1)
        } finally { store.close() }
    })
})

describe('tool-call upsert write skip', () => {
    function toolCallContent(callId: string, fields: { input?: unknown; status?: string } = {}): unknown {
        return {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: {
                    type: 'tool-call',
                    callId,
                    name: 'Bash',
                    ...(fields.input !== undefined ? { input: fields.input } : {}),
                    ...(fields.status !== undefined ? { status: fields.status } : {})
                }
            }
        }
    }

    it('does not rewrite the row when a re-emitted tick changes nothing', () => {
        const store = makeStore()
        const session = makeSession(store, 'toolcall-noop-tick')

        const first = store.messages.upsertToolCallMessage(session.id, toolCallContent('call-1', { input: { command: 'ls' }, status: 'in_progress' }), 'call-1')
        const repeat = store.messages.upsertToolCallMessage(session.id, toolCallContent('call-1', { input: { command: 'ls' }, status: 'in_progress' }), 'call-1')

        expect(repeat.updated).toBe(true)
        expect(repeat.message.id).toBe(first.message.id)
        expect(store.messages.getAllMessages(session.id)).toHaveLength(1)
        store.close()
    })
})

// ---------------------------------------------------------------------------
// deliverQueuedMessageNow ("send now" recovery for abort-stranded rows)
// ---------------------------------------------------------------------------

describe('MessageService sessionsWithWaitingQueuedMessages', () => {
    it('names only the sessions that still have a deliverable immediate prompt, and honours the caller\'s skip set', () => {
        const store = makeStore()
        const waiting = makeSession(store, 'waiting-queued')
        const settled = makeSession(store, 'already-answered')
        store.messages.addMessage(waiting.id, { role: 'user', content: { type: 'text', text: 'still waiting' } }, 'wait-q')
        store.messages.addMessage(settled.id, { role: 'user', content: { type: 'text', text: 'asked' } }, 'asked-q')
        store.messages.setMessagesDeliveryState(settled.id, ['asked-q'], 'indeterminate')
        const service = new MessageService(store, makeIo(ack => ack(null, [{ removed: false }])), makePublisher() as unknown as EventPublisher)
        expect(service.sessionsWithWaitingQueuedMessages(new Set())).toEqual([waiting.id])
        // An archived / stopped session is skipped by the caller and must not be woken.
        expect(service.sessionsWithWaitingQueuedMessages(new Set([waiting.id]))).toEqual([])
        store.close()
    })
})

describe('MessageService redeliverAbsentMessages', () => {
    it('hands an absent row back to the sole CLI socket on its own, and stamps it dispatching', async () => {
        const store = makeStore()
        const session = makeSession(store, 'absent-redeliver')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'gone' } }, 'absent-q')
        store.messages.setMessagesDeliveryState(session.id, ['absent-q'], 'indeterminate')
        store.messages.markMessagesVerified(session.id, 'absent-q', 'absent', Date.now())
        let emits = 0
        const service = new MessageService(store, makeIo(ack => {
            emits += 1
            ack(null, [{ removed: false, accepted: true }])
        }), makePublisher() as unknown as EventPublisher)
        expect(await service.redeliverAbsentMessages(session.id)).toBe(1)
        expect(emits).toBe(1)
        expect(store.messages.lookupQueuedMessage(session.id, 'absent-q').status).toBe('dispatching')
        // Budget: the next call inside the backoff window does nothing.
        expect(await service.redeliverAbsentMessages(session.id)).toBe(0)
        store.close()
    })

    it('never touches a row that is merely queued, indeterminate, or lost', async () => {
        const store = makeStore()
        const session = makeSession(store, 'absent-only')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'still queued' } }, 'queued-q')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'unknown' } }, 'indeterminate-q')
        store.messages.setMessagesDeliveryState(session.id, ['indeterminate-q'], 'indeterminate')
        store.messages.markMessagesVerified(session.id, 'indeterminate-q', 'unknown', Date.now())
        let emits = 0
        const service = new MessageService(store, makeIo(ack => {
            emits += 1
            ack(null, [{ removed: false, accepted: true }])
        }), makePublisher() as unknown as EventPublisher)
        expect(await service.redeliverAbsentMessages(session.id)).toBe(0)
        expect(emits).toBe(0)
        expect(store.messages.lookupQueuedMessage(session.id, 'queued-q').status).toBe('queued')
        expect(store.messages.lookupQueuedMessage(session.id, 'indeterminate-q').status).toBe('indeterminate')
        store.close()
    })

    it('does nothing without exactly one CLI socket in the room', async () => {
        const store = makeStore()
        const session = makeSession(store, 'absent-offline')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'gone' } }, 'absent-q')
        store.messages.setMessagesDeliveryState(session.id, ['absent-q'], 'indeterminate')
        store.messages.markMessagesVerified(session.id, 'absent-q', 'absent', Date.now())
        const service = new MessageService(store, makeIo(ack => { ack(null, [{ removed: false, accepted: true }]) }, 0), makePublisher() as unknown as EventPublisher)
        expect(await service.redeliverAbsentMessages(session.id)).toBe(0)
        expect(store.messages.lookupQueuedMessage(session.id, 'absent-q').status).toBe('indeterminate')
        store.close()
    })
})

describe('MessageService deliverQueuedMessageNow', () => {
    it('force re-delivers a stranded queued row the CLI no longer holds (post-abort DSH shape)', async () => {
        const store = makeStore()
        const session = makeSession(store, 'deliver-stranded')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'stranded' } }, 'stranded-q')
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            if (calls === 1) {
                // Cancel-ack: the CLI no longer holds the row in memory.
                ack(null, [{ removed: false }])
            } else {
                // Forced re-delivery bypasses the message-id dedup.
                ack(null, [{ removed: false, accepted: true }])
            }
        }), makePublisher() as unknown as EventPublisher)
        expect(await service.deliverQueuedMessageNow(session.id, 'stranded-q'))
            .toEqual({ status: 'delivered', localId: 'stranded-q' })
        expect(calls).toBe(2)
        // The row stays queued; invocation is stamped later via messages-consumed.
        expect(store.messages.lookupQueuedMessage(session.id, 'stranded-q').status).toBe('dispatching')
        store.close()
    })

    it('re-accepts a row the CLI still holds in memory (post-abort Claude shape)', async () => {
        const store = makeStore()
        const session = makeSession(store, 'deliver-held')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'held' } }, 'held-q')
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            ack(null, calls === 1 ? [{ removed: true }] : [{ removed: false, accepted: true }])
        }), makePublisher() as unknown as EventPublisher)
        expect(await service.deliverQueuedMessageNow(session.id, 'held-q'))
            .toEqual({ status: 'delivered', localId: 'held-q' })
        expect(store.messages.lookupQueuedMessage(session.id, 'held-q').status).toBe('dispatching')
        store.close()
    })

    it('returns unavailable and never emits when no CLI socket is in the room', async () => {
        const store = makeStore()
        const session = makeSession(store, 'deliver-offline')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'offline' } }, 'off-q')
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            ack(null, [{ removed: false, accepted: true }])
        }, 0), makePublisher() as unknown as EventPublisher)
        expect(await service.deliverQueuedMessageNow(session.id, 'off-q'))
            .toEqual({ status: 'unavailable', localId: 'off-q' })
        expect(calls).toBe(0)
        expect(store.messages.lookupQueuedMessage(session.id, 'off-q').status).toBe('queued')
        store.close()
    })

    it('keeps the row queued when the CLI does not accept the forced emit', async () => {
        const store = makeStore()
        const session = makeSession(store, 'deliver-refused')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'refused' } }, 'refused-q')
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            ack(null, calls === 1 ? [{ removed: false }] : [{ removed: false, accepted: false }])
        }), makePublisher() as unknown as EventPublisher)
        expect(await service.deliverQueuedMessageNow(session.id, 'refused-q'))
            .toEqual({ status: 'unavailable', localId: 'refused-q' })
        // Refusal never degrades the row to indeterminate — it was safely queued.
        expect(store.messages.lookupQueuedMessage(session.id, 'refused-q').status).toBe('queued')
        store.close()
    })

    it('reports invoked when the row was already consumed', async () => {
        const store = makeStore()
        const session = makeSession(store, 'deliver-done')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'done' } }, 'done-q')
        store.messages.markMessagesInvoked(session.id, ['done-q'], Date.now())
        const service = new MessageService(store, makeIo(ack => ack(null, [{ removed: false, accepted: true }])), makePublisher() as unknown as EventPublisher)
        const result = await service.deliverQueuedMessageNow(session.id, 'done-q')
        expect(result.status).toBe('invoked')
        if (result.status === 'invoked') {
            expect(result.message.localId).toBe('done-q')
        }
        store.close()
    })

    it('refuses future-scheduled rows', async () => {
        const store = makeStore()
        const session = makeSession(store, 'deliver-scheduled')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'later' } }, 'sched-q', Date.now() + 60_000)
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            ack(null, [{ removed: false, accepted: true }])
        }), makePublisher() as unknown as EventPublisher)
        expect(await service.deliverQueuedMessageNow(session.id, 'sched-q'))
            .toEqual({ status: 'scheduled', localId: 'sched-q' })
        expect(calls).toBe(0)
        store.close()
    })

    it('waits for an in-flight deliver-now and resolves the cancel against the final state', async () => {
        const store = makeStore()
        const session = makeSession(store, 'deliver-cancel-race')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'race' } }, 'cr-q')
        let release: () => void = () => {}
        const gate = new Promise<void>(resolve => { release = resolve })
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            if (calls === 1) {
                void gate.then(() => ack(null, [{ removed: false }]))
                return
            }
            ack(null, [{ removed: false, accepted: true }])
        }), makePublisher() as unknown as EventPublisher)
        const delivering = service.deliverQueuedMessageNow(session.id, 'cr-q')
        // The cancel arrives mid-probe and WAITS for the delivery to settle
        // instead of returning a deferral the caller must retry.
        const cancelling = service.cancelQueuedMessage(session.id, 'cr-q')
        release()
        expect(await delivering).toEqual({ status: 'delivered', localId: 'cr-q' })
        // Admission stamped the row dispatching; the waited cancel then probes
        // it and reports the in-flight semantics (busy keeps the row for the
        // consumption ack or a later explicit resolution).
        const cancelOutcome = await cancelling
        expect(['busy', 'cancelled']).toContain(cancelOutcome.status)
        // Probe could not prove CLI removal -> durable unknown, not deletion.
        expect(store.messages.lookupQueuedMessage(session.id, 'cr-q').status).toBe('indeterminate')
        store.close()
    })

    it('serializes concurrent clicks on the same row', async () => {
        const store = makeStore()
        const session = makeSession(store, 'deliver-race')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'race' } }, 'race-q')
        let release: () => void = () => {}
        const gate = new Promise<void>(resolve => { release = resolve })
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            if (calls === 1) {
                void gate.then(() => ack(null, [{ removed: false }]))
                return
            }
            ack(null, [{ removed: false, accepted: true }])
        }), makePublisher() as unknown as EventPublisher)
        const first = service.deliverQueuedMessageNow(session.id, 'race-q')
        const second = await service.deliverQueuedMessageNow(session.id, 'race-q')
        expect(second).toEqual({ status: 'busy', localId: 'race-q' })
        release()
        expect(await first).toEqual({ status: 'delivered', localId: 'race-q' })
        store.close()
    })

    it('returns unavailable without emitting when the CLI reports the row is mid-dispatch (in-flight)', async () => {
        const store = makeStore()
        const session = makeSession(store, 'deliver-inflight')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'busy row' } }, 'inflight-q')
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            ack(null, [{ removed: false, inFlight: true }])
        }), makePublisher() as unknown as EventPublisher)
        expect(await service.deliverQueuedMessageNow(session.id, 'inflight-q'))
            .toEqual({ status: 'unavailable', localId: 'inflight-q' })
        expect(calls).toBe(1)
        expect(store.messages.lookupQueuedMessage(session.id, 'inflight-q').status).toBe('indeterminate')
        store.close()
    })

    it('returns unavailable when the cancel-ack round-trip times out', async () => {
        const store = makeStore()
        const session = makeSession(store, 'deliver-timeout')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'timeout row' } }, 'timeout-q')
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            ack(new Error('socket timeout'), [])
        }), makePublisher() as unknown as EventPublisher)
        expect(await service.deliverQueuedMessageNow(session.id, 'timeout-q'))
            .toEqual({ status: 'unavailable', localId: 'timeout-q' })
        expect(calls).toBe(1)
        expect(store.messages.lookupQueuedMessage(session.id, 'timeout-q').status).toBe('queued')
        store.close()
    })

    it('rejects shared concurrent-client sessions before any cancel probe leaves the hub', async () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession('deliver-shared', { capabilities: { concurrentClients: true } }, null, 'default')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'shared row' } }, 'shared-deliver-q')
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            ack(null, [{ removed: false }])
        }), makePublisher() as unknown as EventPublisher)
        expect(await service.deliverQueuedMessageNow(session.id, 'shared-deliver-q'))
            .toEqual({ status: 'unavailable', localId: 'shared-deliver-q' })
        // Zero emits — not even the cancel-ack probe: the worker multiplexes
        // several clients, and a cancel could disrupt another client's turn.
        expect(calls).toBe(0)
        expect(store.messages.lookupQueuedMessage(session.id, 'shared-deliver-q').status).toBe('queued')
        store.close()
    })

    it('returns unavailable for indeterminate rows — the retry affordance owns those', async () => {
        const store = makeStore()
        const session = makeSession(store, 'deliver-indeterminate')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'unknown row' } }, 'unknown-q')
        store.messages.setMessagesDeliveryState(session.id, ['unknown-q'], 'indeterminate')
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            ack(null, [{ removed: false, accepted: true }])
        }), makePublisher() as unknown as EventPublisher)
        expect(await service.deliverQueuedMessageNow(session.id, 'unknown-q'))
            .toEqual({ status: 'unavailable', localId: 'unknown-q' })
        expect(calls).toBe(0)
        expect(store.messages.lookupQueuedMessage(session.id, 'unknown-q').status).toBe('indeterminate')
        store.close()
    })

    it('sends the forced retry only to the socket that answered the cancel probe', async () => {
        const store = makeStore()
        const session = makeSession(store, 'deliver-targeted')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'targeted' } }, 'targeted-q')
        const targets: string[] = []
        let calls = 0
        const broadcastRoom = {
            timeout: (_ms: number) => ({
                emit: (_event: string, _data: unknown, callback: AckCallback) => {
                    calls += 1
                    callback(null, calls === 1
                        ? [{ removed: false, socketId: 'socket-0' }]
                        : [{ removed: false, accepted: true }])
                }
            }),
            emit: () => {}
        }
        const io = {
            of: (_ns: string) => ({
                to: (target: string) => {
                    targets.push(target)
                    return broadcastRoom
                },
                adapter: { rooms: { get: () => new Set(['socket-0']) } }
            })
        } as unknown as Server
        const service = new MessageService(store, io, makePublisher() as unknown as EventPublisher)
        expect(await service.deliverQueuedMessageNow(session.id, 'targeted-q'))
            .toEqual({ status: 'delivered', localId: 'targeted-q' })
        // The probe and the forced retry both address the server-selected
        // answering socket — never the room, whose membership can change
        // between the two emits.
        expect(targets).toEqual(['socket-0', 'socket-0'])
        store.close()
    })

    it('targets the server-selected socket even when the client reports a different one', async () => {
        const store = makeStore()
        const session = makeSession(store, 'deliver-legacy-ack')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'legacy' } }, 'legacy-q')
        const targets: string[] = []
        let calls = 0
        const broadcastRoom = {
            timeout: (_ms: number) => ({
                emit: (_event: string, _data: unknown, callback: AckCallback) => {
                    calls += 1
                    callback(null, calls === 1
                        ? [{ removed: false, socketId: 'client-claimed-other' }]
                        : [{ removed: false, accepted: true }])
                }
            }),
            emit: () => {}
        }
        const io = {
            of: (_ns: string) => ({
                to: (target: string) => {
                    targets.push(target)
                    return broadcastRoom
                },
                adapter: { rooms: { get: () => new Set(['socket-0']) } }
            })
        } as unknown as Server
        const service = new MessageService(store, io, makePublisher() as unknown as EventPublisher)
        expect(await service.deliverQueuedMessageNow(session.id, 'legacy-q'))
            .toEqual({ status: 'delivered', localId: 'legacy-q' })
        // The client-reported socketId is never trusted for targeting: both
        // emits go to the socket the server selected for the probe.
        expect(targets).toEqual(['socket-0', 'socket-0'])
        store.close()
    })

    it('refuses the forced retry when the answering socket left the room before it', async () => {
        const store = makeStore()
        const session = makeSession(store, 'deliver-stale-responder')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'stale' } }, 'stale-q')
        const targets: string[] = []
        let calls = 0
        const broadcastRoom = {
            timeout: (_ms: number) => ({
                emit: (_event: string, _data: unknown, callback: AckCallback) => {
                    calls += 1
                    callback(null, calls === 1
                        ? [{ removed: false }]
                        : [{ removed: false, accepted: true }])
                }
            }),
            emit: () => {}
        }
        // socket-0 answers the per-socket probe, then leaves the room; the
        // membership recheck before the retry finds it gone.
        const io = {
            of: (_ns: string) => ({
                to: (target: string) => {
                    targets.push(target)
                    return broadcastRoom
                },
                adapter: { rooms: { get: () => (calls === 0 ? new Set(['socket-0']) : new Set<string>()) } }
            })
        } as unknown as Server
        const service = new MessageService(store, io, makePublisher() as unknown as EventPublisher)
        expect(await service.deliverQueuedMessageNow(session.id, 'stale-q'))
            .toEqual({ status: 'unavailable', localId: 'stale-q' })
        // Only the per-socket probe left the hub; the vanished socket got nothing.
        expect(calls).toBe(1)
        expect(targets).toEqual(['socket-0'])
        store.close()
    })

    it('refuses the forced retry when another socket joins before it', async () => {
        const store = makeStore()
        const session = makeSession(store, 'deliver-legacy-joined')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'joined' } }, 'joined-q')
        let calls = 0
        const broadcastRoom = {
            timeout: (_ms: number) => ({
                emit: (_event: string, _data: unknown, callback: AckCallback) => {
                    calls += 1
                    callback(null, calls === 1
                        ? [{ removed: false }]
                        : [{ removed: false, accepted: true }])
                }
            }),
            emit: () => {}
        }
        // One socket at entry (the cliCount gate); a second joins after the
        // probe. The probed runner is no longer the sole room member, so the
        // multi-client semantics the probe never validated must not receive a
        // forced copy.
        const io = {
            of: (_ns: string) => ({
                to: (target: string) => broadcastRoom,
                adapter: { rooms: { get: () => new Set(calls === 0 ? ['socket-0'] : ['socket-0', 'socket-1']) } }
            })
        } as unknown as Server
        const service = new MessageService(store, io, makePublisher() as unknown as EventPublisher)
        expect(await service.deliverQueuedMessageNow(session.id, 'joined-q'))
            .toEqual({ status: 'unavailable', localId: 'joined-q' })
        expect(calls).toBe(1)
        store.close()
    })

    it('refuses deliver-now when a queued OpenCode /clear sits ahead of the target', async () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession('deliver-clear-order', { path: '/tmp/deliver-clear-order', flavor: 'opencode' }, null, 'default')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: '/clear' } }, 'clear-q')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'after the clear' } }, 'after-q')
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            ack(null, calls === 1 ? [{ removed: false }] : [{ removed: false, accepted: true }])
        }), makePublisher() as unknown as EventPublisher)
        // Force-delivering the follow-up would let it jump the pending
        // /clear; nothing leaves the hub.
        expect(await service.deliverQueuedMessageNow(session.id, 'after-q'))
            .toEqual({ status: 'unavailable', localId: 'after-q' })
        expect(calls).toBe(0)
        expect(store.messages.lookupQueuedMessage(session.id, 'after-q').status).toBe('queued')
        // The /clear row itself is never force-delivered: the runner's
        // normal release path owns the clear transition.
        expect(await service.deliverQueuedMessageNow(session.id, 'clear-q'))
            .toEqual({ status: 'unavailable', localId: 'clear-q' })
        expect(calls).toBe(0)
        store.close()
    })

    it('refuses rows queued before an OpenCode /clear too — forced delivery would cross the boundary', async () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession('deliver-clear-before', { path: '/tmp/deliver-clear-before', flavor: 'opencode' }, null, 'default')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'before the clear' } }, 'before-q')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: '/CLEAR now' } }, 'clear-q')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'after the clear' } }, 'after-q')
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            ack(null, [{ removed: false, accepted: true }])
        }), makePublisher() as unknown as EventPublisher)
        // A prompt before the clear would be re-enqueued behind the runner's
        // isolated clear batch — silently crossing the boundary — so every
        // row is refused until the clear transitions through the normal path.
        expect(await service.deliverQueuedMessageNow(session.id, 'before-q'))
            .toEqual({ status: 'unavailable', localId: 'before-q' })
        expect(await service.deliverQueuedMessageNow(session.id, 'after-q'))
            .toEqual({ status: 'unavailable', localId: 'after-q' })
        expect(calls).toBe(0)
        store.close()
    })

    it('lets deliver-now pass for non-OpenCode flavors with a queued /clear-shaped row', async () => {
        const store = makeStore()
        const session = makeSession(store, 'deliver-clear-claude')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: '/clear' } }, 'c-clear-q')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'plain follow-up' } }, 'c-after-q')
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            ack(null, calls === 1 ? [{ removed: false }] : [{ removed: false, accepted: true }])
        }), makePublisher() as unknown as EventPublisher)
        expect(await service.deliverQueuedMessageNow(session.id, 'c-after-q'))
            .toEqual({ status: 'delivered', localId: 'c-after-q' })
        expect(calls).toBe(2)
        store.close()
    })
    it('refuses when an OpenCode /clear arrives while the probe is in flight', async () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession('deliver-clear-during-probe', { path: '/tmp/x', flavor: 'opencode' }, null, 'default')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'prompt' } }, 'during-q')
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            if (calls === 1) {
                // The clear lands while the probe is awaiting its ack.
                store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: '/clear' } }, 'late-clear-q')
                ack(null, [{ removed: false }])
                return
            }
            ack(null, [{ removed: false, accepted: true }])
        }), makePublisher() as unknown as EventPublisher)
        expect(await service.deliverQueuedMessageNow(session.id, 'during-q'))
            .toEqual({ status: 'unavailable', localId: 'during-q' })
        expect(calls).toBe(1)
        store.close()
    })

    it('refuses deliver-now for a queued OpenCode /compact row', async () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession('deliver-compact', { path: '/tmp/x', flavor: 'opencode' }, null, 'default')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: '/compact' } }, 'compact-q')
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            ack(null, [{ removed: false, accepted: true }])
        }), makePublisher() as unknown as EventPublisher)
        expect(await service.deliverQueuedMessageNow(session.id, 'compact-q'))
            .toEqual({ status: 'unavailable', localId: 'compact-q' })
        expect(calls).toBe(0)
        store.close()
    })

    it('rolls back an admitted copy when the sole-member invariant breaks during the retry emit', async () => {
        const store = makeStore()
        const session = makeSession(store, 'deliver-rollback')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'rollback' } }, 'rb-q')
        let calls = 0
        const timeouts: number[] = []
        const broadcastRoom = {
            timeout: (ms: number) => {
                timeouts.push(ms)
                return {
                    emit: (_event: string, _data: unknown, callback: AckCallback) => {
                        calls += 1
                        // 1 = probe, 2 = retry (accepted), 3/4 = rollback cancel
                        // fan-out to both sockets now in the room.
                        callback(null, calls === 1
                            ? [{ removed: false }]
                            : [{ removed: false, accepted: true }])
                    }
                }
            },
            emit: () => {}
        }
        // socket-0 alone at entry and probe; socket-1 joins before the retry
        // emit resolves, breaking the sole-member invariant at admission.
        const io = {
            of: (_ns: string) => ({
                to: () => broadcastRoom,
                adapter: { rooms: { get: () => new Set(calls <= 1 ? ['socket-0'] : ['socket-0', 'socket-1']) } }
            })
        } as unknown as Server
        const service = new MessageService(store, io, makePublisher() as unknown as EventPublisher)
        expect(await service.deliverQueuedMessageNow(session.id, 'rb-q'))
            .toEqual({ status: 'unavailable', localId: 'rb-q' })
        // Probe + retry + rollback cancel fan-out all left the hub; the row
        // reads as still queued to the caller.
        expect(calls).toBe(4)
        expect(timeouts).toEqual([2000, 5000, 2000, 2000])
        expect(store.messages.lookupQueuedMessage(session.id, 'rb-q').status).toBe('queued')
        store.close()
    })

    it('a cancel that waited through a failed delivery lands on the queued row', async () => {
        const store = makeStore()
        const session = makeSession(store, 'deliver-deferred-cancel')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'defer' } }, 'dc-q')
        let release: () => void = () => {}
        const gate = new Promise<void>(resolve => { release = resolve })
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            if (calls === 1) {
                void gate.then(() => ack(null, [{ removed: false }]))
                return
            }
            ack(null, [{ removed: false, accepted: false }])
        }), makePublisher() as unknown as EventPublisher)
        const delivering = service.deliverQueuedMessageNow(session.id, 'dc-q')
        const cancelling = service.cancelQueuedMessage(session.id, 'dc-q')
        release()
        expect(await delivering).toEqual({ status: 'unavailable', localId: 'dc-q' })
        // The row stayed queued after the refused emit; the waited cancel now
        // probes it. Without a flavor queue in this harness the probe reads
        // not-found, so the row moves to the explicit-resolution state and the
        // response reports busy — the FINAL outcome reaches the caller.
        const outcome = await cancelling
        expect(outcome.status).toBe('busy')
        expect(store.messages.lookupQueuedMessage(session.id, 'dc-q').status).toBe('indeterminate')
        store.close()
    })

    it('a cancel that waited through a successful delivery probes the admitted copy', async () => {
        const store = makeStore()
        const session = makeSession(store, 'deliver-deferred-keep')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'keep' } }, 'dk-q')
        let release: () => void = () => {}
        const gate = new Promise<void>(resolve => { release = resolve })
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            if (calls === 1) {
                void gate.then(() => ack(null, [{ removed: false }]))
                return
            }
            ack(null, [{ removed: false, accepted: true }])
        }), makePublisher() as unknown as EventPublisher)
        const delivering = service.deliverQueuedMessageNow(session.id, 'dk-q')
        const cancelling = service.cancelQueuedMessage(session.id, 'dk-q')
        release()
        expect(await delivering).toEqual({ status: 'delivered', localId: 'dk-q' })
        // The row is dispatching (admitted, consumption pending); the waited
        // cancel probes the CLI copy and reports in-flight semantics — never
        // deleting the in-flight prompt outright.
        const outcome = await cancelling
        expect(['busy', 'cancelled']).toContain(outcome.status)
        // Probe could not prove CLI removal -> durable unknown, not deletion.
        expect(store.messages.lookupQueuedMessage(session.id, 'dk-q').status).toBe('indeterminate')
        expect(calls).toBe(3)
        store.close()
    })

    it('reserves the row against replay while a deliver-now is in flight', async () => {
        const store = makeStore()
        const session = makeSession(store, 'deliver-replay-reserve')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'reserved' } }, 'rr-q')
        let release: () => void = () => {}
        const gate = new Promise<void>(resolve => { release = resolve })
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            if (calls === 1) {
                void gate.then(() => ack(null, [{ removed: false }]))
                return
            }
            ack(null, [{ removed: false, accepted: true }])
        }), makePublisher() as unknown as EventPublisher)
        const delivering = service.deliverQueuedMessageNow(session.id, 'rr-q')
        // Session-alive replay and the clear-release sweep both skip the
        // reserved row: a replay here would hand the runner a second copy it
        // has not deduped.
        expect(service.replayImmediateQueuedMessages(session.id)).toBe(0)
        expect(service.releaseDeliverableQueuedMessages(session.id)).toBe(0)
        expect(calls).toBe(1)
        release()
        expect(await delivering).toEqual({ status: 'delivered', localId: 'rr-q' })
        // After admission the row is dispatching — replay paths keep skipping
        // it until the consumption ack settles it.
        expect(service.replayImmediateQueuedMessages(session.id)).toBe(0)
        store.close()
    })

    it('lets FIFO recovery pass a queued bare /status row', async () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession('deliver-status-pass', { path: '/tmp/x', flavor: 'opencode' }, null, 'default')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: '/status' } }, 'st-q')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'the prompt' } }, 'prompt-q')
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            ack(null, calls === 1 ? [{ removed: false }] : [{ removed: false, accepted: true }])
        }), makePublisher() as unknown as EventPublisher)
        // /status is a runner-handled query that never occupies the FIFO, so
        // the prompt behind it is still the first recoverable row.
        expect(await service.deliverQueuedMessageNow(session.id, 'prompt-q'))
            .toEqual({ status: 'delivered', localId: 'prompt-q' })
        expect(calls).toBe(2)
        store.close()
    })

    it('forces OpenCode prompt recovery in FIFO order', async () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession('deliver-fifo', { path: '/tmp/x', flavor: 'opencode' }, null, 'default')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'first' } }, 'fifo-a')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'second' } }, 'fifo-b')
        let calls = 0
        const service = new MessageService(store, makeIo(ack => {
            calls += 1
            ack(null, calls === 1 ? [{ removed: false }] : [{ removed: false, accepted: true }])
        }), makePublisher() as unknown as EventPublisher)
        expect(await service.deliverQueuedMessageNow(session.id, 'fifo-b'))
            .toEqual({ status: 'unavailable', localId: 'fifo-b' })
        expect(calls).toBe(0)
        expect(await service.deliverQueuedMessageNow(session.id, 'fifo-a'))
            .toEqual({ status: 'delivered', localId: 'fifo-a' })
        expect(calls).toBe(2)
        store.close()
    })

})

describe('a cancel whose message is still on its way', () => {
    /**
     * A device cancels a send while a request of it is on the wire, and may be gone when the request lands
     * (the page was closed, reloaded, or put behind other apps).
     */
    function makeHarness() {
        const store = makeStore()
        const session = makeSession(store, 'cancel-on-the-wire')
        const publisher = makePublisher()
        const cliEmitted: unknown[] = []
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data)
                    },
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server
        const service = new MessageService(store, io, publisher as any)
        return { store, session, publisher, cliEmitted, service }
    }

    it('is answered as cancelled, and the message is not taken in when its request lands afterwards', async () => {
        const { store, session, publisher, cliEmitted, service } = makeHarness()
        const cancelled = await service.cancelQueuedMessage(session.id, 'local-on-the-wire')
        expect(cancelled.status).toBe('cancelled')

        const taken = await service.sendMessage(session.id, { text: 'never mind', localId: 'local-on-the-wire' })
        expect(taken.cancelledBeforeArrival).toBe(true)
        // No row, nothing to the CLI, nothing to the web: it is a message the user cancelled.
        expect(store.messages.getUninvokedLocalMessages(session.id)).toHaveLength(0)
        expect(cliEmitted).toHaveLength(0)
        expect(publisher.events.filter(e => e.type === 'message-received')).toHaveLength(0)
        // And asked about it, the hub says what became of it, so a device that opens again can settle its cancel.
        const answer = service.getQueuedState(session.id, ['local-on-the-wire', 'local-never-seen'])
        expect(answer.cancelledBeforeArrivalLocalIds).toEqual(['local-on-the-wire'])
        expect(answer.queuedLocalIds).toEqual([])
        expect(answer.indeterminateLocalIds).toEqual([])
        expect(answer.invokedLocalMessages).toEqual([])
        store.close()
    })

    it('counts for that message only: others of the session are taken in as ever', async () => {
        const { store, session, publisher, cliEmitted, service } = makeHarness()
        await service.cancelQueuedMessage(session.id, 'local-on-the-wire')
        publisher.events.length = 0

        const taken = await service.sendMessage(session.id, { text: 'this one stands', localId: 'local-kept' })
        expect(taken.cancelledBeforeArrival).toBeUndefined()
        expect(store.messages.getUninvokedLocalMessages(session.id).map(message => message.localId)).toEqual(['local-kept'])
        expect(cliEmitted).toHaveLength(1)
        expect(publisher.events.filter(e => e.type === 'message-received')).toHaveLength(1)
        store.close()
    })

    it('is left by a cancel that finds its row too: a later attempt of that message is not taken in once the row is gone', async () => {
        // The first request reached the hub and its answer was lost; the device retried, and that
        // request is still on its way when the user cancels the message.
        const { store, session, cliEmitted, service } = makeHarness()
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'hello' } }, 'local-here')
        const cancelled = await service.cancelQueuedMessage(session.id, 'local-here')
        expect(cancelled.status).toBe('cancelled')
        expect(store.messages.getUninvokedLocalMessages(session.id)).toHaveLength(0)

        cliEmitted.length = 0
        const later = await service.sendMessage(session.id, { text: 'hello', localId: 'local-here' })
        expect(later.cancelledBeforeArrival).toBe(true)
        // Not stored as a new row: the message was cancelled, and stays so.
        expect(store.messages.getUninvokedLocalMessages(session.id)).toHaveLength(0)
        expect(cliEmitted).toHaveLength(0)
        // And asked about it, now that the row is gone, the hub says what became of it.
        expect(service.getQueuedState(session.id, ['local-here']).cancelledBeforeArrivalLocalIds).toEqual(['local-here'])
        store.close()
    })

    it('is not kept for a prompt the hub sends in its own name: a job\'s wake goes under the same id until the agent takes it', async () => {
        // A wake's local id names the job's run, so that one sent twice is deduped — and one whose
        // delivery is retried goes under it again. Kept as a cancel, the first would drop every retry.
        const { store, session, service } = makeHarness()
        const queued = `${JOB_WAKE_MESSAGE_LOCAL_ID_PREFIX}build:run-1`
        const gone = `${JOB_WAKE_MESSAGE_LOCAL_ID_PREFIX}build:run-2`
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'the job is done' } }, queued)
        for (const wake of [queued, gone]) {
            const cancelled = await service.cancelQueuedMessage(session.id, wake)
            expect(cancelled.status).toBe('cancelled')
        }
        expect(service.wasCancelledBeforeArrival(session.id, queued)).toBe(false)
        expect(service.wasCancelledBeforeArrival(session.id, gone)).toBe(false)

        for (const wake of [queued, gone]) {
            const sent = await service.sendMessage(session.id, { text: 'the job is done', localId: wake, sentFrom: 'berry-system' })
            expect(sent.cancelledBeforeArrival).toBeUndefined()
        }
        expect(store.messages.getUninvokedLocalMessages(session.id)).toHaveLength(2)
        store.close()
    })

    it('is not remembered, and the message is said taken, when a CLI socket says it removed the item and the agent takes it meanwhile', async () => {
        // A reconnect overlap: one socket answers that it removed the item, and the consumed report of
        // another reaches the hub first. The guarded delete leaves the row as taken.
        const store = makeStore()
        const session = makeSession(store, 'cancel-removed-but-taken')
        const message = store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'hello' } }, 'local-taken')
        const publisher = makePublisher()
        const io = makeIo((ack) => {
            store.messages.markMessagesInvoked(session.id, ['local-taken'], 2_000)
            ack(null, [{ removed: true }])
        })
        const service = new MessageService(store, io, publisher as any)
        const cancelled = await service.cancelQueuedMessage(session.id, message.id)
        // Said as what it is — the agent has it — and no cancel is broadcast over it.
        expect(cancelled.status).toBe('invoked')
        expect(publisher.events.some((event) => event.type === 'message-cancelled')).toBe(false)
        expect(service.wasCancelledBeforeArrival(session.id, 'local-taken')).toBe(false)
        const later = await service.sendMessage(session.id, { text: 'hello', localId: 'local-taken' })
        expect(later.cancelledBeforeArrival).toBeUndefined()
        store.close()
    })

    it('recorded again at the limit, makes room for itself: no other cancel goes for it', async () => {
        // A row's removal records its cancel, and the caller records it once more; at the limit, that
        // second one would have made the oldest cancel of the session go.
        const { store, session, service } = makeHarness()
        for (let i = 0; i < 200; i++) await service.cancelQueuedMessage(session.id, `local-${String(i).padStart(3, '0')}`)
        expect(service.wasCancelledBeforeArrival(session.id, 'local-000')).toBe(true)
        expect(service.wasCancelledBeforeArrival(session.id, 'local-100')).toBe(true)
        await service.cancelQueuedMessage(session.id, 'local-100')
        expect(service.wasCancelledBeforeArrival(session.id, 'local-100')).toBe(true)
        expect(service.wasCancelledBeforeArrival(session.id, 'local-000')).toBe(true)
        // A new one still makes room, as before.
        await service.cancelQueuedMessage(session.id, 'local-new')
        expect(service.wasCancelledBeforeArrival(session.id, 'local-new')).toBe(true)
        expect(service.wasCancelledBeforeArrival(session.id, 'local-000')).toBe(false)
        store.close()
    })

    it('carried back from a replacement when its clear is aborted, outlasts an older cancel of the same message kept for the source', async () => {
        const { store, session, service } = makeHarness()
        const replacement = makeSession(store, 'cancel-carried-back')
        await service.cancelQueuedMessage(session.id, 'local-both')
        try {
            // A minute later it is cancelled again, in the replacement, and the clear is aborted.
            setSystemTime(Date.now() + 60_000)
            await service.cancelQueuedMessage(replacement.id, 'local-both')
            await service.cancelQueuedMessage(replacement.id, 'local-there')
            service.carryCancelsBack(replacement.id, session.id)
            // Ten minutes and a half after the first: over on its own; not with the later one.
            setSystemTime(Date.now() + 9 * 60_000 + 30_000)
            expect(service.wasCancelledBeforeArrival(session.id, 'local-both')).toBe(true)
            // One cancelled only there is the source's now too, and stays the replacement's.
            expect(service.wasCancelledBeforeArrival(session.id, 'local-there')).toBe(true)
            expect(service.wasCancelledBeforeArrival(replacement.id, 'local-there')).toBe(true)
        } finally {
            setSystemTime()
            store.close()
        }
    })

    it('and one it extends takes its new place in line, so that it is not let go before its time', async () => {
        // The session is at its limit, and the oldest entry it keeps is one that the carry extends: were it
        // to keep its place in line, the next cancel would evict it while it had longer to run than the rest.
        const { store, session, service } = makeHarness()
        const replacement = makeSession(store, 'cancel-carried-order')
        for (let at = 0; at < 200; at++) await service.cancelQueuedMessage(session.id, `local-${String(at).padStart(3, '0')}`)
        try {
            setSystemTime(Date.now() + 60_000)
            await service.cancelQueuedMessage(replacement.id, 'local-000')
            service.carryCancelsBack(replacement.id, session.id)
            // One more makes room: the one that runs out first goes.
            await service.cancelQueuedMessage(session.id, 'local-new')
            expect(service.wasCancelledBeforeArrival(session.id, 'local-000')).toBe(true)
            expect(service.wasCancelledBeforeArrival(session.id, 'local-001')).toBe(false)
            expect(service.wasCancelledBeforeArrival(session.id, 'local-new')).toBe(true)
        } finally {
            setSystemTime()
            store.close()
        }
    })

    it('and two full sets merged keep the limit: the two hundred that run out last stay', async () => {
        // A clear aborted after each side had cancelled two hundred messages. Left as they came, the
        // session would keep four hundred — twice what a cancel may count on.
        const { store, session, service } = makeHarness()
        const replacement = makeSession(store, 'cancel-carried-merged')
        for (let at = 0; at < 200; at++) await service.cancelQueuedMessage(session.id, `here-${String(at).padStart(3, '0')}`)
        try {
            // A minute later, as many again in the replacement, so that each of those runs out later.
            setSystemTime(Date.now() + 60_000)
            for (let at = 0; at < 200; at++) await service.cancelQueuedMessage(replacement.id, `there-${String(at).padStart(3, '0')}`)
            service.carryCancelsBack(replacement.id, session.id)
            for (let at = 0; at < 200; at++) {
                expect(service.wasCancelledBeforeArrival(session.id, `there-${String(at).padStart(3, '0')}`)).toBe(true)
            }
            // The limit still holds, and the older ones went for them.
            for (let at = 0; at < 200; at++) {
                expect(service.wasCancelledBeforeArrival(session.id, `here-${String(at).padStart(3, '0')}`)).toBe(false)
            }
        } finally {
            setSystemTime()
            store.close()
        }
    })

    it('and merged, they stand in the order they run out: the next cancel lets go of the one that runs out first', async () => {
        // The replacement's were recorded first and run out first. Appended behind the source's, as they
        // came, the next cancel would have let go of a newer one before them.
        const { store, session, service } = makeHarness()
        const replacement = makeSession(store, 'cancel-carried-order-merged')
        for (let at = 0; at < 100; at++) await service.cancelQueuedMessage(replacement.id, `there-${String(at).padStart(3, '0')}`)
        try {
            setSystemTime(Date.now() + 5 * 60_000)
            for (let at = 0; at < 150; at++) await service.cancelQueuedMessage(session.id, `here-${String(at).padStart(3, '0')}`)
            service.carryCancelsBack(replacement.id, session.id)
            const remembered = (prefix: string, count: number) => Array.from({ length: count }, (_, at) => `${prefix}-${String(at).padStart(3, '0')}`)
                .filter((localId) => service.wasCancelledBeforeArrival(session.id, localId)).length
            // Of the two hundred and fifty, the fifty that ran out first went with the merge.
            expect(remembered('there', 100)).toBe(50)
            expect(remembered('here', 150)).toBe(150)
            // One more makes room: one of those carried back, which run out first, goes for it…
            await service.cancelQueuedMessage(session.id, 'one-more')
            expect(remembered('there', 100)).toBe(49)
            // …and none of the source's own, which have longer to run.
            expect(remembered('here', 150)).toBe(150)
        } finally {
            setSystemTime()
            store.close()
        }
    })

    it('lets go, now and then, of the ones past their span in sessions that cancel no more', async () => {
        const { store, session, service } = makeHarness()
        const elsewhere = makeSession(store, 'cancel-on-the-wire-elsewhere')
        await service.cancelQueuedMessage(session.id, 'local-one')
        await service.cancelQueuedMessage(elsewhere.id, 'local-two')
        const remembered = () => (service as unknown as { cancelledBeforeArrival: Map<string, Map<string, number>> }).cancelledBeforeArrival
        expect([...remembered().keys()]).toEqual([session.id, elsewhere.id])
        // Past their span, a cancel in one of the two sessions is the next to be recorded.
        setSystemTime(Date.now() + CANCELLED_BEFORE_ARRIVAL_TTL_MS + 1)
        try {
            await service.cancelQueuedMessage(elsewhere.id, 'local-three')
            // The other session's is swept out with its map; this session keeps only the new one.
            expect([...remembered().keys()]).toEqual([elsewhere.id])
            expect([...remembered().get(elsewhere.id)!.keys()]).toEqual(['local-three'])
        } finally {
            setSystemTime()
            store.close()
        }
    })

    it('is not kept for a session task\'s prompt: a task resumed after a pause sends that same prompt again', async () => {
        // Pausing a task whose prompt is waiting takes the prompt back, and that cancels its row here.
        // Resuming the task sends that same prompt again, under the same id: kept as a cancel, the
        // second send would be dropped, and the task would count the run as sent.
        const { store, session, service } = makeHarness()
        const prompt = `${SESSION_TASK_MESSAGE_LOCAL_ID_PREFIX}task-1:1`
        await service.sendMessage(session.id, { text: 'a', localId: prompt, sentFrom: 'webapp' })
        expect(store.messages.getUninvokedLocalMessages(session.id)).toHaveLength(1)
        expect(await service.cancelQueuedMessage(session.id, prompt)).toMatchObject({ status: 'cancelled' })

        const again = await service.sendMessage(session.id, { text: 'a', localId: prompt, sentFrom: 'webapp' })
        expect(again.cancelledBeforeArrival).toBeUndefined()
        expect(store.messages.getUninvokedLocalMessages(session.id)).toHaveLength(1)
        store.close()
    })

    it('does not outstay its span', async () => {
        const { store, session, service } = makeHarness()
        await service.cancelQueuedMessage(session.id, 'local-on-the-wire')
        expect(service.wasCancelledBeforeArrival(session.id, 'local-on-the-wire')).toBe(true)
        setSystemTime(Date.now() + CANCELLED_BEFORE_ARRIVAL_TTL_MS + 1)
        try {
            expect(service.wasCancelledBeforeArrival(session.id, 'local-on-the-wire')).toBe(false)
            const taken = await service.sendMessage(session.id, { text: 'late after all', localId: 'local-on-the-wire' })
            expect(taken.cancelledBeforeArrival).toBeUndefined()
            expect(store.messages.getUninvokedLocalMessages(session.id)).toHaveLength(1)
        } finally {
            setSystemTime()
            store.close()
        }
    })
})

describe('MessageService.sendMessage duplicate already-invoked localId', () => {
    it('does not re-emit to CLI or record session activity when a duplicate localId is already invoked', async () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'dup-invoked-localid',
            { path: '/tmp/dup-invoked-localid', host: 'localhost', machineId: 'machine-1' },
            null,
            'default'
        )
        const publisher = makePublisher()
        const cliEmitted: Array<{ room: string; event: string; data: unknown }> = []
        const io = {
            of: (ns: string) => ({
                to: (room: string) => ({
                    emit: (event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push({ room, event, data })
                    },
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => new Set(['socket-0']) } }
            })
        } as unknown as Server
        let activityCalls = 0
        const service = new MessageService(store, io, publisher as unknown as EventPublisher, () => {
            activityCalls += 1
        })
        try {
            const first = await service.sendMessage(session.id, {
                text: 'already processed prompt',
                localId: 'local-already-invoked'
            })
            expect(first.alreadyInvoked).toBeUndefined()
            expect(cliEmitted).toHaveLength(1)
            expect(activityCalls).toBe(1)

            const invokedAt = Date.now()
            store.messages.markMessagesInvoked(session.id, ['local-already-invoked'], invokedAt)
            cliEmitted.length = 0
            publisher.events.length = 0
            activityCalls = 0

            const duplicate = await service.sendMessage(session.id, {
                text: 'already processed prompt',
                localId: 'local-already-invoked'
            })
            expect(duplicate.alreadyInvoked).toBe(true)
            expect(cliEmitted).toHaveLength(0)
            expect(activityCalls).toBe(0)
            expect(store.messages.countMessages(session.id)).toBe(1)
            const echo = publisher.events.find((event) => event.type === 'message-received')
            expect(echo).toBeDefined()
            if (echo?.type === 'message-received') {
                expect(echo.message.invokedAt).toBe(invokedAt)
            }
        } finally {
            store.close()
        }
    })

    it('keeps offline backlog replay working until the row is invoked, then suppresses duplicate sends', async () => {
        const store = makeStore()
        const session = makeSession(store, 'dup-invoked-offline-replay')
        const publisher = makePublisher()
        const cliEmitted: unknown[] = []
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data)
                    },
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server
        const service = new MessageService(store, io, publisher as unknown as EventPublisher)
        try {
            await service.sendMessage(session.id, { text: 'sent while offline', localId: 'local-offline-backlog' })
            cliEmitted.length = 0

            // CLI reconnects and replays the still-uninvoked row.
            expect(service.replayImmediateQueuedMessages(session.id)).toBe(1)
            expect(cliEmitted).toHaveLength(1)

            // Once CLI acknowledges consumption, neither replay nor a duplicate POST re-emits.
            store.messages.markMessagesInvoked(session.id, ['local-offline-backlog'], Date.now())
            cliEmitted.length = 0
            expect(service.replayImmediateQueuedMessages(session.id)).toBe(0)
            await service.sendMessage(session.id, { text: 'sent while offline', localId: 'local-offline-backlog' })
            expect(cliEmitted).toHaveLength(0)
        } finally {
            store.close()
        }
    })
})

describe('MessageService active cancel suppresses replay and backfill', () => {
    it('skips a row with an in-flight cancel probe in replay, clear release, backfill, and duplicate send, and holds it after an in-flight response', async () => {
        const store = makeStore()
        const session = makeSession(store, 'active-cancel-suppress')
        const cliEmitted: Array<{ body?: { message?: { localId?: string | null } } }> = []
        let releaseProbe: () => void = () => {}
        const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve })
        const socketSet = new Set(['socket-0'])
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data as { body?: { message?: { localId?: string | null } } })
                    },
                    timeout: (_ms: number) => ({
                        emit: (_event: string, _data: unknown, callback: AckCallback) => {
                            void probeGate.then(() => callback(null, [{ removed: false, inFlight: true }]))
                        }
                    })
                }),
                adapter: { rooms: { get: () => socketSet } }
            })
        } as unknown as Server

        const service = new MessageService(store, io, makePublisher() as unknown as EventPublisher)
        try {
            store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'cancelling' } }, 'cancel-target')
            store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'sibling' } }, 'sibling-row')

            const cancelling = service.cancelQueuedMessage(session.id, 'cancel-target')

            // While the cancel probe is in flight, replay/release/backfill/duplicate-send skip
            // `cancel-target` while still delivering unrelated queued siblings.
            expect(service.replayImmediateQueuedMessages(session.id)).toBe(1)
            expect(cliEmitted.map((u) => u.body?.message?.localId)).toEqual(['sibling-row'])

            cliEmitted.length = 0
            expect(service.releaseDeliverableQueuedMessages(session.id)).toBe(1)
            expect(cliEmitted.map((u) => u.body?.message?.localId)).toEqual(['sibling-row'])

            const backfill = service.getDeliverableMessagesAfter(session.id, { afterSeq: 0, limit: 10, now: Date.now() })
            expect(backfill.map((m) => m.localId)).toEqual(['sibling-row'])

            cliEmitted.length = 0
            await service.sendMessage(session.id, { text: 'cancelling', localId: 'cancel-target' })
            expect(cliEmitted).toHaveLength(0)

            // CLI ownership outlives activeCancels: replay must not inject another copy.
            releaseProbe()
            expect(await cancelling).toEqual({ status: 'busy', localId: 'cancel-target' })

            cliEmitted.length = 0
            expect(service.replayImmediateQueuedMessages(session.id)).toBe(1)
            expect(cliEmitted.map((u) => u.body?.message?.localId)).toEqual(['sibling-row'])
        } finally {
            store.close()
        }
    })

    it('skips a mature scheduled row with an in-flight cancel probe during releaseMatureScheduledMessages', async () => {
        const store = makeStore()
        const session = makeSession(store, 'active-cancel-mature')
        const cliEmitted: Array<{ body?: { message?: { localId?: string | null } } }> = []
        let releaseProbe: () => void = () => {}
        const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve })
        const socketSet = new Set(['socket-0'])
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data as { body?: { message?: { localId?: string | null } } })
                    },
                    timeout: (_ms: number) => ({
                        emit: (_event: string, _data: unknown, callback: AckCallback) => {
                            void probeGate.then(() => callback(null, [{ removed: false, inFlight: true }]))
                        }
                    })
                }),
                adapter: { rooms: { get: () => socketSet } }
            })
        } as unknown as Server

        const service = new MessageService(store, io, makePublisher() as unknown as EventPublisher)
        try {
            const now = Date.now()
            store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'mature target' } },
                'mature-cancel-target',
                now - 1_000
            )
            store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'mature sibling' } },
                'mature-sibling',
                now - 1_000
            )

            const cancelling = service.cancelQueuedMessage(session.id, 'mature-cancel-target')

            service.releaseMatureScheduledMessages(now)
            expect(cliEmitted.map((u) => u.body?.message?.localId)).toEqual(['mature-sibling'])

            releaseProbe()
            expect(await cancelling).toEqual({ status: 'busy', localId: 'mature-cancel-target' })

            cliEmitted.length = 0
            service.releaseMatureScheduledMessages(now)
            expect(cliEmitted.map((u) => u.body?.message?.localId)).toEqual(['mature-sibling'])
        } finally {
            store.close()
        }
    })
})

describe('verified indeterminate rows (unverified / absent) cancel and retry', () => {
    it('classifies unverified and absent rows as indeterminate, allows retry claim, and lets explicit cancel discard wedged rows', async () => {
        const store = makeStore()
        try {
            const session = makeSession(store, 'verified-cancel')
            store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'u' } }, 'lid-unverified')
            store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'a' } }, 'lid-absent')
            // A verdict answers a question about an unresolved row, so the rows are parked first (the from-state guard
            // rejects writing one over a deliverable row).
            store.messages.markMessagesIndeterminate(session.id, ['lid-unverified', 'lid-absent'])
            store.messages.markMessagesVerified(session.id, 'lid-unverified', 'unknown', Date.now())
            store.messages.markMessagesVerified(session.id, 'lid-absent', 'absent', Date.now())

            expect(store.messages.lookupQueuedMessage(session.id, 'lid-unverified').status).toBe('indeterminate')
            expect(store.messages.lookupQueuedMessage(session.id, 'lid-absent').status).toBe('indeterminate')

            const wedgedIo = makeIo((ack) => ack(new Error('timeout'), []))
            const publisher = makePublisher()
            const service = new MessageService(store, wedgedIo, publisher as any)

            expect(service.getQueuedState(session.id, ['lid-unverified', 'lid-absent'])).toEqual({
                queuedLocalIds: [],
                indeterminateLocalIds: ['lid-unverified', 'lid-absent'],
                invokedLocalMessages: [],
            })

            // Explicit user skip/cancel on a wedged online CLI discards the stuck row as unconfirmed instead of trapping the user in busy.
            const resUnverified = await service.cancelQueuedMessage(session.id, 'lid-unverified')
            expect(resUnverified).toEqual({ status: 'cancelled', localId: 'lid-unverified', unconfirmed: true })
            expect(store.messages.lookupQueuedMessage(session.id, 'lid-unverified')).toEqual({ status: 'absent' })

            // An unverified/absent row can also be claimed for explicit resend.
            const claimed = store.messages.claimIndeterminateMessage(session.id, 'lid-absent')
            expect(claimed?.localId).toBe('lid-absent')
            expect(store.messages.lookupQueuedMessage(session.id, 'lid-absent').status).toBe('dispatching')
        } finally {
            store.close()
        }
    })

    it('lets explicit cancel discard an indeterminate row when CLI answers indeterminate, while preserving automatic=true guard', async () => {
        const store = makeStore()
        try {
            const session = makeSession(store, 'indeterminate-ack')
            store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'x' } }, 'lid-indet')
            // Parked first: a verdict only answers an unresolved row (the from-state guard in `markMessagesVerified`).
            store.messages.markMessagesIndeterminate(session.id, ['lid-indet'])
            store.messages.markMessagesVerified(session.id, 'lid-indet', 'unknown', Date.now())

            const io = makeIo((ack) => ack(null, [{ removed: false, indeterminate: true }]))
            const service = new MessageService(store, io, makePublisher() as any)

            expect(await service.cancelQueuedMessage(session.id, 'lid-indet', { automatic: true })).toEqual({
                status: 'busy',
                localId: 'lid-indet',
            })
            expect(await service.cancelQueuedMessage(session.id, 'lid-indet')).toEqual({
                status: 'cancelled',
                localId: 'lid-indet',
            })
            expect(store.messages.lookupQueuedMessage(session.id, 'lid-indet')).toEqual({ status: 'absent' })
        } finally {
            store.close()
        }
    })
})

