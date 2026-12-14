import { getAgyModelLabel, getClaudeModelLabel, parseClaudeCatalogValue, parseDshModelValue } from '@berry/protocol'

type SessionModelSource = {
    model?: string | null
}

export type SessionModelLabel = {
    key: 'session.item.model'
    value: string
}

/**
 * The model a stored session value names, without what only says where it
 * runs: dsh stores its model as its own (route, model) pair, and a Claude
 * session sits on a catalog value (`src_…:model`) until its process claims it.
 */
export function sessionModelName(model: string): string {
    return parseDshModelValue(model)?.modelId ?? parseClaudeCatalogValue(model)?.model ?? model
}

function getModelLabel(model: string): string {
    const name = sessionModelName(model)
    return getAgyModelLabel(name) ?? getClaudeModelLabel(name) ?? name
}

export function getSessionModelLabel(session: SessionModelSource): SessionModelLabel | null {
    const explicitModel = typeof session.model === 'string' ? session.model.trim() : ''
    if (explicitModel) {
        return {
            key: 'session.item.model',
            value: getModelLabel(explicitModel)
        }
    }

    return null
}
