import { CATALOG_DSH_ROUTE_PATTERN, parseClaudeCatalogValue, parseDshModelValue, sourceIdOfCatalogRoute } from '@berry/protocol/modelCatalog'

/**
 * A session's stored model value that names a model of the hub's catalog.
 *
 * The catalog's models reach a session through the launch plan the hub sends
 * when the runner starts it: a gateway's address, a way to its key. Started
 * from a terminal (`berry-bot resume`), a session gets no plan, and the stored
 * value would go to this machine's own agent as it is written — which does
 * not know it. So such a session is said what it is on before it is started.
 */
export type CatalogModelValue = {
    agent: 'claude' | 'dsh'
    /** The gateway of the catalog the model is on. */
    sourceId: string
    model: string
    /** The value as the hub records it for the session. */
    stored: string
}

/**
 * Whether a session's stored model value names a model of the catalog: for
 * Claude Code the gateway's id before a colon; for dsh the pair whose route
 * is one of the catalog's (a route that is this machine's own is not).
 * `null` for anything else: this machine's own model, or nothing to resume on.
 */
export function catalogModelValue(flavor: string, model: string | null | undefined): CatalogModelValue | null {
    if (typeof model !== 'string' || model.length === 0) return null
    if (flavor === 'claude') {
        const parsed = parseClaudeCatalogValue(model)
        return parsed ? { agent: 'claude', sourceId: parsed.sourceId, model: parsed.model, stored: model } : null
    }
    if (flavor === 'dsh') {
        const parsed = parseDshModelValue(model)
        if (!parsed || !CATALOG_DSH_ROUTE_PATTERN.test(parsed.route)) return null
        const sourceId = sourceIdOfCatalogRoute(parsed.route)
        return sourceId ? { agent: 'dsh', sourceId, model: parsed.modelId, stored: model } : null
    }
    return null
}
