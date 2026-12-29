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

    it('schedules only for a visible page that is not being written in', () => {
        expect(decideIdleShellReload({ visibility: 'visible', composing: false, lastAutoReloadAt: null, now })).toBe('schedule')
        expect(decideIdleShellReload({ visibility: 'visible', composing: true, lastAutoReloadAt: null, now })).toBe('skip')
        expect(decideIdleShellReload({ visibility: 'hidden', composing: false, lastAutoReloadAt: null, now })).toBe('skip')
    })

    it('keeps the banner instead of reloading again within the cooldown', () => {
        expect(decideIdleShellReload({
            visibility: 'visible', composing: false,
            lastAutoReloadAt: now - SHELL_IDLE_RELOAD_COOLDOWN_MS + 1_000, now,
        })).toBe('skip')
        expect(decideIdleShellReload({
            visibility: 'visible', composing: false,
            lastAutoReloadAt: now - SHELL_IDLE_RELOAD_COOLDOWN_MS - 1_000, now,
        })).toBe('schedule')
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
                return Promise.resolve()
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
})
