/**
 * How a new shell reaches the pages that are already open.
 *
 * The worker of a new generation activates as soon as its precache is complete
 * (`sw.ts`), and from then on a navigation follows the server, so a refresh
 * always loads the newest shell. A page that is already open keeps running the
 * code it loaded; this module is the one exchange between the activated worker
 * and its pages that brings them over:
 *
 *   worker → page   `berry:shell-ping` (on a port) — which shell do you run?
 *   page → worker   `berry:shell-pong` { entry } — the path of its entry script
 *   worker → page   `berry:shell-activated` { entry } — you run another one
 *
 * A page of a generation older than this one has no listener and never answers,
 * which the worker reads as "not current". The decisions are kept apart from
 * the worker and the page so that each side stays a thin caller.
 */

export const SHELL_PING = 'berry:shell-ping'
export const SHELL_PONG = 'berry:shell-pong'
export const SHELL_ACTIVATED = 'berry:shell-activated'

export type ShellMessage =
    | { type: typeof SHELL_PING }
    | { type: typeof SHELL_PONG; entry: string | null }
    | { type: typeof SHELL_ACTIVATED; entry: string | null }

/** The entry script of the shell a document runs: `assets/index-<hash>.js`, the one the page's module tag names. */
export function runningShellEntry(doc: Document = document): string | null {
    const script = doc.querySelector('script[type="module"][src*="/assets/index-"]')
    if (!script) return null
    return pathnameOf(script.getAttribute('src') ?? '', doc.baseURI)
}

/** The entry script a shell document names: the module script it loads itself (not a chunk it preloads). */
export function shellEntryOf(shellDocument: string): string | null {
    const tag = /<script(?=[^>]*\btype="module")(?=[^>]*\bsrc="([^"]*\/assets\/index-[A-Za-z0-9_-]+\.js)")[^>]*>/.exec(shellDocument)
    return tag ? pathnameOf(tag[1]!, 'https://shell.invalid/') : null
}

/** The path of a script reference, whatever it was written against (a document with no address of its own included). */
function pathnameOf(reference: string, base: string): string | null {
    for (const against of [base, 'https://shell.invalid/']) {
        try {
            return new URL(reference, against).pathname
        } catch {
            // The base was no address; the next one is.
        }
    }
    return null
}

/**
 * True while a person is writing in the page: a text field that holds text,
 * or the focus standing in one. A reload is fine any other time — drafts and
 * turns live on the hub — but not in the middle of a sentence.
 */
export function personIsComposing(doc: Document = document): boolean {
    for (const field of doc.querySelectorAll('textarea, [contenteditable="true"]')) {
        const text = field instanceof HTMLTextAreaElement ? field.value : (field.textContent ?? '')
        if (text.trim().length > 0 || field === doc.activeElement) return true
    }
    return false
}

export type ShellReaction = 'stay' | 'reload' | 'ask'

/** What an open page does on `berry:shell-activated`: nothing when it already runs that shell; it reloads
 *  itself when the person is not looking, and asks when the page is in view. A visible page may be in the
 *  middle of reading, opening a session or waiting on a turn — an automatic reload there reads as the app
 *  refreshing under the reader, and on mobile a deploy landing mid-use used to repeat that reload. */
export function decideShellReaction(context: {
    entry: string | null
    running: string | null
    visibility: DocumentVisibilityState
    composing: boolean
}): ShellReaction {
    if (context.entry === null) return 'stay'
    if (context.entry === context.running) return 'stay'
    if (context.visibility === 'hidden') return 'reload'
    return 'ask'
}

export type ClientAction = 'leave' | 'reload' | 'tell'
/** After a shell offer, wait this long before the first idle reload attempt. */
export const SHELL_IDLE_RELOAD_DELAY_MS = 20_000
/** At most one automatic shell reload in this window per tab; later deploys
 *  while the tab stays open keep offering the banner instead of reloading
 *  again and again. */
export const SHELL_IDLE_RELOAD_COOLDOWN_MS = 10 * 60_000
/** A page that is writing or hidden when the attempt fires is retried after
 *  this long instead of giving up the reload for good. */
export const SHELL_IDLE_RELOAD_RETRY_MS = 5_000
/** Wait for this much quiet (no touch, key, scroll) before reloading a visible page. */
export const SHELL_IDLE_QUIET_MS = 8_000

export type IdleShellReloadDecision =
    | { action: 'reload' }
    | { action: 'wait'; delayMs: number }
    | { action: 'cooldown' }

/**
 * Whether an idle reload attempt should reload the page now, wait and try
 * again, or stop because this tab already auto-reloaded inside the cooldown.
 *
 * Only the cooldown is a final "no". Being hidden or writing in a field used
 * to skip the reload forever (the attempt returned without rescheduling), so a
 * phone with its composer focused stayed on an old shell after every deploy;
 * those states now wait for the next attempt. Recent activity is a wait for
 * the rest of the quiet window.
 */
export function decideIdleShellReload(context: {
    visibility: DocumentVisibilityState
    composing: boolean
    /** Milliseconds since the last touch/key/scroll, or null when there was none yet. */
    idleForMs: number | null
    lastAutoReloadAt: number | null
    now: number
}): IdleShellReloadDecision {
    if (context.visibility !== 'visible') return { action: 'wait', delayMs: SHELL_IDLE_RELOAD_RETRY_MS }
    if (context.composing) return { action: 'wait', delayMs: SHELL_IDLE_RELOAD_RETRY_MS }
    if (context.idleForMs !== null && context.idleForMs < SHELL_IDLE_QUIET_MS) {
        return { action: 'wait', delayMs: SHELL_IDLE_QUIET_MS - context.idleForMs }
    }
    if (context.lastAutoReloadAt !== null
        && context.now - context.lastAutoReloadAt < SHELL_IDLE_RELOAD_COOLDOWN_MS) {
        return { action: 'cooldown' }
    }
    return { action: 'reload' }
}
/** Whether a page is in view (`DocumentVisibilityState` under either lib, the page's and the worker's). */
export type PageVisibility = 'hidden' | 'visible'

/** What the activated worker does with one open page: nothing to one that already runs its shell; a page
 *  nobody is looking at is brought over by the worker itself; a page in view is told, and decides for itself.
 *  A page that did not answer the ping (`answered: false`) is one from before this protocol OR a page whose
 *  main thread was busy past the answer wait: a hidden one is brought over by the worker itself; a visible one
 *  is left alone (never force-navigated). An unanswered visible page may already be running the new shell —
 *  navigating it then restarted the app under the person — and one from an older generation gets the new
 *  shell on its next navigation. */
export function decideClientAction(client: { visibilityState: PageVisibility; current: boolean; answered?: boolean }): ClientAction {
    if (client.current) return 'leave'
    if (client.answered === false) {
        return client.visibilityState === 'hidden' ? 'reload' : 'leave'
    }
    return client.visibilityState === 'hidden' ? 'reload' : 'tell'
}

export interface ShellClientLike {
    id: string
    url: string
    visibilityState: PageVisibility
    postMessage(message: unknown, transfer: Transferable[]): void
    navigate(url: string): Promise<unknown>
}

/** How long the worker waits for a page's answer before reading it as "not current". */
export const SHELL_ANSWER_WAIT_MS = 1500

/**
 * The activated worker's round with its pages: asks each which shell it runs,
 * then acts on each as `decideClientAction` says. Called after `clients.claim()`,
 * so every page of this origin is among the clients.
 */
export async function announceActivatedShell(options: {
    clients: { matchAll(options: { type: 'window'; includeUncontrolled: false }): Promise<readonly ShellClientLike[]> }
    entry: string | null
    answerWaitMs?: number
}): Promise<{ reloaded: number; told: number }> {
    const answerWaitMs = options.answerWaitMs ?? SHELL_ANSWER_WAIT_MS
    const clients = await options.clients.matchAll({ type: 'window', includeUncontrolled: false })
    const answers = new Map<ShellClientLike, Promise<string | null>>()
    for (const client of clients) {
        answers.set(client, new Promise((resolve) => {
            const channel = new MessageChannel()
            const settle = (entry: string | null) => {
                channel.port1.close()
                resolve(entry)
            }
            const timer = setTimeout(() => settle(null), answerWaitMs)
            channel.port1.onmessage = (event) => {
                clearTimeout(timer)
                const entry = (event.data as { entry?: unknown } | null)?.entry
                settle(typeof entry === 'string' ? entry : null)
            }
            try {
                client.postMessage({ type: SHELL_PING } satisfies ShellMessage, [channel.port2])
            } catch {
                clearTimeout(timer)
                settle(null)
            }
        }))
    }
    let reloaded = 0
    let told = 0
    for (const client of clients) {
        const running = await answers.get(client)!
        const action = decideClientAction({
            visibilityState: client.visibilityState,
            current: options.entry !== null && running === options.entry,
            // A page of a generation older than this protocol has no ping listener: its answer is an empty promise,
            // never a string. Telling it is a message it will not read.
            answered: typeof running === 'string',
        })
        if (action === 'reload') {
            const navigated = await navigateClient(client)
            if (navigated) {
                reloaded++
            } else {
                // `navigate()` rejects or resolves null when the browser refuses to
                // navigate the page (a hidden tab on some Android Chrome builds did
                // this silently after a deploy). Tell the page instead so it can
                // bring itself over — a hidden page reloads on hearing this.
                postActivated(client, options.entry)
                told++
            }
        } else if (action === 'tell') {
            postActivated(client, options.entry)
            told++
        }
    }
    return { reloaded, told }
}

/** Whether the browser carried out the navigation (`navigate()` resolves to the window client, or null when it did not). */
async function navigateClient(client: ShellClientLike): Promise<boolean> {
    try {
        const result = await client.navigate(client.url)
        return result !== null && result !== undefined
    } catch {
        return false
    }
}

function postActivated(client: ShellClientLike, entry: string | null): void {
    try {
        client.postMessage({ type: SHELL_ACTIVATED, entry } satisfies ShellMessage, [])
    } catch {
        // The page is gone; nothing to tell.
    }
}
