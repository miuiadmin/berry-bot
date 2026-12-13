import { useSyncExternalStore } from 'react'

/**
 * Which of the page's event streams are open with the hub's handshake landed.
 *
 * A stream's events — the agent thinking or free, a message taken — are the hub's word as of now
 * only while a stream is up. While none is (a line that dropped, a page just opened on a slow one)
 * what the page holds of the session is its last word from before, or one read over REST a moment
 * ago, and the REST tail sync keeps bringing rows without the events that say what became of them:
 * the agent was shown answering a row that the page had just called "stopped, not sent".
 *
 * So what is decided on the agent's being free — whether a waiting row is parked
 * (lib/parked-messages) — is not decided then, and a stop that could not reach the hub waits for a
 * stream to be back before it is asked again (hooks/useStopSession).
 *
 * `useSSE` reports its streams here; nothing else writes to it. A page that has no stream of its
 * own — none was ever opened — has nothing to wait for, and is trusted as it always was.
 */
const live = new Set<object>()
let opened = 0
const listeners = new Set<() => void>()

function emit(): void {
    for (const listener of listeners) listener()
}

/** A stream of the page was opened. Whether the hub's handshake lands on it is what follows. */
export function noteStreamOpened(): void {
    opened += 1
    emit()
}

/** The hub's handshake landed on a stream: from here on its events are the hub's word as of now. */
export function noteStreamHandshake(source: object): void {
    if (live.has(source)) return
    live.add(source)
    emit()
}

/** A stream is gone, before or after its handshake: a closed socket, a subscription torn down. */
export function noteStreamEnded(source: object): void {
    if (!live.delete(source)) return
    emit()
}

/** Whether any of the page's streams is open with its handshake landed. */
export function streamsAreLive(): boolean {
    return live.size > 0
}

/**
 * Whether the agent's being free or busy can be judged by what the page holds of the session: a
 * stream is up, or the page has none to wait for.
 */
export function streamsTrusted(): boolean {
    return opened === 0 || live.size > 0
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
}

/** Rendered where no stream can exist: live and trusted, as a page without streams is. */
const asOnTheServer = () => true

/** React hook: whether any of the page's streams is live; re-renders as one lands or goes. */
export function useStreamsLive(): boolean {
    return useSyncExternalStore(subscribe, streamsAreLive, asOnTheServer)
}

/** React hook: `streamsTrusted`, re-rendered as it changes. */
export function useStreamsTrusted(): boolean {
    return useSyncExternalStore(subscribe, streamsTrusted, asOnTheServer)
}

/** Back to a page without streams: what a test starts from, between its cases. */
export function resetStreamLive(): void {
    live.clear()
    opened = 0
}
