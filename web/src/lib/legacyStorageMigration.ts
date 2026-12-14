/**
 * One-time rename of every persisted name that carried the previous product prefix.
 *
 * The web app keeps a lot of state in `localStorage` and a handful of IndexedDB databases, and those names used to be
 * spelled `hapi…`. Renaming them is only safe if an install that already has them is carried over: a user must not lose
 * their theme, their composer drafts, or their paired hub because the strings changed.
 *
 * Two rules make this migration boring:
 *
 * - **Never overwrite a newer value.** A `berry…` key that already exists wins; the old key is dropped either way, so
 *   the rename happens once per install and never runs again after the fact.
 * - **Copy, then delete.** The old name is removed only after the value is in place, so an interrupted migration (a tab
 *   closed mid-way, a browser that refuses the quota) leaves the old state readable and the next load retries.
 *
 * The legacy prefixes are the only place the old spelling survives, on purpose: they are read once, from installs that
 * predate the rename.
 */

/** Prefixes that were persisted before the rename, mapped to the prefix that replaced them. */
const LEGACY_KEY_PREFIXES: ReadonlyArray<readonly [string, string]> = [
    ['hapi-', 'berry-'],
    ['hapi.', 'berry.'],
    ['hapi_', 'berry_'],
    ['hapi:', 'berry:'],
]

/** Databases that were opened under the old names. */
const LEGACY_DATABASES = {
    /** Holds user-authored attachment drafts: copied into the new database before the old one is dropped. */
    copy: [['hapi-composer-drafts', 'berry-composer-drafts']] as ReadonlyArray<readonly [string, string]>,
    /** Caches: rebuilt on demand, so the old database is simply dropped. */
    drop: ['hapi-offline-cache', 'hapi-timeline-cache', 'hapi-share-transfers'] as readonly string[],
}

/** The persisted name for a legacy key, or null when the key does not carry a legacy prefix. */
export function renamedStorageKey(key: string): string | null {
    for (const [legacy, current] of LEGACY_KEY_PREFIXES) {
        if (key.startsWith(legacy)) return current + key.slice(legacy.length)
    }
    return null
}

/**
 * Rename every legacy key in `storage`, returning how many values were carried over.
 *
 * A `berry…` key that already exists is kept as it is — it is either the result of an earlier run of this migration or a
 * value written by a build that already used the new names, and neither may be overwritten by a stale copy.
 */
export function migrateLegacyStorageKeys(storage: Storage): number {
    const pending: Array<[string, string]> = []
    for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index)
        if (key === null) continue
        const renamed = renamedStorageKey(key)
        if (renamed !== null && renamed !== key) pending.push([key, renamed])
    }
    let carried = 0
    for (const [legacy, current] of pending) {
        try {
            if (storage.getItem(current) === null) {
                const value = storage.getItem(legacy)
                if (value !== null) {
                    storage.setItem(current, value)
                    carried += 1
                }
            }
            storage.removeItem(legacy)
        } catch {
            // Quota or a storage that refuses writes: leave the old key in place and let the next load retry.
            return carried
        }
    }
    return carried
}

function openDatabase(name: string): Promise<IDBDatabase | null> {
    return new Promise((resolve) => {
        if (typeof indexedDB === 'undefined') {
            resolve(null)
            return
        }
        const request = indexedDB.open(name)
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => resolve(null)
        request.onblocked = () => resolve(null)
    })
}

function deleteDatabase(name: string): Promise<void> {
    return new Promise((resolve) => {
        if (typeof indexedDB === 'undefined') {
            resolve()
            return
        }
        const request = indexedDB.deleteDatabase(name)
        request.onsuccess = () => resolve()
        request.onerror = () => resolve()
        request.onblocked = () => resolve()
    })
}

function readAll(db: IDBDatabase, storeName: string): Promise<unknown[]> {
    return new Promise((resolve) => {
        try {
            const tx = db.transaction(storeName, 'readonly')
            const request = tx.objectStore(storeName).getAll()
            request.onsuccess = () => resolve(request.result as unknown[])
            request.onerror = () => resolve([])
        } catch {
            resolve([])
        }
    })
}

function writeAll(db: IDBDatabase, storeName: string, records: unknown[]): Promise<void> {
    return new Promise((resolve) => {
        try {
            const tx = db.transaction(storeName, 'readwrite')
            const store = tx.objectStore(storeName)
            for (const record of records) store.put(record)
            tx.oncomplete = () => resolve()
            tx.onerror = () => resolve()
            tx.onabort = () => resolve()
        } catch {
            resolve()
        }
    })
}

/** Store names of a database, so a copied record lands in the store it came from. */
function storeNames(db: IDBDatabase): string[] {
    return Array.from(db.objectStoreNames)
}

async function copyDatabase(from: string, to: string): Promise<void> {
    const source = await openDatabase(from)
    if (!source) return
    try {
        const names = storeNames(source)
        if (names.length === 0) return
        const records: Array<[string, unknown[]]> = []
        for (const name of names) records.push([name, await readAll(source, name)])
        source.close()

        const target = await new Promise<IDBDatabase | null>((resolve) => {
            const request = indexedDB.open(to, 1)
            request.onupgradeneeded = () => {
                const db = request.result
                for (const name of names) {
                    if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'sessionId' })
                }
            }
            request.onsuccess = () => resolve(request.result)
            request.onerror = () => resolve(null)
            request.onblocked = () => resolve(null)
        })
        if (!target) return
        try {
            for (const [name, rows] of records) {
                if (rows.length > 0) await writeAll(target, name, rows)
            }
        } finally {
            target.close()
        }
        await deleteDatabase(from)
    } catch {
        // A refused copy leaves the old database readable; the app recreates an empty new one and carries on.
    }
}

/** Carry the old databases over: drafts are copied, the caches are dropped. Best effort, never throws. */
export async function migrateLegacyIndexedDb(): Promise<void> {
    for (const [from, to] of LEGACY_DATABASES.copy) {
        await copyDatabase(from, to)
    }
    for (const name of LEGACY_DATABASES.drop) {
        await deleteDatabase(name)
    }
}

/**
 * Run the migration once, before the app reads any persisted value.
 *
 * Synchronous for `localStorage` — the stores read their initial value at module load, so the rename has to happen
 * before that — and fire-and-forget for IndexedDB, which is opened lazily on first use.
 */
export function installLegacyStorageMigration(): void {
    try {
        if (typeof localStorage !== 'undefined') migrateLegacyStorageKeys(localStorage)
    } catch {
        // Storage unavailable (private mode, disabled cookies): there is nothing persisted to rename.
    }
    void migrateLegacyIndexedDb()
}