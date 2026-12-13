/**
 * Minimal in-memory IndexedDB mock for Vitest/jsdom unit tests.
 * Supports object stores with keyPath, compound indexes, get/put/delete/getAll,
 * transactions, and structured-clone isolation.
 */

type KeyVal = string | number | Array<string | number>

function compareKeys(a: KeyVal, b: KeyVal): number {
    if (Array.isArray(a) && Array.isArray(b)) {
        const len = Math.min(a.length, b.length)
        for (let i = 0; i < len; i += 1) {
            const c = compareKeys(a[i]!, b[i]!)
            if (c !== 0) return c
        }
        return a.length - b.length
    }
    if (a < b) return -1
    if (a > b) return 1
    return 0
}

function extractKey(record: Record<string, unknown>, keyPath: string | string[]): KeyVal {
    if (Array.isArray(keyPath)) {
        return keyPath.map((k) => record[k] as string | number)
    }
    return record[keyPath] as string | number
}

function cloneValue<T>(value: T): T {
    if (typeof structuredClone === 'function') {
        return structuredClone(value)
    }
    return JSON.parse(JSON.stringify(value)) as T
}

class FakeIDBKeyRange {
    constructor(
        readonly lower: KeyVal | undefined,
        readonly upper: KeyVal | undefined,
        readonly lowerOpen = false,
        readonly upperOpen = false
    ) {}

    includes(key: KeyVal): boolean {
        if (this.lower !== undefined) {
            const cmp = compareKeys(key, this.lower)
            if (this.lowerOpen ? cmp <= 0 : cmp < 0) return false
        }
        if (this.upper !== undefined) {
            const cmp = compareKeys(key, this.upper)
            if (this.upperOpen ? cmp >= 0 : cmp > 0) return false
        }
        return true
    }

    static bound(lower: KeyVal, upper: KeyVal, lowerOpen = false, upperOpen = false): FakeIDBKeyRange {
        return new FakeIDBKeyRange(lower, upper, lowerOpen, upperOpen)
    }
}

class FakeIDBRequest<T = unknown> {
    result!: T
    error: DOMException | null = null
    onsuccess: ((ev: Event) => void) | null = null
    onerror: ((ev: Event) => void) | null = null
    onupgradeneeded: ((ev: Event) => void) | null = null
    onblocked: ((ev: Event) => void) | null = null
}

type StoreDef = {
    name: string
    keyPath: string
    data: Map<string, Record<string, unknown>>
    indexes: Map<string, { name: string; keyPath: string | string[] }>
}

class FakeIDBIndex {
    constructor(
        private readonly store: StoreDef,
        private readonly keyPath: string | string[],
        private readonly schedule: (fn: () => void) => void
    ) {}

    getAll(query?: FakeIDBKeyRange): FakeIDBRequest<unknown[]> {
        const req = new FakeIDBRequest<unknown[]>()
        this.schedule(() => {
            const rows: Array<{ key: KeyVal; value: Record<string, unknown> }> = []
            for (const rec of this.store.data.values()) {
                const k = extractKey(rec, this.keyPath)
                if (!query || query.includes(k)) {
                    rows.push({ key: k, value: cloneValue(rec) })
                }
            }
            rows.sort((a, b) => compareKeys(a.key, b.key))
            req.result = rows.map((r) => r.value)
            req.onsuccess?.({ target: req } as unknown as Event)
        })
        return req
    }
}

class FakeIDBObjectStore {
    constructor(
        private readonly def: StoreDef,
        private readonly schedule: (fn: () => void) => void
    ) {}

    createIndex(name: string, keyPath: string | string[]): FakeIDBIndex {
        this.def.indexes.set(name, { name, keyPath })
        return new FakeIDBIndex(this.def, keyPath, this.schedule)
    }

    index(name: string): FakeIDBIndex {
        const idx = this.def.indexes.get(name)
        if (!idx) throw new Error(`Index not found: ${name}`)
        return new FakeIDBIndex(this.def, idx.keyPath, this.schedule)
    }

    get(key: string): FakeIDBRequest<unknown> {
        const req = new FakeIDBRequest<unknown>()
        this.schedule(() => {
            const found = this.def.data.get(key)
            req.result = found ? cloneValue(found) : undefined
            req.onsuccess?.({ target: req } as unknown as Event)
        })
        return req
    }

    getAll(): FakeIDBRequest<unknown[]> {
        const req = new FakeIDBRequest<unknown[]>()
        this.schedule(() => {
            req.result = [...this.def.data.values()].map((v) => cloneValue(v))
            req.onsuccess?.({ target: req } as unknown as Event)
        })
        return req
    }

    put(value: Record<string, unknown>): FakeIDBRequest<string> {
        const req = new FakeIDBRequest<string>()
        const cloned = cloneValue(value)
        const key = String(extractKey(cloned, this.def.keyPath))
        this.def.data.set(key, cloned)
        this.schedule(() => {
            req.result = key
            req.onsuccess?.({ target: req } as unknown as Event)
        })
        return req
    }

    delete(key: string): FakeIDBRequest<undefined> {
        const req = new FakeIDBRequest<undefined>()
        this.def.data.delete(String(key))
        this.schedule(() => {
            req.result = undefined
            req.onsuccess?.({ target: req } as unknown as Event)
        })
        return req
    }
}

class FakeIDBTransaction {
    oncomplete: (() => void) | null = null
    onerror: (() => void) | null = null
    onabort: (() => void) | null = null
    error: DOMException | null = null
    private pending = 0
    private completeScheduled = false

    constructor(private readonly stores: Map<string, StoreDef>) {
        this.maybeComplete()
    }

    private schedule = (fn: () => void): void => {
        this.pending += 1
        queueMicrotask(() => {
            fn()
            this.pending -= 1
            this.maybeComplete()
        })
    }

    private maybeComplete(): void {
        if (this.pending > 0 || this.completeScheduled) return
        this.completeScheduled = true
        // Wait two microtask turns so awaited reqPromise() continuations can
        // enqueue follow-up requests on the same transaction before auto-commit.
        queueMicrotask(() => {
            if (this.pending > 0) {
                this.completeScheduled = false
                return
            }
            queueMicrotask(() => {
                if (this.pending > 0) {
                    this.completeScheduled = false
                    return
                }
                this.oncomplete?.()
            })
        })
    }

    objectStore(name: string): FakeIDBObjectStore {
        const def = this.stores.get(name)
        if (!def) throw new Error(`Object store not found: ${name}`)
        return new FakeIDBObjectStore(def, this.schedule)
    }
}

class FakeIDBDatabase {
    readonly objectStoreNames: { contains: (name: string) => boolean }
    onversionchange: (() => void) | null = null

    constructor(
        readonly name: string,
        readonly version: number,
        readonly stores: Map<string, StoreDef>
    ) {
        this.objectStoreNames = {
            contains: (storeName: string) => this.stores.has(storeName)
        }
    }

    createObjectStore(name: string, options: { keyPath: string }): FakeIDBObjectStore {
        const def: StoreDef = {
            name,
            keyPath: options.keyPath,
            data: new Map(),
            indexes: new Map()
        }
        this.stores.set(name, def)
        return new FakeIDBObjectStore(def, (fn) => queueMicrotask(fn))
    }

    transaction(_storeNames: string | string[], _mode?: IDBTransactionMode): FakeIDBTransaction {
        return new FakeIDBTransaction(this.stores)
    }

    close(): void {
        // noop
    }
}

export function installFakeIndexedDb(): {
    databases: Map<string, { version: number; stores: Map<string, StoreDef> }>
    restore: () => void
} {
    const prevIdb = globalThis.indexedDB
    const prevKeyRange = globalThis.IDBKeyRange
    const databases = new Map<string, { version: number; stores: Map<string, StoreDef> }>()

    const fakeIdb = {
        open(name: string, version = 1): FakeIDBRequest<FakeIDBDatabase> {
            const req = new FakeIDBRequest<FakeIDBDatabase>()
            queueMicrotask(() => {
                let existing = databases.get(name)
                const needsUpgrade = !existing || existing.version < version
                if (!existing) {
                    existing = { version, stores: new Map() }
                    databases.set(name, existing)
                } else if (existing.version < version) {
                    existing.version = version
                }
                const db = new FakeIDBDatabase(name, existing.version, existing.stores)
                req.result = db
                if (needsUpgrade) {
                    req.onupgradeneeded?.({ target: req } as unknown as Event)
                }
                req.onsuccess?.({ target: req } as unknown as Event)
            })
            return req
        }
    }

    Object.defineProperty(globalThis, 'indexedDB', {
        value: fakeIdb,
        configurable: true,
        writable: true
    })
    Object.defineProperty(globalThis, 'IDBKeyRange', {
        value: FakeIDBKeyRange,
        configurable: true,
        writable: true
    })

    return {
        databases,
        restore: () => {
            Object.defineProperty(globalThis, 'indexedDB', {
                value: prevIdb,
                configurable: true,
                writable: true
            })
            Object.defineProperty(globalThis, 'IDBKeyRange', {
                value: prevKeyRange,
                configurable: true,
                writable: true
            })
        }
    }
}
