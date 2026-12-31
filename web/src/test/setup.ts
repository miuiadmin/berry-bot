import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach, beforeEach } from 'vitest'
import { loadLocaleDictionary } from '@/lib/i18n-context'
import { loadRehypeKatex } from '@/lib/lazyKatex'
import { flushLazyComponentsForTests } from '@/lib/lazyWithRetry'
import { resetExpansionMemoryForTests } from '@/lib/expansionMemory'

// Locale dictionaries and KaTeX load lazily in the app (code splitting),
// but tests assert localized strings and rendered math synchronously. Warm
// them before the first test so `t()` and KaTeX resolve without awaits.
await Promise.all([
    loadLocaleDictionary('en'),
    loadLocaleDictionary('zh-CN'),
    loadLocaleDictionary('ru'),
    loadLocaleDictionary('ja'),
    loadRehypeKatex(),
])

beforeEach(async () => {
    await flushLazyComponentsForTests()
})

afterEach(() => {
    cleanup()
    resetExpansionMemoryForTests()
})

// Node 25+ exposes its own Web Storage globals, which shadow jsdom's. Tests spy on
// Storage.prototype and pass localStorage to StorageEvent, so both must be jsdom's.
const jsdomWindow = (globalThis as typeof globalThis & { jsdom: { window: Window } }).jsdom.window
for (const name of ['localStorage', 'sessionStorage'] as const) {
    const storage = jsdomWindow[name]
    Object.defineProperty(globalThis, name, { value: storage, configurable: true })
    Object.defineProperty(window, name, { value: storage, configurable: true })
}

if (!('IntersectionObserver' in globalThis)) {
    class MockIntersectionObserver implements IntersectionObserver {
        readonly root = null
        readonly rootMargin = ''
        readonly thresholds = []

        disconnect() {}
        observe() {}
        takeRecords(): IntersectionObserverEntry[] { return [] }
        unobserve() {}
    }

    Object.defineProperty(globalThis, 'IntersectionObserver', {
        value: MockIntersectionObserver,
        configurable: true
    })
    Object.defineProperty(window, 'IntersectionObserver', {
        value: MockIntersectionObserver,
        configurable: true
    })
}

if (typeof window.matchMedia !== 'function') {
    Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: (query: string) => ({
            matches: false,
            media: query,
            onchange: null,
            addListener() {},
            removeListener() {},
            addEventListener() {},
            removeEventListener() {},
            dispatchEvent() { return false },
        }),
    })
}
