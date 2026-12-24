import { join } from 'node:path'
import { dispatchDigest } from '@/api/dispatchJournal'
import { isRecordSessionId } from '@/api/agentRecordFile'
import { hasRecordRow, hasRecordTable, openRecordDatabase, recordJsonObject, recordRowTime, type RecordDatabaseOpener } from '@/api/agentRecordSqlite'
import type { AgentRecord, AgentRecordEntry, AgentRecordSource } from '@/api/deliveryEvidence'
import { resolveBerryDataDir } from './utils/berryBackend'

/**
 * Berry's own record of the prompts it was given: `sessions.db` in its data directory, which Berry Bot sets for each of
 * its sessions (`resolveBerryDataDir`). A prompt taken is an `events` row of type `user/message`, its text in
 * `data.content`.
 *
 * Measured on Berry 0.1.1-alpha.29 (2026-12-24; `berry acp`, a scratch data directory of the probe's own, no model
 * configured in it):
 *
 * - a prompt is written down the moment Berry takes it — before `turn/start`, before the model is asked. A turn that
 *   failed at once, for want of a provider, has its row all the same;
 * - the row holds the text as it was sent (`data.content`), with `source: "channel:sdk"` and a `dedupeKey` of Berry's own;
 * - `events.session_id` is the ACP session id `session/new` answered;
 * - the database is in WAL mode, and the row is still there after the process is killed hard.
 *
 * So a prompt missing from its session's record never began: `complete` — for a session the database has a row for in
 * `sessions`, which is written with its first message; one it does not have is not this record's to speak for, the
 * database may not even be the one Berry is writing to.
 *
 * Not this record's to say: whether the text Berry kept is the text the hub did. The launcher writes that down
 * (`ApiSessionClient.notePromptWritten`: `asSent`), and a prompt is settled only if one of its forms is found.
 */

export const BERRY_AGENT_RECORD_CLOCK_SLACK_MS = 5_000

/** Where Berry keeps its database: `sessions.db` in the data directory the agent was started with. */
export const berryDatabasePath = (dataDir: string): string => join(dataDir, 'sessions.db')

/**
 * The data directory Berry was started with for this Berry Bot session: the one set for the machine
 * (`BERRY_AGENT_DATA_DIR`), which wins there as it does at the spawn (`berrySpawnEnvOverlay`), or else the session's own.
 */
export function berryDataDirOf(berryBotSessionId: string, env: NodeJS.ProcessEnv = process.env): string {
    return env.BERRY_AGENT_DATA_DIR?.trim() || resolveBerryDataDir(berryBotSessionId, env)
}

/**
 * The prompts on one session's record. `null` when nothing can be read — no database, a session id that is not one, a
 * layout this reader does not know, or a session the database does not have.
 */
export async function readBerryAgentRecord(
    sessionId: string,
    dataDir: string,
    opener?: RecordDatabaseOpener
): Promise<AgentRecord | null> {
    if (!isRecordSessionId(sessionId)) return null
    const db = await (opener ?? openRecordDatabase)(berryDatabasePath(dataDir))
    if (!db) return null
    try {
        if (!hasRecordTable(db, 'events') || !hasRecordTable(db, 'sessions')) return null
        // A session the database does not have is not this record's to speak for.
        if (!hasRecordRow(db.query('SELECT id FROM sessions WHERE id = ?').get(sessionId))) return null
        const entries: AgentRecordEntry[] = []
        for (const row of db.query("SELECT time, data FROM events WHERE session_id = ? AND type = 'user/message' ORDER BY seq ASC").all(sessionId)) {
            const { time, data } = row as { time: unknown; data: unknown }
            const content = recordJsonObject(data)?.content
            if (typeof content !== 'string') continue
            const at = recordRowTime(time)
            entries.push({ digest: dispatchDigest(content), ...(at !== undefined ? { at } : {}) })
        }
        return { entries, complete: true, clockSlackMs: BERRY_AGENT_RECORD_CLOCK_SLACK_MS }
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
 * The record of the session a prompt was written into. `null` until Berry has said which session it is, and for a
 * session that is not one: nothing is concluded from a record that was not read.
 */
export function berryAgentRecordSource(
    session: {
        /** The agent's own session — the ACP session id — or `null` before Berry has opened one. */
        sessionId: string | null
        /** The Berry Bot session client: its session row names the data directory the agent was started in. */
        client: { sessionId: string }
    },
    opener?: RecordDatabaseOpener
): AgentRecordSource {
    return {
        // The whole of one session's record is read every time: it is a query on an indexed column, however long the session.
        read: async (nativeSession) => {
            const id = nativeSession ?? session.sessionId
            return id ? readBerryAgentRecord(id, berryDataDirOf(session.client.sessionId), opener) : null
        },
    }
}
