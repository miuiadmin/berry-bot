import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from './index'
import {
    DEFAULT_EVENTS_RETENTION_MS,
    DEFAULT_MAX_MESSAGES_PER_SESSION,
    DEFAULT_PRUNE_BATCH_SIZE,
    DEFAULT_PRUNE_YIELD_MS,
    OnlineMessagePruner,
    planOnlineMessagePrune,
    resolveOnlinePruneConfig,
    runOnlineMessagePrunePass
} from './onlineMessagePruner'

function getDb(store: Store): Database {
    return (store as unknown as { db: Database }).db
}

function createSessionWithMessages(store: Store, tag: string) {
    return store.sessions.getOrCreateSession(
        tag,
        { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
        { requests: {}, completedRequests: {} },
        'default'
    )
}

function userTextContent(text: string) {
    return {
        role: 'user',
        content: {
            type: 'text',
            text
        }
    }
}

describe('OnlineMessagePruner (R3-15)', () => {
    it('prunes oldest messages beyond maxMessagesPerSession in gentle batches with yields and removes FTS entries atomically', async () => {
        const store = new Store(':memory:')
        const db = getDb(store)
        const session = createSessionWithMessages(store, 'prune-batch-session')

        const baseTime = 1_700_000_000_000
        for (let i = 1; i <= 12; i++) {
            store.messages.addMessage(
                session.id,
                userTextContent(`searchable-token-${String(i).padStart(2, '0')} body`),
                undefined,
                null,
                baseTime + i * 1_000
            )
        }

        const sleepCalls: number[] = []
        const stats = await runOnlineMessagePrunePass(db, {
            batchSize: 3,
            yieldMs: 125,
            maxMessagesPerSession: 5,
            sleep: async (ms) => {
                sleepCalls.push(ms)
            }
        })

        expect(stats.prunedSessions).toBe(1)
        expect(stats.prunedMessages).toBe(7)
        expect(stats.prunedSearchEntries).toBe(7)
        // 7 deleted with batchSize=3 -> 3 batches (3 + 3 + 1), each followed by a yield.
        expect(stats.batchesExecuted).toBe(3)
        expect(sleepCalls).toEqual([125, 125, 125])
        expect(stats.aborted).toBe(false)

        // Only the 5 newest messages (8..12) remain.
        const remaining = store.messages.getMessages(session.id, 50)
        expect(remaining).toHaveLength(5)
        expect(remaining.map((m) => (m.content as { content: { text: string } }).content.text)).toEqual([
            'searchable-token-08 body',
            'searchable-token-09 body',
            'searchable-token-10 body',
            'searchable-token-11 body',
            'searchable-token-12 body'
        ])

        // FTS5, lookup, and short tables stay completely in sync with remaining rows.
        const lookupCount = (db.prepare('SELECT COUNT(*) AS cnt FROM message_content_search_lookup').get() as { cnt: number }).cnt
        const ftsCount = (db.prepare('SELECT COUNT(*) AS cnt FROM message_content_search').get() as { cnt: number }).cnt
        expect(lookupCount).toBe(5)
        expect(ftsCount).toBe(5)

        const prunedSearch = store.messages.searchContentInSession('searchable-token-01', 'default', session.id, 10)
        expect(prunedSearch.matches).toHaveLength(0)

        const keptSearch = store.messages.searchContentInSession('searchable-token-12', 'default', session.id, 10)
        expect(keptSearch.matches).toHaveLength(1)

        store.close()
    })

    it('strictly protects undelivered scheduled messages (scheduled_at IS NOT NULL AND invoked_at IS NULL)', async () => {
        const store = new Store(':memory:')
        const db = getDb(store)
        const session = createSessionWithMessages(store, 'prune-scheduled-session')
        const baseTime = 1_700_000_000_000

        // Oldest message is an UNDELIVERED scheduled message — must NEVER be pruned!
        const protectedScheduled = store.messages.addMessage(
            session.id,
            userTextContent('future scheduled reminder'),
            'sched-pending',
            baseTime + 60_000,
            baseTime
        )

        // Delivered scheduled message (invoked_at IS NOT NULL) — eligible for pruning when old.
        const deliveredScheduled = store.messages.addMessage(
            session.id,
            userTextContent('delivered scheduled prompt'),
            'sched-done',
            baseTime + 1_500,
            baseTime + 1_000
        )
        store.messages.markMessagesInvoked(session.id, ['sched-done'], baseTime + 2_000)

        for (let i = 1; i <= 5; i++) {
            store.messages.addMessage(
                session.id,
                userTextContent(`regular message ${i}`),
                undefined,
                null,
                baseTime + (i + 5) * 1_000
            )
        }

        const stats = await runOnlineMessagePrunePass(db, {
            batchSize: 2,
            yieldMs: 0,
            maxMessagesPerSession: 3,
            sleep: async () => {}
        })

        // 6 prunable rows (deliveredScheduled + 5 regular) -> keep 3 newest regular, delete 3 oldest prunable.
        expect(stats.prunedMessages).toBe(3)

        const remainingIds = store.messages.getMessages(session.id, 50).map((m) => m.id)
        expect(remainingIds).toContain(protectedScheduled.id)
        expect(remainingIds).not.toContain(deliveredScheduled.id)
        expect(remainingIds).toHaveLength(4) // 1 protected scheduled + 3 newest regular

        store.close()
    })

    it('cleans orphaned entries in lookup, short, and FTS5 search tables and prunes events older than 72h', async () => {
        const store = new Store(':memory:')
        const db = getDb(store)
        const session = createSessionWithMessages(store, 'prune-orphans-events')
        const nowMs = 1_750_000_000_000

        store.messages.addMessage(session.id, userTextContent('valid indexed message'), undefined, null, nowMs - 1_000)

        // Inject orphans into all three search tables:
        // 1) Orphan lookup + linked fts/short pointing to non-existent message_id
        db.prepare(`
            INSERT INTO message_content_search_lookup (search_rowid, message_id, target_message_id)
            VALUES (9001, 'ghost-msg-1', 'ghost-msg-1')
        `).run()
        db.prepare(`
            INSERT INTO message_content_search (rowid, searchable_text, message_id, session_id, seq, created_at, role)
            VALUES (9001, 'ghost indexed text', 'ghost-msg-1', ?, 1, ?, 'user')
        `).run(session.id, nowMs)
        db.prepare(`
            INSERT INTO message_content_search_short (gram, search_rowid) VALUES ('gh', 9001)
        `).run()

        // 2) Orphan short-gram row with no lookup entry
        db.prepare(`
            INSERT INTO message_content_search_short (gram, search_rowid) VALUES ('zz', 9002)
        `).run()

        // 3) Orphan FTS5 row with no lookup entry
        db.prepare(`
            INSERT INTO message_content_search (rowid, searchable_text, message_id, session_id, seq, created_at, role)
            VALUES (9003, 'orphan fts only row', 'ghost-msg-3', ?, 2, ?, 'user')
        `).run(session.id, nowMs)

        // Insert old (> 72h) and fresh (< 72h) events plus event_links.
        const insertEvent = db.prepare(`
            INSERT INTO events (id, ts, source_kind, source_ref, event_type, namespace, principal_json)
            VALUES (?, ?, 'system', 'test', 'note', 'default', '{}')
        `)
        insertEvent.run('evt-old-1', nowMs - DEFAULT_EVENTS_RETENTION_MS - 10_000)
        insertEvent.run('evt-old-2', nowMs - DEFAULT_EVENTS_RETENTION_MS - 5_000)
        insertEvent.run('evt-fresh', nowMs - 1_000)
        db.prepare(`
            INSERT INTO event_links (id, from_event_id, to_event_id, relation_type, created_at, namespace)
            VALUES ('link-1', 'evt-old-1', 'evt-fresh', 'relates', ?, 'default')
        `).run(nowMs - DEFAULT_EVENTS_RETENTION_MS - 1_000)

        const stats = await runOnlineMessagePrunePass(db, {
            batchSize: 10,
            yieldMs: 0,
            maxMessagesPerSession: 500,
            now: () => nowMs,
            sleep: async () => {}
        })

        expect(stats.prunedOrphanLookupRows).toBe(1)
        expect(stats.prunedOrphanShortRows).toBe(1)
        expect(stats.prunedOrphanFtsRows).toBe(1)
        expect(stats.prunedEvents).toBe(2)

        expect((db.prepare('SELECT COUNT(*) AS cnt FROM message_content_search_lookup').get() as { cnt: number }).cnt).toBe(1)
        expect((db.prepare('SELECT COUNT(*) AS cnt FROM message_content_search').get() as { cnt: number }).cnt).toBe(1)
        expect((db.prepare('SELECT COUNT(*) AS cnt FROM message_content_search_short WHERE search_rowid IN (9001, 9002)').get() as { cnt: number }).cnt).toBe(0)
        expect((db.prepare('SELECT id FROM events').all() as Array<{ id: string }>).map((r) => r.id)).toEqual(['evt-fresh'])
        expect((db.prepare('SELECT COUNT(*) AS cnt FROM event_links').get() as { cnt: number }).cnt).toBe(0)

        store.close()
    })

    it('runs PRAGMA incremental_vacuum only when auto_vacuum == 2', async () => {
        // Default Store (:memory:) has auto_vacuum = 0.
        const memStore = new Store(':memory:')
        const memStats = await runOnlineMessagePrunePass(getDb(memStore), { sleep: async () => {} })
        expect(memStats.incrementalVacuumRan).toBe(false)
        memStore.close()

        // File-backed DB configured with auto_vacuum = INCREMENTAL (2).
        const dir = mkdtempSync(join(tmpdir(), 'berry-pruner-av-'))
        try {
            const dbPath = join(dir, 'incremental.db')
            const store = new Store(dbPath)
            const db = getDb(store)
            db.exec('PRAGMA auto_vacuum = INCREMENTAL; VACUUM;')
            const mode = (db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum
            expect(mode).toBe(2)

            const stats = await runOnlineMessagePrunePass(db, {
                incrementalVacuumPages: 200,
                sleep: async () => {}
            })
            expect(stats.incrementalVacuumRan).toBe(true)
            store.close()
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('gates automatic scheduling via env vars and stops cleanly mid-pass', async () => {
        // Default: disabled so host berry-db-trim.timer never conflicts.
        const def = resolveOnlinePruneConfig({})
        expect(def.enabled).toBe(false)
        expect(def.batchSize).toBe(DEFAULT_PRUNE_BATCH_SIZE)
        expect(def.yieldMs).toBe(DEFAULT_PRUNE_YIELD_MS)
        expect(def.maxMessagesPerSession).toBe(DEFAULT_MAX_MESSAGES_PER_SESSION)

        // Explicitly enabled via BERRY_ONLINE_PRUNE_ENABLED=1.
        expect(resolveOnlinePruneConfig({ BERRY_ONLINE_PRUNE_ENABLED: '1' }).enabled).toBe(true)

        // Enabled via explicit interval unless explicitly disabled with 0.
        const byInterval = resolveOnlinePruneConfig({ BERRY_ONLINE_PRUNE_INTERVAL_MS: '60000' })
        expect(byInterval.enabled).toBe(true)
        expect(byInterval.intervalMs).toBe(60_000)

        const explicitlyOff = resolveOnlinePruneConfig({
            BERRY_ONLINE_PRUNE_ENABLED: '0',
            BERRY_ONLINE_PRUNE_INTERVAL_MS: '60000'
        })
        expect(explicitlyOff.enabled).toBe(false)

        // Scheduler lifecycle: start(), scheduled pass fires, stop() aborts cleanly.
        const store = new Store(':memory:')
        const session = createSessionWithMessages(store, 'prune-sched-lifecycle')
        for (let i = 1; i <= 6; i++) {
            store.messages.addMessage(session.id, userTextContent(`msg-${i}`), undefined, null, 1000 + i)
        }

        let completedPasses = 0
        const pruner = store.createOnlineMessagePruner({
            batchSize: 2,
            yieldMs: 1,
            maxMessagesPerSession: 2,
            initialDelayMs: 5,
            intervalMs: 60_000,
            onPassComplete: () => {
                completedPasses += 1
            }
        })
        pruner.start()
        expect(pruner.isStarted).toBe(true)

        // A tolerance, not a deadline: the pass is scheduled on a timer, and a loaded machine (the full suite runs many
        // files at once) can take much longer than the 40 ms this used to wait for.
        const until = Date.now() + 2_000
        while (completedPasses < 1 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5))
        expect(completedPasses).toBeGreaterThanOrEqual(1)
        expect(store.messages.getMessages(session.id, 50)).toHaveLength(2)

        await pruner.stop()
        expect(pruner.isStarted).toBe(false)
        expect(pruner.isRunning).toBe(false)
        store.close()
    })

    it('aligns cuts to invoked user turn boundaries, records pruned_before_seq, and respects pinned/tiered budgets', async () => {
        const store = new Store(':memory:')
        const db = getDb(store)
        const activeSession = store.sessions.getOrCreateSession(
            'prune-turn-aligned',
            { path: '/tmp/project', host: 'localhost', flavor: 'dsh' },
            { requests: {}, completedRequests: {} },
            'default'
        )
        store.sessions.setSessionActive(activeSession.id, true, 1_000, 'default')

        const pinnedSession = store.sessions.getOrCreateSession(
            'prune-pinned',
            { path: '/tmp/project', host: 'localhost', flavor: 'dsh', historyRetention: 'pinned' },
            { requests: {}, completedRequests: {} },
            'default'
        )

        const singleTurnSession = store.sessions.getOrCreateSession(
            'prune-single-turn',
            { path: '/tmp/project', host: 'localhost', flavor: 'dsh' },
            { requests: {}, completedRequests: {} },
            'default'
        )

        const addTurn = (sessionId: string, idx: number, toolCalls: number) => {
            const uId = `u-${idx}`
            store.messages.addMessage(sessionId, userTextContent(`prompt-${idx}`), uId, null, 1_000 + idx * 100)
            store.messages.markMessagesInvoked(sessionId, [uId], 1_000 + idx * 100)
            for (let t = 0; t < toolCalls; t++) {
                store.messages.addMessage(sessionId, { role: 'agent', content: { type: 'codex', data: { type: 'tool-call', callId: `c-${idx}-${t}`, name: 'bash', input: {} } }, meta: { sentFrom: 'cli' } }, undefined, null, 1_000 + idx * 100 + t * 2 + 1)
                store.messages.addMessage(sessionId, { role: 'agent', content: { type: 'codex', data: { type: 'tool-call-result', callId: `c-${idx}-${t}`, output: 'ok', is_error: false } }, meta: { sentFrom: 'cli' } }, undefined, null, 1_000 + idx * 100 + t * 2 + 2)
            }
            store.messages.addMessage(sessionId, { role: 'agent', content: { type: 'codex', data: { type: 'message', message: `ans-${idx}` } }, meta: { sentFrom: 'cli' } }, undefined, null, 1_000 + idx * 100 + 50)
        }

        // 3 turns of 4 messages each = 12 messages; activeKeepMessages = 5 puts excess = 7 right inside turn 2!
        // Turn-aligned pruning must snap backward to turn 2's user row (seq 5), deleting only turn 1 (seq 1..4).
        addTurn(activeSession.id, 1, 1)
        addTurn(activeSession.id, 2, 1)
        addTurn(activeSession.id, 3, 1)

        // Pinned session has 6 messages over archived budget=3 -> must stay completely untouched.
        for (let i = 1; i <= 6; i++) {
            store.messages.addMessage(pinnedSession.id, userTextContent(`pin-${i}`), `p-${i}`, null, 2_000 + i)
            store.messages.markMessagesInvoked(pinnedSession.id, [`p-${i}`], 2_000 + i)
        }

        // Single huge turn (1 user + 5 agent rows = 6 > budget 3) -> must stay intact (`single_turn_intact`).
        addTurn(singleTurnSession.id, 1, 2)

        const dry = planOnlineMessagePrune(db, {
            activeKeepMessages: 5,
            archivedKeepMessages: 3,
            protectPinned: true
        })
        expect(dry.totalPrunableMessages).toBe(4)
        expect(dry.sessions.find((s) => s.sessionId === activeSession.id)).toMatchObject({
            pruneCount: 4,
            cutBeforeSeq: 5
        })
        expect(dry.sessions.find((s) => s.sessionId === pinnedSession.id)).toMatchObject({
            pruneCount: 0,
            skippedReason: 'pinned'
        })
        expect(dry.sessions.find((s) => s.sessionId === singleTurnSession.id)).toMatchObject({
            pruneCount: 0,
            skippedReason: 'single_turn_intact'
        })

        // Dry run must not mutate anything.
        expect(store.messages.getAllMessages(activeSession.id)).toHaveLength(12)

        const stats = await runOnlineMessagePrunePass(db, {
            activeKeepMessages: 5,
            archivedKeepMessages: 3,
            protectPinned: true,
            batchSize: 2,
            yieldMs: 0,
            sleep: async () => {}
        })
        expect(stats.prunedSessions).toBe(1)
        expect(stats.prunedMessages).toBe(4)

        const remaining = store.messages.getAllMessages(activeSession.id)
        expect(remaining).toHaveLength(8)
        expect(remaining[0]!.seq).toBe(5)
        expect((remaining[0]!.content as { role: string }).role).toBe('user')
        expect(store.sessions.getSession(activeSession.id)?.prunedBeforeSeq).toBe(5)
        expect(store.messages.getAllMessages(pinnedSession.id)).toHaveLength(6)
        expect(store.messages.getAllMessages(singleTurnSession.id)).toHaveLength(6)

        store.close()
    })

    it('protects uninvoked queued prompts and sorts strictly by seq ASC even when timestamps invert', async () => {
        const store = new Store(':memory:')
        const db = getDb(store)
        const session = createSessionWithMessages(store, 'prune-seq-order-session')
        const base = 1_700_000_000_000

        // Insert 6 invoked messages with an inverted timestamp on seq 2 (older createdAt than seq 1)
        // plus 1 uninvoked queued user prompt that must remain protected.
        store.messages.addMessage(session.id, userTextContent('u1'), 'u1', null, base + 5_000)
        store.messages.markMessagesInvoked(session.id, ['u1'], base + 5_000)
        store.messages.addMessage(session.id, { role: 'agent', content: { type: 'text', text: 'a1' } }, undefined, null, base + 1_000)
        store.messages.addMessage(session.id, userTextContent('u2'), 'u2', null, base + 6_000)
        store.messages.markMessagesInvoked(session.id, ['u2'], base + 6_000)
        store.messages.addMessage(session.id, { role: 'agent', content: { type: 'text', text: 'a2' } }, undefined, null, base + 7_000)
        store.messages.addMessage(session.id, userTextContent('u3'), 'u3', null, base + 8_000)
        store.messages.markMessagesInvoked(session.id, ['u3'], base + 8_000)
        store.messages.addMessage(session.id, { role: 'agent', content: { type: 'text', text: 'a3' } }, undefined, null, base + 9_000)
        const queued = store.messages.addMessage(session.id, userTextContent('queued-hold'), 'q-hold', null, base + 500)

        const stats = await runOnlineMessagePrunePass(db, {
            batchSize: 10,
            yieldMs: 0,
            maxMessagesPerSession: 4,
            sleep: async () => {}
        })
        expect(stats.prunedMessages).toBe(2)
        const remaining = store.messages.getAllMessages(session.id)
        expect(remaining.map((r) => r.seq)).toEqual([3, 4, 5, 6, 7])
        expect(remaining.some((r) => r.id === queued.id)).toBe(true)
        expect(store.sessions.getSession(session.id)?.prunedBeforeSeq).toBe(3)
        expect(store.messages.getMessageEpoch(session.id)).toBeGreaterThan(0)
        store.close()
    })

    it('preserves unexpired and work_ad events and propagates pruned_before_seq on mergeSessionMessages', async () => {
        const store = new Store(':memory:')
        const db = getDb(store)
        const src = createSessionWithMessages(store, 'merge-src')
        const dst = createSessionWithMessages(store, 'merge-dst')
        store.sessions.setSessionPrunedBeforeSeq(src.id, 420)
        store.messages.addMessage(src.id, userTextContent('hello-src'), 'src-1')
        store.messages.markMessagesInvoked(src.id, ['src-1'], Date.now())
        store.messages.mergeSessionMessages(src.id, dst.id)
        expect(store.sessions.getSession(dst.id)?.prunedBeforeSeq).toBe(420)

        const now = 2_000_000_000_000
        const oldTs = now - 10 * 24 * 60 * 60 * 1000
        db.run(
            `INSERT INTO events (id, ts, source_kind, source_ref, event_type, summary, payload_json, expires_at, namespace, principal_json)
             VALUES ('evt-work-ad', ?, 'hub', 'ref', 'work_ad', 's', '{}', NULL, 'default', '{}'),
                    ('evt-future', ?, 'hub', 'ref', 'note', 's', '{}', ?, 'default', '{}'),
                    ('evt-expired', ?, 'hub', 'ref', 'note', 's', '{}', ?, 'default', '{}')`,
            [oldTs, oldTs, now + 60_000, oldTs, now - 1_000]
        )
        await runOnlineMessagePrunePass(db, { now: () => now, yieldMs: 0, sleep: async () => {} })
        const left = (db.prepare(`SELECT id FROM events ORDER BY id ASC`).all() as Array<{ id: string }>).map(r => r.id)
        expect(left).toEqual(['evt-future', 'evt-work-ad'])
        store.close()
    })
})
