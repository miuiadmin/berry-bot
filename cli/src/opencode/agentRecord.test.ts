import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dispatchDigest } from '@/api/dispatchJournal'
import { AGENT_ABSENT_GRACE_MS, judgeByAgentRecord, type AgentRecord } from '@/api/deliveryEvidence'
import { opencodeAgentRecordSource, opencodeDatabasePath, readOpencodeAgentRecord, type RecordDatabaseOpener } from './agentRecord'

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

// The tables of the database opencode 1.19.6 created on 2026-12-24, with the columns this reads and the rest left out.
// `session_input` and `session_message` it creates too, and wrote nothing to in any run measured.
const SCHEMA = `
CREATE TABLE session (id text PRIMARY KEY, title text NOT NULL, directory text NOT NULL, version text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL);
CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
CREATE INDEX message_session_time_created_id_idx ON message (session_id, time_created, id);
CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
CREATE TABLE session_input (id text PRIMARY KEY, session_id text NOT NULL, prompt text NOT NULL, delivery text NOT NULL, admitted_seq integer NOT NULL, promoted_seq integer, time_created integer NOT NULL);
CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
`

type Statement = { all: (...params: unknown[]) => unknown[]; get: (...params: unknown[]) => unknown; run: (...params: unknown[]) => unknown }
type DatabaseSyncLike = { exec: (sql: string) => void; prepare: (sql: string) => Statement; close: () => void }

const roots: string[] = []
afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
    vi.unstubAllEnvs()
})

/** A real SQLite database with OpenCode's tables in it, and the opener a reader is given for it. */
async function database(schema = SCHEMA): Promise<{
    run: (sql: string, ...params: unknown[]) => void
    file: string
    opener: RecordDatabaseOpener
    opened: string[]
}> {
    const dir = mkdtempSync(join(tmpdir(), 'opencode-record-'))
    roots.push(dir)
    // OpenCode's home for the test: the reader looks for the database there.
    vi.stubEnv('OPENCODE_HOME', dir)
    const file = join(dir, 'opencode.db')
    const { DatabaseSync } = await import('node:sqlite') as unknown as { DatabaseSync: new (path: string) => DatabaseSyncLike }
    const db = new DatabaseSync(file)
    for (const statement of schema.split(';').map((text) => text.trim()).filter(Boolean)) db.exec(statement)
    const opened: string[] = []
    return {
        file,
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

const SESSION = 'ses_d5878193dffeDoHle8RuD4dvdH'
const AT = 1798107031243
const LATER = AT + AGENT_ABSENT_GRACE_MS + 1
const digest = (text: string): string => dispatchDigest(text)

/** A user message with one text part, as opencode 1.19.6 kept a prompt sent over ACP. */
function prompt(db: Awaited<ReturnType<typeof database>>, id: string, sessionId: string, text: string, at = AT): void {
    db.run('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)', id, sessionId, at, at,
        JSON.stringify({ role: 'user', time: { created: at }, agent: 'build', model: { providerID: 'fake', modelID: 'fake-model' }, summary: { diffs: [] } }))
    db.run('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)', `prt_${id}`, id, sessionId, at, at,
        JSON.stringify({ type: 'text', text, synthetic: false, time: { start: at, end: at } }))
}

const verdictOf = (text: string, record: AgentRecord | null, later = LATER, extra: Record<string, unknown> = {}): string | undefined => (
    judgeByAgentRecord({ digest: digest(text), session: SESSION, at: AT, ...extra }, record, later)
)

describe('the agent\'s own record: OpenCode', () => {
    it('holds the prompts of the session as they were sent, and proves that a prompt missing from it never began', async () => {
        const db = await database()
        db.run('INSERT INTO session (id, title, directory, version, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)', SESSION, 'ok', '/private/tmp/work', '1.19.6', AT - 9, AT)
        prompt(db, 'msg_first', SESSION, 'ACP the first prompt')
        // The model's answer, and the step it took: not a prompt.
        db.run('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)', 'msg_reply', SESSION, AT + 1, AT + 1,
            JSON.stringify({ parentID: 'msg_first', role: 'assistant', time: { created: AT + 1, completed: AT + 300 } }))
        db.run('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)', 'prt_step', 'msg_reply', SESSION, AT + 1, AT + 1,
            JSON.stringify({ type: 'step-start' }))
        db.run('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)', 'prt_answer', 'msg_reply', SESSION, AT + 2, AT + 2,
            JSON.stringify({ type: 'text', text: 'ok' }))
        // A prompt sent while the turn ran: written at once, as its own user message.
        prompt(db, 'msg_injected', SESSION, 'ACP injected while it runs', AT + 900)

        const record = await readOpencodeAgentRecord(SESSION, db.opener)!
        expect(record).not.toBeNull()
        expect(record!.entries).toEqual([
            { digest: digest('ACP the first prompt'), nativeId: 'msg_first', at: AT },
            { digest: digest('ACP injected while it runs'), nativeId: 'msg_injected', at: AT + 900 },
        ])
        expect(record!.complete).toBe(true)
        expect(record!.coversSince).toBeUndefined()
        expect(verdictOf('ACP the first prompt', record)).toBe('invoked')
        expect(verdictOf('ACP injected while it runs', record)).toBe('invoked')
        // Before the model was asked with it: on the record all the same, and settled at once.
        expect(judgeByAgentRecord({ digest: digest('ACP the first prompt'), session: SESSION, at: AT - 5 }, record, AT)).toBe('invoked')
        expect(verdictOf('a prompt never written', record)).toBe('absent')
        // Too soon after the write to say so.
        expect(verdictOf('a prompt never written', record, AT + 1_000)).toBe('unknown')
        // The database was looked for where OpenCode keeps it.
        expect(db.opened).toHaveLength(1)
    })

    it('finds the first prompt of a session, which goes out with an instruction before it, by the text as sent', async () => {
        const db = await database()
        db.run('INSERT INTO session (id, title, directory, version, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)', SESSION, 'New session', '/private/tmp/work', '1.19.6', AT - 9, AT)
        const instruction = 'You have these tools available through Berry Bot.\n\n'
        prompt(db, 'msg_first', SESSION, `${instruction}deploy the release`)
        const record = (await readOpencodeAgentRecord(SESSION, db.opener))!
        // By the text the hub sent alone it is nowhere: that is why the launcher writes the text as sent down with it.
        expect(verdictOf('deploy the release', record)).toBe('absent')
        expect(verdictOf('deploy the release', record, LATER, { digests: [digest(`${instruction}deploy the release`)] })).toBe('invoked')
        expect(verdictOf('deploy the release', record, AT + 1_000, { digests: [digest(`${instruction}deploy the release`)] })).toBe('invoked')
        // A command, which OpenCode may expand before it keeps it, is never called never arrived.
        expect(verdictOf('/review', record, LATER, { rewritten: true })).toBe('unknown')
    })

    it('finds a prompt kept as several text parts by any of the ways its parts may have been written down as one text', async () => {
        const db = await database()
        db.run('INSERT INTO session (id, title, directory, version, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)', SESSION, 'ok', '/private/tmp/work', '1.19.6', AT - 9, AT)
        db.run('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)', 'msg_parts', SESSION, AT, AT, JSON.stringify({ role: 'user' }))
        db.run('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)', 'prt_file', 'msg_parts', SESSION, AT, AT,
            JSON.stringify({ type: 'file', url: 'file:///private/tmp/work/README.md', filename: 'README.md', mime: 'text/markdown' }))
        db.run('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)', 'prt_a', 'msg_parts', SESSION, AT + 1, AT + 1, JSON.stringify({ type: 'text', text: 'look at ' }))
        db.run('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)', 'prt_b', 'msg_parts', SESSION, AT + 2, AT + 2, JSON.stringify({ type: 'text', text: ' please' }))
        const record = (await readOpencodeAgentRecord(SESSION, db.opener))!
        expect(record!.entries).toHaveLength(3)
        expect(verdictOf('look at \n please', record)).toBe('invoked')
        expect(verdictOf('look at  please', record)).toBe('invoked')
        expect(verdictOf('look at   please', record)).toBe('invoked')
        expect(verdictOf('look at @"README.md" please', record, LATER, { digests: ['look at \n please', 'look at  please'].map(digest) })).toBe('invoked')
    })

    it('says nothing from a database it cannot make sense of: none there, a session it does not have, or a layout it does not know', async () => {
        const db = await database()
        // No session in it yet: not this record's to speak for — the database may not be the one OpenCode is writing to.
        expect(await readOpencodeAgentRecord(SESSION, db.opener)).toBeNull()
        db.run('INSERT INTO session (id, title, directory, version, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)', SESSION, 'New session', '/private/tmp/work', '1.19.6', AT - 9, AT)
        // A session OpenCode created and was never given a prompt: complete and empty, as a missing prompt never arrived is.
        const empty = await readOpencodeAgentRecord(SESSION, db.opener)!
        expect(empty).toEqual({ entries: [], complete: true, clockSlackMs: 5_000 })
        expect(verdictOf('a prompt never written', empty)).toBe('absent')
        expect(await readOpencodeAgentRecord('ses_not_in_it', db.opener)).toBeNull()
        expect(await readOpencodeAgentRecord('../etc/passwd', db.opener)).toBeNull()
        expect(await readOpencodeAgentRecord('', db.opener)).toBeNull()
        // No database at all.
        const missing = await database()
        expect(await readOpencodeAgentRecord(SESSION, async () => null)).toBeNull()
        expect(missing.opened).toEqual([])
        // A database without any table a prompt is kept in.
        const bare = await database('CREATE TABLE session (id text PRIMARY KEY, title text NOT NULL)')
        bare.run('INSERT INTO session (id, title) VALUES (?, ?)', SESSION, 'x')
        expect(await readOpencodeAgentRecord(SESSION, bare.opener)).toBeNull()
        // A read that fails says nothing.
        expect(await readOpencodeAgentRecord(SESSION, async () => ({ query: () => { throw new Error('database is locked') }, close: () => {} }))).toBeNull()
    })

    it('reads the later layout for what it finds, and vouches for a missing prompt only where a real database was read for it', async () => {
        // A session of the later layout: `session_v2`, its messages in `session_message` with the text in `data.text`.
        const later = await database(`${SCHEMA}
            CREATE TABLE session_v2 (id text PRIMARY KEY, title text NOT NULL, directory text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL);`)
        later.run('INSERT INTO session_v2 (id, title, directory, time_created, time_updated) VALUES (?, ?, ?, ?, ?)', SESSION, 'ok', '/private/tmp/work', AT - 9, AT)
        later.run('INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)', 'msg_later', SESSION, 'user', 1, AT, AT, JSON.stringify({ text: 'deploy the release' }))
        later.run('INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)', 'msg_answer', SESSION, 'assistant', 2, AT + 1, AT + 1, JSON.stringify({ content: [{ type: 'text', text: 'Deploying' }] }))
        const record = (await readOpencodeAgentRecord(SESSION, later.opener))!
        expect(record!.entries).toEqual([{ digest: digest('deploy the release'), nativeId: 'msg_later', at: AT }])
        expect(verdictOf('deploy the release', record)).toBe('invoked')
        // No real database in this layout has been read: one missing is not this record's to settle.
        expect(record.complete).toBe(false)
        expect(verdictOf('a prompt never written', record)).toBe('unknown')
    })

    it('reads the session OpenCode is in now, and nothing until OpenCode has said which it is', async () => {
        const db = await database()
        db.run('INSERT INTO session (id, title, directory, version, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)', SESSION, 'ok', '/private/tmp/work', '1.19.6', AT - 9, AT)
        db.run('INSERT INTO session (id, title, directory, version, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)', 'ses_earlier', 'ok', '/private/tmp/work', '1.19.6', AT - 9_000, AT)
        prompt(db, 'msg_first', SESSION, 'the current session')
        prompt(db, 'msg_old', 'ses_earlier', 'an earlier session', AT - 9_000)
        let current: string | null = null
        const source = opencodeAgentRecordSource({ nativeSessionId: () => current }, db.opener)
        expect(await source.read(null)).toBeNull()
        current = SESSION
        expect((await source.read(null))!.entries.map((entry) => entry.digest)).toEqual([digest('the current session')])
        // A prompt written into another session of the same OpenCode.
        expect((await source.read('ses_earlier'))!.entries.map((entry) => entry.digest)).toEqual([digest('an earlier session')])
        expect(await source.read('../etc/passwd')).toBeNull()
        expect(await source.read('ses_not_in_it')).toBeNull()
    })

    it('opens the database where OpenCode keeps it: under the home it was given, or the data directory', async () => {
        vi.stubEnv('OPENCODE_HOME', '/tmp/berry-opencode-home')
        vi.stubEnv('XDG_DATA_HOME', '/tmp/berry-xdg-data')
        const openers: string[] = []
        const opener: RecordDatabaseOpener = async (path) => { openers.push(path); return null }
        expect(await readOpencodeAgentRecord(SESSION, opener)).toBeNull()
        expect(openers).toEqual(['/tmp/berry-opencode-home/opencode.db'])
        expect(opencodeDatabasePath({ OPENCODE_HOME: ' /tmp/a-thing ', XDG_DATA_HOME: '/tmp/b-thing' })).toBe('/tmp/a-thing/opencode.db')
        expect(opencodeDatabasePath({ XDG_DATA_HOME: '/tmp/b-thing' })).toBe('/tmp/b-thing/opencode/opencode.db')
        expect(opencodeDatabasePath({}).endsWith(join('.local', 'share', 'opencode', 'opencode.db'))).toBe(true)
    })
})
