import catalog from './toolSemantics.v1.json'

export const TOOL_SEMANTICS_V1 = catalog

export type ToolSemantic = {
    callId: string
    rawName: string
    canonicalName: string
    category: string
}
export type ToolCatalog = ReadonlyMap<string, Pick<ToolSemantic, 'category' | 'canonicalName'>>

// Only negotiate rules this client understands. In particular, a hub cannot
// relabel a mutation as a read or turn a permission prompt into a shell card.
export function decodeToolCatalog(value: unknown): ToolCatalog | null {
    if (!value || typeof value !== 'object' || !('version' in value) || value.version !== 1
        || !('tools' in value) || !Array.isArray(value.tools) || value.tools.length > 128) return null
    const index = new Map<string, Pick<ToolSemantic, 'category' | 'canonicalName'>>()
    for (const item of value.tools) {
        if (!item || typeof item !== 'object' || Object.keys(item).length !== 3 || !Array.isArray(item.aliases)) continue
        const rule = catalog.tools.find(r => r.canonicalName === item.canonicalName)
        if (!rule || item.category !== rule.category || item.aliases.length !== rule.aliases.length
            || !rule.aliases.every((name, i) => name === item.aliases[i])) continue
        const { canonicalName, category } = rule
        for (const name of [canonicalName, ...rule.aliases]) index.set(name, { canonicalName, category })
    }
    return index.size ? index : null
}

// Resolve only after normalizing an agent's call, never on stored rows or
// request identities. Neither arguments nor results enter this projection.
export function projectToolCall(catalog: ToolCatalog | null, callId: string, rawName: string): ToolSemantic | null {
    const rule = catalog?.get(rawName.replace(/^functions\./, ''))
    return rule ? { callId, rawName, canonicalName: rule.canonicalName, category: rule.category } : null
}
