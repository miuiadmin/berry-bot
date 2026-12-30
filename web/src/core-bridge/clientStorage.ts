/**
 * What the client core keeps in the page's `localStorage`, and which of it is dead.
 *
 * The wasm client (`BerryClientWasm`) stores under one prefix per hub and account —
 * `berry_client_v1:<hash of hub URL and token>` (see `createDefaultClient` in index.ts) — and
 * never says when a write is refused: storage that will not take a write is simply not written to.
 * Until 2026-12-30 (D9) it wrote each open session's whole state there as well, under
 * `<prefix>.session.<id>`, on every event, and never read it back. A large session is megabytes;
 * the page's quota (about five million characters) filled without a sign, and the first thing
 * seen of it was the shell's send outbox — the record written before a message leaves the page —
 * failing to save, which refuses the send (lib/sendOutbox).
 *
 * D9 stopped those writes and made the client purge its own prefix's rows as it starts. Rows under
 * another prefix (another account, a token changed since) nothing purged, and a page whose client
 * never starts purges none at all. So the shell sweeps them itself: as the core facade is created,
 * and whenever a store asks for room (`lib/storagePressure`) — a send is not refused while what
 * fills the store is dead.
 */
import { onStoragePressure } from '@/lib/storagePressure'

/** Every row the client core ever wrote per session, of any prefix: write-only then, unread now. */
const DEAD_SESSION_ROW = /^berry_client_v1:[^.#]*\.session\./

function localStore(): Storage | null {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage
    } catch {
        return null
    }
}

/**
 * Removes every dead session row of the client core, under any prefix, and says whether any went.
 * Nothing else in the store is touched: the outbox and state of every prefix are the client's own.
 */
export function reclaimDeadClientStorage(): boolean {
    const store = localStore()
    if (!store) return false
    let removed = false
    for (let at = store.length - 1; at >= 0; at -= 1) {
        const key = store.key(at)
        if (key === null || !DEAD_SESSION_ROW.test(key)) continue
        try {
            store.removeItem(key)
            removed = true
        } catch {
            // One the store will not let go does not stop the rest.
        }
    }
    return removed
}

onStoragePressure(reclaimDeadClientStorage)
