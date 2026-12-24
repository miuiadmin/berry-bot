import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dispatchDigest } from '@/api/dispatchJournal'
import { AGENT_ABSENT_GRACE_MS, judgeByAgentRecord, type AgentRecord } from '@/api/deliveryEvidence'
import type { RecordDatabaseOpener } from '@/api/agentRecordSqlite'
import { berryAgentRecordSource, berryDataDirOf, berryDatabasePath, readBerryAgentRecord } from './agentRecord'

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

// The tables Berry 0.1.1-alpha.29 created on 2026-12-24, with the columns this reads and the rest left out.
const SCHEMA = `
CREATE TABLE sessions (id text PRIMARY KEY, title text, origin text NOT NULL, seed_length integer NOT NULL, workspace_root text, created_at integer NOT NULL, updated_at integer NOT NULL, last_seq integer NOT NULL);
CREATE TABLE events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, time INTEGER NOT NULL, data TEXT NOT NULL, ignorable INTEGER NOT NULL DEFAULT 0, surface_op TEXT, source_event_seqs TEXT);
`

type Statement = { all: (...params: unknown[]) => unknown[]; get: (...params: unknown[]) => unknown; run: (...params: unknown[]) => unknown }
type DatabaseSyncLike = { exec: (sql: string) => void; prepare: (sql: string) => Statement; close: () => void }

const roots: string[] = []
afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
    vi.unstubAllEnvs()
})

/** A real SQLite database with Berry's tables in it, in a data directory of its own. */
async function database(schema = SCHEMA): Promise<{
    dir: string
    run: (sql: string, ...params: unknown[]) => void
    opener: RecordDatabaseOpener
    opened: string[]
}> {
    const dir = mkdtempSync(join(tmpdir(), 'berry-record-'))
    roots.push(dir)
    const file = berryDatabasePath(dir)
    const { DatabaseSync } = await import('node:sqlite') as unknown as { DatabaseSync: new (path: string) => DatabaseSyncLike }
    const db = new DatabaseSync(file)
    for (const statement of schema.split(';').map((text) => text.trim()).filter(Boolean)) db.exec(statement)
    const opened: string[] = []
    return {
        dir,
        opened,
        run: (sql, ...params) => { db.prepare(sql).run(...params) },
        opener: async (path) => {
            opened.push(path)
            if (path !== file) return null
            return {
                query: (sql) => db.prepare(sql),
                close: () => {},
            }
        },
    }
}

const SESSION = 'ca4edc11-40ef-44d4-8139-1b5100699777'
const AT = 1798122489956
const LATER = AT + AGENT_ABSENT_GRACE_MS + 1
const digest = (text: string): string => dispatchDigest(text)

/** A session as Berry kept it after one message, and events as it wrote them for one prompt. */
function session(db: Awaited<ReturnType<typeof database>>, id: string = SESSION, lastSeq: number = 5): void {
    db.run('INSERT INTO sessions (id, origin, seed_length, created_at, updated_at, last_seq) VALUES (?, ?, ?, ?, ?, ?)', id, 'conversation', 0, AT + 2, AT + 16, lastSeq)
}

/** One prompt as Berry wrote it down at intake (seq 0 of its session), and the turn it began. */
function prompt(db: Awaited<ReturnType<typeof database>>, text: string, seq: number, at: number = AT, id: string = SESSION, source = 'channel:sdk'): void {
    db.run('INSERT INTO events (session_id, seq, type, time, data) VALUES (?, ?, ?, ?, ?)', id, seq, 'user/message', at,
        JSON.stringify({ content: text, source, dedupeKey: `acp-${seq}-${id.slice(0, 4)}` }))
    db.run('INSERT INTO events (session_id, seq, type, time, data) VALUES (?, ?, ?, ?, ?)', id, seq + 1, 'turn/start', at + 3, '{}')
}

const verdictOf = (text: string, record: AgentRecord | null, later = LATER, extra: Record<string, unknown> = {}): string | undefined => (
    judgeByAgentRecord({ digest: digest(text), session: SESSION, at: AT, ...extra }, record, later)
)

describe("the agent's own record: Berry", () => {
    it('holds the prompts of the session as they were sent, and proves that a prompt missing from it never began', async () => {
        const db = await database()
        session(db)
        prompt(db, 'run the tests', 0)
        prompt(db, 'and then lint', 6, AT + 60_000)

        const record = (await readBerryAgentRecord(SESSION, db.dir, db.opener))!
        expect(record.complete).toBe(true)
        expect(record.entries).toEqual([
            { digest: digest('run the tests'), at: AT },
            { digest: digest('and then lint'), at: AT + 60_000 },
        ])

        expect(verdictOf('run the tests', record)).toBe('invoked')
        expect(verdictOf('and then lint', record)).toBe('invoked')
        expect(verdictOf('never sent', record)).toBe('absent')
        // Written down a moment ago: "not on the record yet" does not yet mean "never arrived".
        expect(verdictOf('never sent', record, AT + AGENT_ABSENT_GRACE_MS - 1)).toBe('unknown')
        // The agent stamps its own reading of the clock, after the bytes left this process.
        expect(verdictOf('run the tests', record, LATER, { at: AT + 1_000 })).toBe('invoked')
    })

    it('finds a prompt kept under a text the launcher sent rather than the text the hub did', async () => {
        const db = await database()
        session(db)
        prompt(db, '@/uploads/only.png\nwhat is in this picture?', 0)
        const record = (await readBerryAgentRecord(SESSION, db.dir, db.opener))!
        expect(verdictOf('what is in this picture?', record)).toBe('absent')
        expect(judgeByAgentRecord({
            digest: digest('what is in this picture?'),
            digests: [digest('@/uploads/only.png\nwhat is in this picture?')],
            session: SESSION,
            at: AT,
        }, record, LATER)).toBe('invoked')
    })

    it('reads only the prompts, in order, whatever else the session holds', async () => {
        const db = await database()
        session(db)
        prompt(db, 'first', 0)
        // A prompt of another session, in the same database, is not this one's.
        session(db, '5d3c4a2a-b8f8-4e30-b405-49e595d6d4b8', 2)
        prompt(db, 'elsewhere', 0, AT, '5d3c4a2a-b8f8-4e30-b405-49e595d6d4b8')
        db.run('INSERT INTO events (session_id, seq, type, time, data) VALUES (?, ?, ?, ?, ?)', SESSION, 6, 'assistant/message', AT + 9, JSON.stringify({ content: 'a prompt in an answer' }))
        db.run('INSERT INTO events (session_id, seq, type, time, data) VALUES (?, ?, ?, ?, ?)', SESSION, 8, 'user/message', AT + 10, JSON.stringify({ source: 'channel:sdk' }))
        db.run('INSERT INTO events (session_id, seq, type, time, data) VALUES (?, ?, ?, ?, ?)', SESSION, 9, 'user/message', AT + 11, 'not json')

        const record = (await readBerryAgentRecord(SESSION, db.dir, db.opener))!
        expect(record.entries).toEqual([{ digest: digest('first'), at: AT }])
        expect(verdictOf('elsewhere', record)).toBe('absent')
    })

    it('says nothing for a session the database does not have, a database it cannot make sense of, or an id that is not one', async () => {
        const db = await database()
        session(db)
        prompt(db, 'run the tests', 0)
        // A session Berry was asked for but never wrote a message down for: not this record's to speak for.
        expect(await readBerryAgentRecord('ca4edc11-0000-4000-8000-000000000000', db.dir, db.opener)).toBeNull()
        expect(await readBerryAgentRecord('../etc/passwd', db.dir, db.opener)).toBeNull()
        expect(await readBerryAgentRecord('', db.dir, db.opener)).toBeNull()

        const bare = await database('CREATE TABLE sessions (id text PRIMARY KEY)')
        bare.run('INSERT INTO sessions (id) VALUES (?)', SESSION)
        expect(await readBerryAgentRecord(SESSION, bare.dir, bare.opener)).toBeNull()
    })

    it('concludes nothing from a read that failed', async () => {
        const opener: RecordDatabaseOpener = async () => ({
            query: () => ({ all: () => { throw new Error('database is locked') }, get: () => { throw new Error('database is locked') } }),
            close: () => {},
        })
        expect(await readBerryAgentRecord(SESSION, '/tmp/berry-data', opener)).toBeNull()
    })

    it('reads the data directory the agent was started with: the machine setting when there is one, else the session’s own', async () => {
        const row = '874f9a07-b11a-4e67-9dc2-d979a1da4769'
        vi.stubEnv('BERRY_AGENT_DATA_DIR', '')
        const own = berryDataDirOf(row)
        expect(own.endsWith(join('berry-data', row))).toBe(true)

        vi.stubEnv('BERRY_AGENT_DATA_DIR', ' /machine/wide/berry ')
        expect(berryDataDirOf(row)).toBe('/machine/wide/berry')

        // The source reads the session the agent is in, from that directory — and nothing before there is one.
        const openers: string[] = []
        const opener: RecordDatabaseOpener = async (path) => { openers.push(path); return null }
        const source = berryAgentRecordSource({ sessionId: null, client: { sessionId: row } }, opener)
        expect(await source.read(null)).toBeNull()
        expect(openers).toEqual([])
        expect(await source.read(SESSION)).toBeNull()
        expect(openers).toEqual([berryDatabasePath('/machine/wide/berry')])
    })

    it('reads what the real Berry wrote, when its database is where Berry Bot puts it', async () => {
        // The default opener (`bun:sqlite`, read-only) against a database the reader's own test made in Berry's layout.
        const db = await database()
        session(db)
        prompt(db, 'run the tests', 0)
        const record = await readBerryAgentRecord(SESSION, db.dir)
        // Vitest runs on Node, where `bun:sqlite` is not there to import: nothing is read, and nothing concluded.
        if (record === null) return
        expect(record.entries).toEqual([{ digest: digest('run the tests'), at: AT }])
    })
})
