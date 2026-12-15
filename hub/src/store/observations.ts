import { createHash, randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import { ObservationBatchSchema, type ObservationEvent } from '@berry/protocol/observation'
import { prepareCached } from './statementCache'

export type ObservationScope = { namespace: string; machineId: string; sessionId?: string; source: 'agent' | 'session' | 'core' }
export function opaque(...ids: string[]): string {
    return createHash('sha256').update(JSON.stringify(ids)).digest('hex').slice(0, 32)
}

// Use the existing telemetry retention and row caps. Idempotency is scoped to the
// authenticated origin, never just the UUID supplied by a remote process.
export function saveObservations(db: Database, scope: ObservationScope, events: ObservationEvent[], version: string, now = Date.now()): void {
    const batch = ObservationBatchSchema.parse(events)
    const { namespace, machineId, sessionId, source } = scope
    const device = opaque(namespace, machineId)
    const session = sessionId ? opaque(namespace, sessionId) : null
    const insert = prepareCached(db, `INSERT INTO telemetry_events
        (id,ts,received_at,namespace,device_id,device_kind,domain,kind,severity,session_id,fingerprint,data_json,hub_version)
        VALUES (?,?,?,?,?,?,'diag',?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
    db.transaction(() => {
        for (const e of batch) {
            // Expired events are no longer useful. Never let a clock skew pin data forever.
            if (e.at < now - 86400000 || e.at > now + 300000) continue
            const id = opaque(namespace, machineId, sessionId ?? '', source, e.id)
            const severity = ['failed', 'unknown', 'rejected'].includes(e.outcome ?? '') ? 'warn' : 'info'
            const { id: _eventId, at: _time, kind, ...detail } = e
            insert.run(`operation:${id}`, e.at, now, namespace, device, source, `operation.${kind}`, severity,
                session, e.trace ?? null, JSON.stringify(detail), version)
        }
    })()
}

export function queryObservations(db: Database, namespace: string, filter: { sessionId?: string; machineId?: string; trace?: string; since: number; limit: number }) {
    const where = ["namespace=?", "domain='diag'", "id LIKE 'operation:%'", "kind LIKE 'operation.%'", 'received_at>=?']
    const args: (string | number)[] = [namespace, filter.since]
    if (filter.sessionId) { where.push('session_id=?'); args.push(opaque(namespace, filter.sessionId)) }
    if (filter.machineId) { where.push('device_id=?'); args.push(opaque(namespace, filter.machineId)) }
    if (filter.trace) { where.push('fingerprint=?'); args.push(filter.trace) }
    args.push(Math.max(1, Math.min(200, filter.limit)))
    const rows = db.query<{ id:string; ts:number; receivedAt:number; source:string; device:string; session:string|null; severity:string; kind:string; detail:string; coreVersion:string }, (number|string)[]>(`
        SELECT id,ts,received_at AS receivedAt,device_kind AS source,device_id AS device,session_id AS session,
               severity,kind,data_json AS detail,hub_version AS coreVersion
        FROM telemetry_events WHERE ${where.join(' AND ')} ORDER BY received_at DESC,ts DESC,id DESC LIMIT ?`).all(...args)
    return rows.map(row => ({ ...row, detail: JSON.parse(row.detail) }))
}

export function coreObservation(sessionId: string, localId: string | undefined, info: Omit<ObservationEvent, 'id'|'at'|'trace'>): ObservationEvent {
    return { id: randomUUID(), at: Date.now(), ...info, ...(localId ? {trace: opaque(sessionId, localId)} : {}) }
}
