import { describe, expect, it } from 'vitest'
import {
    announceActivatedShell,
    decideClientAction,
    decideIdleShellReload,
    decideShellReaction,
    personIsComposing,
    runningShellEntry,
    shellEntryOf,
    SHELL_IDLE_RELOAD_COOLDOWN_MS,
    SHELL_IDLE_RELOAD_RETRY_MS,
    SHELL_IDLE_QUIET_MS,
    SHELL_ACTIVATED,
    type PageVisibility,
    type ShellClientLike,
} from './shellUpdate'

const OLD = '/assets/index-Dn4SESba.js'
const NEW = '/assets/index-R0j35Xnm.js'

function page(html: string): Document {
    const doc = document.implementation.createHTMLDocument('shell')
    doc.body.innerHTML = html
    return doc
}

describe('which shell a page runs', () => {
    it('is the module entry the page names', () => {
        const doc = page('<p>a page</p>')
        const entry = doc.createElement('script')
        entry.setAttribute('type', 'module')
        entry.setAttribute('src', NEW)
        doc.head.append(entry)
        expect(runningShellEntry(doc)).toBe(NEW)
        expect(runningShellEntry(page('<p>no script</p>'))).toBeNull()
    })

    it('is read from the module script of the document the worker precached, not a chunk it preloads', () => {
        const shell = '<!doctype html><html><head>'
            + '<link rel="modulepreload" crossorigin href="/assets/index-BQ7QctUZ.css">'
            + '<link rel="modulepreload" crossorigin href="/assets/index-DutT4REw.js">'
            + '<script type="module" crossorigin src="/assets/index-R0j35Xnm.js"></script></head></html>'
        expect(shellEntryOf(shell)).toBe(NEW)
        expect(shellEntryOf('<script defer src="/assets/other.js"></script>')).toBeNull()
    })
})

describe('a page told that another shell is now served', () => {
    const running = OLD

    it('stays when it already runs that shell, or the worker could not say which', () => {
        expect(decideShellReaction({ entry: NEW, running: NEW, visibility: 'visible', composing: false })).toBe('stay')
        expect(decideShellReaction({ entry: null, running, visibility: 'visible', composing: false })).toBe('stay')
    })

    it('reloads itself only when the person is not looking, and asks when the page is in view', () => {
        expect(decideShellReaction({ entry: NEW, running, visibility: 'hidden', composing: true })).toBe('reload')
        expect(decideShellReaction({ entry: NEW, running, visibility: 'visible', composing: false })).toBe('ask')
        expect(decideShellReaction({ entry: NEW, running, visibility: 'visible', composing: true })).toBe('ask')
    })

    it('sees writing as text in a field, or the focus standing in one', () => {
        expect(personIsComposing(page('<textarea></textarea><article>reading</article>'))).toBe(false)
        expect(personIsComposing(page('<textarea>half a sentence</textarea>'))).toBe(true)
        expect(personIsComposing(page('<div contenteditable="true">half a sentence</div>'))).toBe(true)
        // The focus stands in a field of the page the person is on.
        const field = document.createElement('textarea')
        document.body.append(field)
        try {
            field.focus()
            expect(personIsComposing(document)).toBe(true)
        } finally {
            field.remove()
        }
        expect(personIsComposing(document)).toBe(false)
    })
})

describe('idle auto reload of a page in view', () => {
    const now = 10_000_000
    const base = {
        visibility: 'visible' as DocumentVisibilityState,
        composing: false,
        idleForMs: null as number | null,
        lastAutoReloadAt: null as number | null,
        now,
    }

    it('reloads a visible, idle page that is not being written in', () => {
        expect(decideIdleShellReload(base)).toEqual({ action: 'reload' })
    })

    it('waits instead of giving up when the page is writing, hidden, or was just active', () => {
        expect(decideIdleShellReload({ ...base, composing: true }))
            .toEqual({ action: 'wait', delayMs: SHELL_IDLE_RELOAD_RETRY_MS })
        expect(decideIdleShellReload({ ...base, visibility: 'hidden' }))
            .toEqual({ action: 'wait', delayMs: SHELL_IDLE_RELOAD_RETRY_MS })
        expect(decideIdleShellReload({ ...base, idleForMs: SHELL_IDLE_QUIET_MS - 1_000 }))
            .toEqual({ action: 'wait', delayMs: 1_000 })
        expect(decideIdleShellReload({ ...base, idleForMs: SHELL_IDLE_QUIET_MS }))
            .toEqual({ action: 'reload' })
    })

    it('keeps the banner instead of reloading again within the cooldown', () => {
        expect(decideIdleShellReload({
            ...base,
            lastAutoReloadAt: now - SHELL_IDLE_RELOAD_COOLDOWN_MS + 1_000,
        })).toEqual({ action: 'cooldown' })
        expect(decideIdleShellReload({
            ...base,
            lastAutoReloadAt: now - SHELL_IDLE_RELOAD_COOLDOWN_MS - 1_000,
        })).toEqual({ action: 'reload' })
    })
})

describe('the activated worker and its pages', () => {
    it('leaves a page on its shell, reloads one nobody looks at, tells one in view', () => {
        expect(decideClientAction({ visibilityState: 'hidden', current: true, answered: true })).toBe('leave')
        expect(decideClientAction({ visibilityState: 'visible', current: true, answered: true })).toBe('leave')
        expect(decideClientAction({ visibilityState: 'hidden', current: false, answered: true })).toBe('reload')
        expect(decideClientAction({ visibilityState: 'visible', current: false, answered: true })).toBe('tell')
        // A page that does not answer the ping cannot be told anything. A hidden one is brought
        // over; a visible one is left alone — force-navigating it restarted the app under a busy
        // main thread (possibly already on the new shell).
        expect(decideClientAction({ visibilityState: 'visible', current: false, answered: false })).toBe('leave')
        expect(decideClientAction({ visibilityState: 'hidden', current: false, answered: false })).toBe('reload')
    })

    it('asks each page which shell it runs, and reads a page that never answers as an older one', async () => {
        const navigations: string[] = []
        const told: string[] = []
        const pings: string[] = []
        // `answer` is the shell the page reports, or null for a page of a generation without the listener.
        const made = (id: string, visibilityState: PageVisibility, answer: string | null): ShellClientLike => ({
            id,
            url: `https://berry.example/sessions/${id}`,
            visibilityState,
            postMessage(message, transfer) {
                const [port] = transfer as MessagePort[]
                if ((message as { type: string }).type === SHELL_ACTIVATED) {
                    told.push(id)
                    return
                }
                pings.push(id)
                if (answer === null) return
                queueMicrotask(() => {
                    port.postMessage({ type: 'berry:shell-pong', entry: answer })
                    port.close()
                })
            },
            navigate(url) {
                navigations.push(`${id} → ${url}`)
                return Promise.resolve({ id })
            },
        })
        const clients = [
            made('current', 'visible', NEW),
            made('old-hidden', 'hidden', null),
            made('old-visible', 'visible', OLD),
            made('legacy-visible', 'visible', null),
        ]
        const result = await announceActivatedShell({ clients: { matchAll: async () => clients }, entry: NEW, answerWaitMs: 50 })
        expect(result).toEqual({ reloaded: 1, told: 1 })
        expect(pings.sort()).toEqual(['current', 'legacy-visible', 'old-hidden', 'old-visible'])
        expect(navigations).toEqual([
            'old-hidden → https://berry.example/sessions/old-hidden',
        ])
        expect(told).toEqual(['old-visible'])
    })

    it('tells a hidden page instead of counting a navigation the browser refused (null or rejected)', async () => {
        const told: string[] = []
        const make = (id: string, outcome: 'null' | 'reject'): ShellClientLike => ({
            id,
            url: `https://berry.example/sessions/${id}`,
            visibilityState: 'hidden',
            postMessage(message) {
                if ((message as { type: string }).type === SHELL_ACTIVATED) told.push(id)
            },
            navigate() {
                return outcome === 'null'
                    ? Promise.resolve(null)
                    : Promise.reject(new Error('Failed to navigate'))
            },
        })
        const clients = [make('refused-null', 'null'), make('refused-reject', 'reject')]
        const result = await announceActivatedShell({
            clients: { matchAll: async () => clients },
            entry: NEW,
            answerWaitMs: 20,
        })
        // Both are pages of this protocol (they answer nothing without a port here, so they
        // read as unanswered hidden pages and are routed to reload). No navigation succeeded,
        // so both are told instead.
        expect(result).toEqual({ reloaded: 0, told: 2 })
        expect(told.sort()).toEqual(['refused-null', 'refused-reject'])
    })
})
