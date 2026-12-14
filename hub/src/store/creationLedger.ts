import { createHash, randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import type { SpawnSessionRequest } from '@berry/protocol/apiTypes'

export type CreationKey = { namespace: string; userId: number; machineId: string; requestId: string }
export type CreationReceipt =
    | { type: 'success'; sessionId: string }
    | { type: 'error'; message: string; code?: string; reasonCode?: string; childStarted?: boolean }
    | { type: 'pending' | 'unknown' | 'conflict' | 'missing' }

type Row = { machine: string; fingerprint: string; reserved: string; created: number; state: string; code: string | null; live: string | null }

// A creation has no session ID yet. Treat the target as part of its fingerprint, not its key:
// moving the same request to a different device must not dispatch a second process.
function identity(key: CreationKey): string {
    return createHash('sha256').update(JSON.stringify([key.namespace, key.userId, key.requestId])).digest('hex')
}

export class CreationLedger {
    private ready = false
    constructor(private readonly db: Database) {}

    private ensureTable() {
        if (this.ready) return
        this.db.exec(`CREATE TABLE IF NOT EXISTS session_creation_receipts (
            k TEXT PRIMARY KEY, machine TEXT NOT NULL, fingerprint TEXT NOT NULL,
            reserved TEXT NOT NULL UNIQUE, created INTEGER NOT NULL,
            state TEXT NOT NULL, code TEXT, session_ref TEXT REFERENCES sessions(id) ON DELETE SET NULL
        )`)
        this.ready = true
    }

    read(key: CreationKey, fingerprint?: string): CreationReceipt {
        if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_creation_receipts'").get()) return { type: 'missing' }
        const row = this.db.query<Row, [string, string]>(`SELECT r.*, s.id AS live FROM session_creation_receipts r
            LEFT JOIN sessions s ON s.id = r.session_ref AND s.namespace = ? WHERE r.k = ?`).get(key.namespace, identity(key))
        if (!row) return { type: 'missing' }
        if (row.machine !== key.machineId || (fingerprint && fingerprint !== row.fingerprint)) return { type: 'conflict' }
        if (row.state === 'success' && row.live === row.reserved) return { type: 'success', sessionId: row.reserved }
        if (row.state === 'failed') return { type: 'error', message: 'Session creation failed before launch', ...(row.code ? { code: row.code } : {}), childStarted: false }
        // A late wrapper may adopt its reserved session after the RPC times out or the Core dies.
        // The reservation alone is not proof. Require an adopted, non-archived row and process identity.
        if ((row.state === 'pending' || row.state === 'unknown') && this.db.query(`SELECT 1 FROM sessions
            WHERE id=? AND namespace=? AND created_at>=? AND tag IS NOT NULL AND tag<>?
            AND json_valid(metadata) AND json_extract(metadata,'$.machineId')=?
            AND json_extract(metadata,'$.startedBy')='runner'
            AND COALESCE(json_extract(metadata,'$.lifecycleState'),'') <> 'archived'
            AND json_type(metadata,'$.hostPid')='integer' AND json_extract(metadata,'$.hostPid')>0
            AND length(json_extract(metadata,'$.hostStartMarker'))>0`).get(
            row.reserved, key.namespace, row.created, `machine-spawn:${row.reserved}`, key.machineId
        )) return { type: 'success', sessionId: row.reserved }

        return { type: row.state === 'pending' && Date.now() - row.created < 120_000 ? 'pending' : 'unknown' }
    }

    /** A receipt is not permission to post a draft to a deleted, archived or re-bound session. */
    validTarget(key: CreationKey, sessionId: string): boolean {
        return !!this.db.query(`SELECT 1 FROM sessions s JOIN session_creation_receipts r ON r.reserved=s.id
            WHERE r.k=? AND s.id=? AND s.namespace=? AND r.machine=? AND s.tag IS NOT NULL AND s.tag<>?
            AND json_valid(s.metadata) AND json_extract(s.metadata,'$.machineId')=r.machine
            AND COALESCE(json_extract(s.metadata,'$.lifecycleState'),'')<>'archived'
            AND (r.session_ref=s.id OR r.state IN ('pending','unknown'))`).get(
            identity(key), sessionId, key.namespace, key.machineId, `machine-spawn:${sessionId}`
        )
    }

    async submit(key: CreationKey, request: SpawnSessionRequest, launch: (reservedSessionId: string) => Promise<CreationReceipt>): Promise<CreationReceipt> {
        this.ensureTable()
        const k = identity(key)
        const fingerprint = createHash('sha256').update(JSON.stringify(Object.entries(request).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))).digest('hex')
        const reserved = randomUUID()
        const claim = this.db.query(`INSERT INTO session_creation_receipts(k,machine,fingerprint,reserved,created,state)
            VALUES(?,?,?,?,?,'pending') ON CONFLICT(k) DO NOTHING`).run(k, key.machineId, fingerprint, reserved, Date.now())
        if (!claim.changes) return this.read(key, fingerprint)
        // No write lock is held over the RPC. An interrupted owner remains uncertain, never stolen.
        const result = await launch(reserved).catch(() => ({ type: 'unknown' as const }))
        const ok = result.type === 'success' && result.sessionId === reserved
        const failed = result.type === 'error' && (result.childStarted === false || result.code === 'model_unavailable')
        const state = ok ? 'success' : failed ? 'failed' : 'unknown'
        const updated = this.db.query(`UPDATE session_creation_receipts SET state=?, code=?, session_ref=?
            WHERE k=? AND reserved=? AND state='pending'`).run(state, failed ? result.code ?? null : null, ok ? reserved : null, k, reserved)
        if (!updated.changes || state === 'unknown') return { type: 'unknown' }
        return result
    }
}
