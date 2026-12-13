/**
 * Socket events the hub handles at once, whether or not its database can be written.
 *
 * The write gate (store/writeGate.ts) keeps an event until the database is the hub's own again, so that nothing is
 * lost to a maintenance job's lock. For an event that only says what is so — a socket is gone, a handler is there,
 * the next piece of a stream, bytes for a terminal — being kept is a fault of its own. Through a long lock, a
 * terminal stood still, a stream typed nothing, a handler registered during the lock answered "not registered",
 * and a socket that had gone away was taken for one still there until the lock ended.
 *
 * These are handled at once. Should one of their handlers write after all and meet the lock, the gate keeps the
 * event to be done again, as it keeps any event: nothing is lost by it either.
 *
 * The heartbeats are not among them. `session-alive` and `machine-alive` write, and are kept as before; and
 * while they wait, nothing is declared gone for want of one (SyncEngine's inactivity tick).
 */
const HANDLED_AT_ONCE = new Set([
    'ping',
    'rpc-register',
    'rpc-unregister',
    'disconnect',
    'message-stream-delta',
    'message-stream-end',
])

/** The terminal namespace's events, and the CLI's end of a terminal. None of them writes. */
const HANDLED_AT_ONCE_PREFIXES = ['terminal:', 'agent-terminal:']

export function isHandledWhateverTheDatabase(event: string): boolean {
    return HANDLED_AT_ONCE.has(event) || HANDLED_AT_ONCE_PREFIXES.some((prefix) => event.startsWith(prefix))
}
