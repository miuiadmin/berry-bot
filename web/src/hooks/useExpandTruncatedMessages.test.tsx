import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import { reduceChatBlocks } from '@/chat/reducer'
import type { ToolCallBlock } from '@/chat/types'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'

const { loadFullMessageMock, mockAuiParts, mockChatContext } = vi.hoisted(() => ({
    loadFullMessageMock: vi.fn(),
    mockAuiParts: {
        current: [] as Array<{
            type: string
            status: { type: string }
            truncatedMessageIds?: string[]
        }>,
    },
    mockChatContext: {
        current: {
            api: {} as ApiClient,
            sessionId: 'sess-trunc',
            onNestedScrollFollowChange: vi.fn(),
        },
    },
}))

vi.mock('@/lib/windowStoreBridge', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/windowStoreBridge')>()
    return {
        ...actual,
        loadFullMessage: (...args: unknown[]) => loadFullMessageMock(...args),
    }
})

vi.mock('@assistant-ui/react', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@assistant-ui/react')>()
    return {
        ...actual,
        useAuiState: (selector: (state: { message: { parts: typeof mockAuiParts.current } }) => unknown) =>
            selector({ message: { parts: mockAuiParts.current } }),
    }
})

vi.mock('@/components/AssistantChat/context', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/components/AssistantChat/context')>()
    return {
        ...actual,
        useOptionalHappyChatContext: () => mockChatContext.current,
    }
})

import { ToolCard } from '@/components/ToolCard/ToolCard'
import { ReasoningGroup } from '@/components/assistant-ui/reasoning'

describe('R3-12 truncatedContent on-demand full expansion', () => {
    beforeEach(() => {
        loadFullMessageMock.mockReset()
        mockAuiParts.current = []
    })

    afterEach(() => {
        cleanup()
    })

    it('propagates truncatedContent message ids through normalize + reduce onto ToolCallBlock and AgentReasoningBlock', () => {
        const messages: DecryptedMessage[] = [
            {
                id: 'msg-reason-1',
                seq: 1,
                localId: null,
                createdAt: 1_000,
                content: {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'assistant',
                            message: {
                                content: [{ type: 'thinking', thinking: 'truncated thought preview...' }],
                            },
                        },
                    },
                },
                truncatedContent: { originalBytes: 42_000, fields: ['thinking'] },
            },
            {
                id: 'msg-tool-use-1',
                seq: 2,
                localId: null,
                createdAt: 1_100,
                content: {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'assistant',
                            message: {
                                content: [{ type: 'tool_use', id: 'call-1', name: 'Bash', input: { command: 'cat big.log' } }],
                            },
                        },
                    },
                },
            },
            {
                id: 'msg-tool-res-1',
                seq: 3,
                localId: null,
                createdAt: 1_200,
                content: {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'user',
                            message: {
                                content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'preview output...' }],
                            },
                        },
                    },
                },
                truncatedContent: { originalBytes: 120_000, fields: ['tool.output'] },
            },
        ]

        const normalized = messages
            .map(normalizeDecryptedMessage)
            .filter((item): item is NonNullable<typeof item> => item !== null)
        const reduced = reduceChatBlocks(normalized, null)

        const reasoningBlock = reduced.blocks.find((b) => b.kind === 'agent-reasoning')
        expect(reasoningBlock?.kind === 'agent-reasoning' ? reasoningBlock.truncatedMessageIds : undefined)
            .toEqual(['msg-reason-1'])

        const toolBlock = reduced.blocks.find((b) => b.kind === 'tool-call')
        expect(toolBlock?.kind === 'tool-call' ? toolBlock.truncatedMessageIds : undefined)
            .toEqual(['msg-tool-res-1'])
    })

    it('loads full message on ToolCard expand while keeping preview visible with loading indicator', async () => {
        let resolveLoad!: (value: DecryptedMessage | null) => void
        loadFullMessageMock.mockImplementation(() => new Promise<DecryptedMessage | null>((resolve) => {
            resolveLoad = resolve
        }))

        const fakeApi = {} as ApiClient
        const block: ToolCallBlock = {
            kind: 'tool-call',
            id: 'call-1',
            truncatedMessageIds: ['msg-tool-res-1'],
            localId: null,
            createdAt: 1_000,
            tool: {
                id: 'call-1',
                name: 'Bash',
                state: 'completed',
                input: { command: 'echo hello' },
                result: 'preview output snippet',
                createdAt: 1_000,
                startedAt: 1_000,
                completedAt: 1_200,
                execStartedAt: null,
                execCompletedAt: null,
                description: 'Run command',
            },
            children: [],
        }

        render(
            <I18nProvider>
                <ToolCard
                    api={fakeApi}
                    sessionId="sess-trunc"
                    metadata={null}
                    terminalToolDisplayMode="compact"
                    disabled={false}
                    onDone={() => {}}
                    block={block}
                />
            </I18nProvider>
        )

        expect(loadFullMessageMock).not.toHaveBeenCalled()

        // Expand the ToolCard detail dialog
        fireEvent.click(screen.getByRole('button'))

        await waitFor(() => {
            expect(loadFullMessageMock).toHaveBeenCalledWith(fakeApi, 'sess-trunc', 'msg-tool-res-1')
        })
        // Loading indicator is shown without blocking existing preview
        expect(document.querySelector('[data-berry-loading-full-content="true"]')).toBeTruthy()
        expect(screen.getAllByText(/preview output snippet/).length).toBeGreaterThan(0)

        resolveLoad(null)
        await waitFor(() => {
            expect(document.querySelector('[data-berry-loading-full-content="true"]')).toBeNull()
        })
    })

    it('loads full message on ReasoningGroup expand while keeping preview visible with loading indicator', async () => {
        let resolveLoad!: (value: DecryptedMessage | null) => void
        loadFullMessageMock.mockImplementation(() => new Promise<DecryptedMessage | null>((resolve) => {
            resolveLoad = resolve
        }))

        mockAuiParts.current = [
            {
                type: 'reasoning',
                status: { type: 'complete' },
                truncatedMessageIds: ['msg-reason-1'],
            },
        ]

        render(
            <ReasoningGroup>
                <div data-testid="reasoning-preview">Preview thinking text</div>
            </ReasoningGroup>
        )

        expect(loadFullMessageMock).not.toHaveBeenCalled()

        fireEvent.click(screen.getByRole('button', { name: /Reasoning/i }))

        await waitFor(() => {
            expect(loadFullMessageMock).toHaveBeenCalledWith(
                mockChatContext.current.api,
                'sess-trunc',
                'msg-reason-1',
            )
        })
        expect(document.querySelector('[data-berry-loading-full-content="true"]')).toBeTruthy()
        expect(screen.getByTestId('reasoning-preview')).toHaveTextContent('Preview thinking text')

        resolveLoad(null)
        await waitFor(() => {
            expect(document.querySelector('[data-berry-loading-full-content="true"]')).toBeNull()
        })
    })
})
