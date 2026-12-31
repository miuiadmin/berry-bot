/**
 * Multi-tab Leader coordination (`Web Locks` + `BroadcastChannel`) and
 * IndexedDB async cursor/state cache for the Web client (`WB-P7` / `2.1-W1-03`).
 *
 * Keeps browser persistence off the 5 MiB synchronous `localStorage` quota and
 * lets secondary tabs listen for Hub events broadcasted by the active Leader
 * tab instead of opening redundant WebSocket connections.
 */

const IDB_NAME = 'berry_client_v2'
const IDB_STORE = 'kv'
const CHANNEL_NAME = 'berry-client-tab-sync-v1'
const LOCK_NAME = 'berry-client-ws-leader-v1'

export interface TabSyncMessage {
    type: 'leader-elected' | 'hub-event' | 'session-invalidated'
    tabId: string
    payload?: unknown
}

function openIdb(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null)
    return new Promise((resolve) => {
        try {
            const req = indexedDB.open(IDB_NAME, 1)
            req.onupgradeneeded = () => {
                const db = req.result
                if (!db.objectStoreNames.contains(IDB_STORE)) {
                    db.createObjectStore(IDB_STORE)
                }
            }
            req.onsuccess = () => resolve(req.result)
            req.onerror = () => resolve(null)
        } catch {
            resolve(null)
        }
    })
}

export async function idbGet(key: string): Promise<string | null> {
    const db = await openIdb()
    if (!db) return null
    return new Promise((resolve) => {
        try {
            const tx = db.transaction(IDB_STORE, 'readonly')
            const req = tx.objectStore(IDB_STORE).get(key)
            req.onsuccess = () => resolve(typeof req.result === 'string' ? req.result : null)
            req.onerror = () => resolve(null)
        } catch {
            resolve(null)
        }
    })
}

export async function idbSet(key: string, value: string): Promise<boolean> {
    const db = await openIdb()
    if (!db) return false
    return new Promise((resolve) => {
        try {
            const tx = db.transaction(IDB_STORE, 'readwrite')
            tx.objectStore(IDB_STORE).put(value, key)
            tx.oncomplete = () => resolve(true)
            tx.onerror = () => resolve(false)
        } catch {
            resolve(false)
        }
    })
}

export async function idbDelete(key: string): Promise<boolean> {
    const db = await openIdb()
    if (!db) return false
    return new Promise((resolve) => {
        try {
            const tx = db.transaction(IDB_STORE, 'readwrite')
            tx.objectStore(IDB_STORE).delete(key)
            tx.oncomplete = () => resolve(true)
            tx.onerror = () => resolve(false)
        } catch {
            resolve(false)
        }
    })
}

/**
 * Coordinates Leader election across browser tabs using the Web Locks API
 * (when available) and relays lightweight sync messages over `BroadcastChannel`.
 */
export class MultiTabCoordinator {
    readonly tabId: string
    private leader = false
    private closed = false
    private channel: BroadcastChannel | null = null
    private releaseLock: (() => void) | null = null
    private readonly listeners = new Set<(msg: TabSyncMessage) => void>()

    constructor(tabId = `tab_${Math.random().toString(36).slice(2, 10)}`) {
        this.tabId = tabId
        if (typeof BroadcastChannel !== 'undefined') {
            try {
                this.channel = new BroadcastChannel(CHANNEL_NAME)
                this.channel.onmessage = (ev: MessageEvent<TabSyncMessage>) => {
                    const data = ev.data
                    if (!data || data.tabId === this.tabId) return
                    for (const fn of this.listeners) fn(data)
                }
            } catch {
                this.channel = null
            }
        }
    }

    isLeader(): boolean {
        return this.leader
    }

    subscribe(fn: (msg: TabSyncMessage) => void): () => void {
        this.listeners.add(fn)
        return () => {
            this.listeners.delete(fn)
        }
    }

    broadcast(type: TabSyncMessage['type'], payload?: unknown): void {
        if (this.closed || !this.channel) return
        try {
            this.channel.postMessage({ type, tabId: this.tabId, payload } satisfies TabSyncMessage)
        } catch {
            // Channel already closed or unavailable.
        }
    }

    /**
     * Acquire the exclusive tab-leader lock. Resolves once this tab becomes the
     * leader (immediately in non-browser / lockless environments).
     */
    acquireLeadership(): Promise<boolean> {
        if (this.closed) return Promise.resolve(false)
        const nav = typeof navigator !== 'undefined' ? navigator : undefined
        const locks = nav && 'locks' in nav ? (nav as Navigator & { locks?: LockManager }).locks : undefined
        if (!locks || typeof locks.request !== 'function') {
            this.leader = true
            this.broadcast('leader-elected')
            return Promise.resolve(true)
        }
        return new Promise((resolve) => {
            void locks.request(LOCK_NAME, () => {
                if (this.closed) {
                    resolve(false)
                    return Promise.resolve()
                }
                this.leader = true
                this.broadcast('leader-elected')
                resolve(true)
                return new Promise<void>((release) => {
                    this.releaseLock = release
                })
            })
        })
    }

    close(): void {
        this.closed = true
        this.leader = false
        this.releaseLock?.()
        this.releaseLock = null
        this.listeners.clear()
        try {
            this.channel?.close()
        } catch {
            // ignore
        }
        this.channel = null
    }
}
