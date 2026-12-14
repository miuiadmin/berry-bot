import { createHash, createHmac, randomBytes } from 'node:crypto'
import { MESSAGES_PAGE_MAX, type MessagesResponse } from '@berry/protocol/apiTypes'
import type { TimelineQuery, TimelineQueryResponse } from '@berry/protocol/timeline'

type Principal = { namespace: string; userId: number }

function scopeOf(principal: Principal, sessionId: string, projection: string, limit: number): string {
    return digest(JSON.stringify([principal.namespace, principal.userId, sessionId, projection, limit]))
}

type Entry = {
    scope: string
    epoch: number
    signature: string
    stamp?: string
    page?: TimelineQueryResponse['page']
    revisions: Map<string, string>
    expires: number
    bytes: number
}

const digest = (s: string) => createHash('sha256').update(s).digest('base64url')

/** Disposable, process-local read hints. No bodies, credentials or authorization decisions.
 * Entries are immutable so concurrent clients can branch off the same base safely. */
export class TimelineViews {
    private readonly entries = new Map<string, Entry>()
    private bytes = 0
    private readonly previewSecret = randomBytes(32)

    constructor(
        private readonly maxBytes = 8 * 1024 * 1024,
        private readonly ttlMs = 6 * 60_000,
        private readonly now = () => Date.now()
    ) {}

    private remove(key: string, entry: Entry): void {
        this.bytes -= entry.bytes
        this.entries.delete(key)
    }

    private lookup(key: string | undefined, scope: string, promote = true): Entry | undefined {
        if (!key) return
        const entry = this.entries.get(key)
        if (!entry || entry.scope !== scope) return
        if (entry.expires <= this.now()) {
            this.remove(key, entry)
            return
        }
        if (promote) {
            this.entries.delete(key)
            this.entries.set(key, entry)
        }
        return entry
    }

    private save(entry: Entry): string {
        const key = randomBytes(24).toString('base64url')
        // An unusually large queue can exceed the entire cache. Its next read resets.
        if (entry.bytes > this.maxBytes) return key
        for (const [id, oldest] of this.entries) {
            if (this.bytes + entry.bytes <= this.maxBytes) break
            this.remove(id, oldest)
        }
        this.entries.set(key, entry)
        this.bytes += entry.bytes
        return key
    }

    /** A warm foreground hit returns the complete original manifest, not reconstructed bodies. */
    unchanged(principal: Principal, sessionId: string, query: TimelineQuery, stamp: string | null): TimelineQueryResponse | null {
        const { base, projection, intent } = query
        if (!stamp || !base) return null
        const entry = this.lookup(base, scopeOf(principal, sessionId, projection, intent.limit))
        if (!entry?.page || entry.stamp !== stamp) return null
        entry.expires = this.now() + this.ttlMs
        return { contract: 1, sessionId, projection, result: 'unchanged', base, next: base,
            stamp, page: entry.page, messages: [] }
    }

    /** The HMAC binds the storage version to this actor, engine and exact projection. */
    indexedPreviewToken(principal: Principal, sessionId: string, limit: number, stamp: string): string {
        return createHmac('sha256', this.previewSecret)
            .update(scopeOf(principal, sessionId, 'messages.preview.v1', limit))
            .update(':v1:').update(stamp).digest('base64url')
    }

    /** An advisory check never advances, refreshes or issues a tail handle. */
    check(principal: Principal, sessionId: string, base: string, read: () => MessagesResponse | null | 'deferred', stamp?: string | null) {
        const entry = this.lookup(base, scopeOf(principal, sessionId, 'messages.v1', MESSAGES_PAGE_MAX), false)
        if (!entry) return 'reset'
        if (stamp && entry.stamp === stamp) return 'unchanged'
        const snapshot = read()
        if (!snapshot) return 'unavailable'
        if (snapshot === 'deferred') return 'deferred'
        if (entry.epoch !== snapshot.page.epoch) return 'reset'
        if (entry.revisions.size !== snapshot.messages.length) return 'changed'
        const rowHashes = snapshot.messages.map(row => ({ id: row.id, hash: row.rowHash }))
        if (entry.signature !== digest(JSON.stringify({ ...snapshot.page, rowHashes }))) return 'changed'
        for (const row of snapshot.messages) {
            if (!row.rowHash || entry.revisions.get(row.id) !== digest(JSON.stringify(row))) return 'changed'
        }
        return 'unchanged'
    }

    /** Separate, stateless preview validators cannot evict verified foreground views. */
    previewToken(principal: Principal, sessionId: string, data: MessagesResponse): string {
        const scope = scopeOf(principal, sessionId, 'messages.preview.v1', data.page.limit)
        return createHmac('sha256', this.previewSecret).update(scope).update(JSON.stringify(data)).digest('base64url')
    }

    respond(
        principal: Principal,
        sessionId: string,
        query: TimelineQuery,
        snapshot: MessagesResponse,
        allowPatch: boolean,
        stamp?: string | null
    ): TimelineQueryResponse {
        const { projection, base } = query
        const scope = scopeOf(principal, sessionId, projection, query.intent.limit)
        const previous = this.lookup(base, scope)
        const reset = base !== undefined && (!previous || previous.epoch !== snapshot.page.epoch)
        const revisions = new Map<string, string>()
        const changed: Array<typeof snapshot.messages[number] & { rowHash: string }> = []
        let bytes = 384
        let changedBytes = 0
        let allBytes = 0
        const rows = snapshot.messages.map(row => {
            if (!row.rowHash || revisions.has(row.id)) throw new Error('Invalid labelled timeline row')
            const labelled = { ...row, rowHash: row.rowHash }
            // The legacy 48-bit hash alone does not include every projected field.
            const encoded = JSON.stringify(labelled)
            const revision = digest(encoded)
            revisions.set(row.id, revision)
            bytes += 192 + 2 * row.id.length
            const length = Buffer.byteLength(encoded)
            allBytes += length
            if (previous?.revisions.get(row.id) !== revision) {
                changed.push(labelled)
                changedBytes += length
            }
            return labelled
        })
        const page = {
            ...snapshot.page,
            direction: 'latest' as const, nextAfterSeq: null, nextAfterAt: null, reset: false,
            rowHashes: rows.map(row => ({ id: row.id, hash: row.rowHash }))
        }
        if (projection === 'messages.preview.v1') delete page.readThroughRevision
        const meta = JSON.stringify(page)
        const signature = digest(meta)
        const same = !reset && previous && previous.signature === signature && changed.length === 0
        const overhead = Buffer.byteLength(meta)
        const worthPatch = changed.length < rows.length &&
            (overhead + changedBytes) * 10 <= (overhead + allBytes) * 7
        const result = reset ? 'reset'
            : !previous || !allowPatch ? 'replace'
            : same ? 'unchanged'
            : worthPatch ? 'patch' : 'replace'
        // Clients expire idle bases after five minutes. Renew a matching view on use,
        // but never extend it on an access failure or in another scope.
        if (same && previous) {
            previous.expires = this.now() + this.ttlMs
            // A historical edit may leave this tail byte-identical. Rebind only after full comparison.
            if (stamp && previous.page) previous.stamp = stamp
        }
        const next = same && base ? base : this.save({
            scope, epoch: page.epoch, signature, revisions,
            ...(stamp ? { stamp, page } : {}),
            bytes: bytes + (stamp ? overhead + rows.length * 64 : 0), expires: this.now() + this.ttlMs
        })
        return {
            contract: 1, sessionId, projection, result, ...(base ? { base } : {}), next,
            ...(stamp ? { stamp } : {}), page: { ...page, reset },
            messages: result === 'patch' || result === 'unchanged' ? changed : rows
        }
    }
}
