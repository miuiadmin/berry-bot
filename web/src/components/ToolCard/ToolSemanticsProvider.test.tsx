import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import { expect, it } from 'vitest'
import { TOOL_SEMANTICS_V1 } from '@berry/protocol/toolSemantics'
import type { ApiClient } from '@/api/client'
import type { ToolCallBlock } from '@/chat/types'
import { I18nProvider } from '@/lib/i18n-context'
import { queryKeys } from '@/lib/query-keys'
import { ToolCard } from './ToolCard'
import { ToolSemanticsProvider } from './ToolSemanticsProvider'

it('reprojects cached cards on feature changes without rewriting call identity or trusting malformed rules', async () => {
    const api = {} as ApiClient
    const query = new QueryClient()
    const block: ToolCallBlock = {
        kind: 'tool-call', id: 'row', localId: null, createdAt: 1, children: [],
        tool: {
            id: 'call', name: 'functions.view_file', state: 'completed', input: {},
            createdAt: 1, startedAt: 1, completedAt: 2, execStartedAt: null, execCompletedAt: null, description: null
        }
    }
    query.setQueryData(queryKeys.features, {})
    render(<QueryClientProvider client={query}><I18nProvider>
        <ToolSemanticsProvider api={api}>
            <ToolCard api={api} sessionId="s" metadata={null} terminalToolDisplayMode="compact"
                disabled={false} onDone={() => {}} block={block} />
        </ToolSemanticsProvider>
    </I18nProvider></QueryClientProvider>)
    expect(screen.getByText('functions.view_file')).toBeTruthy()
    query.setQueryData(queryKeys.features, { toolSemantics: TOOL_SEMANTICS_V1 })
    await waitFor(() => expect(screen.getByText('Read file')).toBeTruthy())
    expect(block.tool).toMatchObject({ name: 'functions.view_file', id: 'call' })
    query.setQueryData(queryKeys.features, { toolSemantics: { version: 1, tools: [{ canonicalName: 'Bash', category: 'shell', aliases: ['view_file'] }] } })
    await waitFor(() => expect(screen.getByText('functions.view_file')).toBeTruthy())
})
