/**
 * What the hub's "abort" means for the session's model proxy.
 *
 * When a turn is cancelled, the agent is told to stop — and whatever the
 * session's proxy is still fetching from a gateway for that turn is stopped
 * too. That second part has to be said explicitly: the proxy runs on
 * `node:http`, which under Bun 1.3.14 on macOS — where berry-bot's
 * runners run — stops reporting a client that gave up once the request's body
 * has been read (measured 2026-12-05; other builds of Bun report it), so a cancel would
 * otherwise never reach the gateway and the whole answer be pulled for nobody.
 *
 * One wrapper process hosts one session, so one action is enough.
 */
let action: (() => void) | null = null

/** What to do the next time the hub asks for the turn to be aborted. */
export function onTurnAborted(next: (() => void) | null): void {
    action = next
}

/** The hub asked for the turn to be aborted. Never throws: the agent's own abort goes on whatever happens here. */
export function notifyTurnAborted(): void {
    try {
        action?.()
    } catch {
        // The proxy's failure must not keep the agent from being stopped.
    }
}
