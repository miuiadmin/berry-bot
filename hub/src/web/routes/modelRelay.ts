import { Hono } from 'hono'
import { MODEL_SOURCE_ID_PATTERN } from '@berry/protocol/modelCatalog'
import type { ModelRelayService, RelayAgent } from '../../relay/modelRelay'

/**
 * Calls between runners: the entry a session's proxy calls — `/model-call/<agent>/<gateway>/<the
 * gateway's own path>`. The relay checks the session's token itself, wherever the caller's
 * protocol keeps its key; that is why this is mounted before the other `/cli` routes, which ask
 * for the hub's own token. It sits under `/cli` like they do, where answers are not compressed
 * and may stream.
 */
/** The address a call came from, as the hub's server sees it (behind a reverse proxy: the proxy's). */
export type ClientOf = (req: Request) => string | null

export function createModelCallRoutes(relay: ModelRelayService, clientOf: ClientOf = () => null): Hono {
    const app = new Hono()
    app.all('/model-call/:agent/:gatewayId/*', (c) => {
        const agent = c.req.param('agent')
        const gatewayId = c.req.param('gatewayId')
        if ((agent !== 'claude' && agent !== 'dsh') || !MODEL_SOURCE_ID_PATTERN.test(gatewayId)) {
            return c.json({ type: 'error', error: { type: 'invalid_request_error', message: 'no such gateway' } }, 404)
        }
        // The gateway's own path and query, exactly as the session sent them.
        const url = new URL(c.req.raw.url)
        const head = `/model-call/${agent}/${gatewayId}`
        const start = url.pathname.indexOf(head) + head.length
        return relay.call(c.req.raw, agent as RelayAgent, gatewayId, url.pathname.slice(start) + url.search, { address: clientOf(c.req.raw) })
    })
    return app
}
