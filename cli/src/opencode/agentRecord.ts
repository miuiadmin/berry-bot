import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { dispatchDigest } from '@/api/dispatchJournal'
import { isRecordSessionId } from '@/api/agentRecordFile'
import type { AgentRecord, AgentRecordEntry, AgentRecordSource } from '@/api/deliveryEvidence'

/**
 * OpenCode's own record of the prompts it was given: its database, `opencode.db` in its data directory (where the
 * local-session importer finds it: `getOpencodeDbPath`). A prompt taken is a `message` row of the `user` role, with its
 * text in `part` rows of the `text` kind.
 *
 * Measured on opencode 1.19.6 (2026-12-24; `opencode acp` and its HTTP server alike, the model a local stand-in, the
 * data directory a scratch one):
 *
 * - a prompt is written to the database before the model is asked with it, as the text that was sent, and the session
 *   has its row in `session` from the moment it is created;
 * - a prompt sent while a turn runs — a concurrent `session/prompt`, which is what a steer is here — is written just
 *   so, at once, and joins the running turn;
 * - `session_input` and `session_message`, which this build creates too, stayed empty throughout.
 *
 * So the record is written down before any work on a prompt begins, and a prompt missing from its session's record never
 * began: `complete`. The reader vouches for that only where it has made sense of the database at all — every table a
 * prompt can be kept in was there to be read (`message` with `part`, or `session_message` in a later layout), and the
 * session is in it.
 *
 * Not this record's to say: the text as it was sent may differ from the text the hub did — the first prompt of a session
 * carries an instruction before it — and a command is expanded before it is kept. The launcher writes those down
 * (`ApiSessionClient.notePromptWritten`: `asSent`, and `rewritten`), and a prompt in one of them is settled only if one of
 * its forms is found.
 */

export const OPENCODE_AGENT_RECORD_CLOCK_SLACK_MS = 5_000

/**
 * Where OpenCode keeps its database: its home when `OPENCODE_HOME` says, and otherwise `opencode/opencode.db` under the
 * data directory. The same resolution as the local-session importer's (`modules/common/opencodeSessions.ts`, which is
 * that module's own to import); OpenCode itself reads the same two variables.
 */
export function opencodeDatabasePath(env: NodeJS.ProcessEnv = process.env): string {
    const home = env.OPENCODE_HOME?.trim()
    if (home) return join(home, 'opencode.db')
    return join(env.XDG_DATA_HOME?.trim() || join(homedir(), '.local', 'share'), 'opencode', 'opencode.db')
}

/** The ways the text parts of one message may have been written down as one text (`DispatchRecord.digests`). */
const JOINERS: readonly string[] = ['\n', '', ' ']

/** The least of a SQLite database the reader uses: `bun:sqlite`'s `Database` has it. */
export type RecordDatabase = {
    query: (sql: string) => { all: (...params: unknown[]) => unknown[]; get: (...params: unknown[]) => unknown }
    close: () => void
}

export type RecordDatabaseOpener = (path: string) => Promise<RecordDatabase | null>

/** Whether a query gave a row: `bun:sqlite` answers `null` for none, `node:sqlite` `undefined`. */
const hasRow = (row: unknown): boolean => row !== null && row !== undefined

let defaultOpener: RecordDatabaseOpener | null = null

/**
 * Opens the database read-only, waiting for a writer rather than failing: OpenCode is writing to it all the while. One
 * that cannot be opened is simply not read — a runtime without `bun:sqlite`, or a database a read-only connection cannot
 * bring back in order after OpenCode itself was killed. Nothing is concluded from it, and the question is asked again.
 */
const resolveOpener = async (): Promise<RecordDatabaseOpener> => {
    if (!defaultOpener) {
        defaultOpener = async (path) => {
            if (!existsSync(path)) return null
            try {
                const { Database } = await import('bun:sqlite')
                const db = new Database(path, { readonly: true }) as unknown as RecordDatabase & { exec?: (sql: string) => void }
                try {
                    db.exec?.('PRAGMA busy_timeout = 5000')
                } catch {
                    // An older runtime without `exec`: the read fails, and nothing is concluded from it.
                }
                return db
            } catch {
                return null
            }
        }
    }
    return defaultOpener
}

const asRecord = (value: unknown): Record<string, unknown> | null => (
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
)

const parse = (value: unknown): Record<string, unknown> | null => {
    if (typeof value !== 'string' || !value.trim()) return null
    try {
        return asRecord(JSON.parse(value))
    } catch {
        return null
    }
}

/** Table names are constants here, so they are inlined: SQLite takes none as bound parameters. */
const hasTable = (db: RecordDatabase, table: string): boolean => {
    try {
        const row = db.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${table}'`).get() as { name?: unknown } | null | undefined
        return row?.name === table
    } catch {
        return false
    }
}

/** The moment of a row's creation, in ms since epoch; OpenCode writes milliseconds. */
const rowTime = (value: unknown): number | undefined => (
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
)

/**
 * The prompts on one session's record. `null` when nothing can be read — no database, a session id that is not one, a
 * layout this reader does not know, or a session the database does not have.
 *
 * The record vouches for a prompt that is *not* on it (`AgentRecord.complete`) only for the layout a real database was
 * read for: `message` with `part`, the session in `session`. In the later layout (`session_v2`, `session_message`) a
 * prompt that is found was taken, and one that is missing is not this record's to settle.
 */
export async function readOpencodeAgentRecord(sessionId: string, opener?: RecordDatabaseOpener): Promise<AgentRecord | null> {
    if (!isRecordSessionId(sessionId)) return null
    const db = await (opener ?? await resolveOpener())(opencodeDatabasePath())
    if (!db) return null
    try {
        const entries: AgentRecordEntry[] = []
        /** One recorded prompt: by each of its forms, once. */
        const hold = (texts: string[], nativeId: unknown, at: number | undefined): void => {
            if (texts.length === 0) return
            const forms = texts.length === 1 ? [texts[0]!] : JOINERS.map((joiner) => texts.join(joiner))
            for (const form of new Set(forms)) {
                entries.push({ digest: dispatchDigest(form), ...(typeof nativeId === 'string' ? { nativeId } : {}), ...(at !== undefined ? { at } : {}) })
            }
        }
        const inTable = (table: string): boolean => hasTable(db, table) && hasRow(db.query(`SELECT id FROM ${table} WHERE id = ?`).get(sessionId))
        const rows = hasTable(db, 'message') && hasTable(db, 'part')
        const laterRows = hasTable(db, 'session_message')
        if (!rows && !laterRows) return null
        if (rows) {
            for (const row of db.query('SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC').all(sessionId)) {
                const { id, data, time_created: created } = row as { id: unknown; data: unknown; time_created: unknown }
                if (parse(data)?.role !== 'user') continue
                const parts = db.query('SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC, id ASC').all(id)
                hold(parts
                    .map((part) => parse((part as { data?: unknown }).data))
                    .filter((part): part is Record<string, unknown> => part?.type === 'text' && typeof part.text === 'string')
                    .map((part) => part.text as string), id, rowTime(created))
            }
        }
        if (laterRows) {
            // The later layout: the envelope in `type`, a user row's text in `data.text` (as the local-session importer
            // reads it). A migrated session keeps its earlier messages in `message`, and the ones after in here.
            for (const row of db.query('SELECT id, type, data, time_created FROM session_message WHERE session_id = ? ORDER BY seq ASC').all(sessionId)) {
                const { id, type, data, time_created: created } = row as { id: unknown; type: unknown; data: unknown; time_created: unknown }
                if (type !== 'user') continue
                const text = parse(data)?.text
                hold(typeof text === 'string' ? [text] : [], id, rowTime(created))
            }
        }
        // A session the database does not have is not this record's to speak for: the database may not even be the one
        // OpenCode is writing to.
        const inSession = inTable('session')
        const inLaterSession = inTable('session_v2')
        if (!inSession && !inLaterSession) return null
        return { entries, complete: inSession && rows, clockSlackMs: OPENCODE_AGENT_RECORD_CLOCK_SLACK_MS }
    } catch {
        // A read that failed says nothing: not a prompt missing.
        return null
    } finally {
        try {
            db.close()
        } catch {
            // Nothing turns on a database that would not close.
        }
    }
}

/**
 * The record of the session a prompt was written into. `null` until OpenCode has said which session it is, and for a
 * session that is not one: nothing is concluded from a record that was not read.
 */
export function opencodeAgentRecordSource(
    session: { nativeSessionId: () => string | null },
    opener?: RecordDatabaseOpener
): AgentRecordSource {
    return {
        // The whole of one session's record is read every time: it is a query on an indexed column, however long the session.
        read: async (nativeSession) => {
            const id = nativeSession ?? session.nativeSessionId()
            return id ? readOpencodeAgentRecord(id, opener) : null
        },
    }
}
