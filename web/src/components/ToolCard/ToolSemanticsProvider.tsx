import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { decodeToolCatalog, projectToolCall, type ToolCatalog } from '@berry/protocol/toolSemantics'
import type { ApiClient } from '@/api/client'
import type { ChatToolCall } from '@/chat/types'
import { useFeatures } from '@/hooks/queries/useFeatures'

const ToolCatalogContext = createContext<ToolCatalog | null>(null)

export function ToolSemanticsProvider({ api, children }: { api: ApiClient; children: ReactNode }) {
    const { features } = useFeatures(api)
    const catalog = useMemo(() => decodeToolCatalog(features?.toolSemantics), [features?.toolSemantics])
    return <ToolCatalogContext.Provider value={catalog}>{children}</ToolCatalogContext.Provider>
}

export function useToolSemantic(tool?: ChatToolCall) {
    const catalog = useContext(ToolCatalogContext)
    return tool ? projectToolCall(catalog, tool.id, tool.name) : null
}
