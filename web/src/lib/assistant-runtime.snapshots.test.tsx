import { StrictMode, useSyncExternalStore } from 'react'
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { Session } from '@/types/api'
import { useHappyRuntime } from './assistant-runtime'
import type { VisibleChatBlock } from '@/chat/toolGroups'

describe('assistant-ui composer snapshots', () => {
    it('carries transcript echo eligibility from user blocks into message metadata', () => {
        const session = { id: 'echo-test', active: true, thinking: false } as Session
        const { result } = renderHook(() => useHappyRuntime({
            session,
            blocks: [
                { kind: 'user-text', id: 'echo', localId: null, createdAt: 1, invokedAt: 1, text: 'Echo', meta: { isTranscriptEcho: true } },
                { kind: 'user-text', id: 'terminal', localId: null, createdAt: 2, invokedAt: 2, text: 'Terminal prompt' },
            ],
            messagesVersion: 0, historyVersion: 0, isSending: false, isRunning: false,
            onSendMessage: vi.fn(), onAbort: vi.fn(async () => {}),
        }))
        const messages = result.current.thread.getState().messages
        expect(messages[0]?.metadata.custom).toMatchObject({ sourceMessageId: 'echo', isTranscriptEcho: true })
        expect(messages[1]?.metadata.custom).toMatchObject({ sourceMessageId: 'terminal', isTranscriptEcho: false })
    })
    it('keeps a trailing assistant cli-output from swallowing the reasoning before it', () => {
        const session = { id: 'cli-trailing', active: true, thinking: false } as Session
        const blocks = [
            { kind: 'agent-reasoning', id: 'r1', localId: null, createdAt: 1, invokedAt: 1, text: 'hidden thinking' },
            { kind: 'cli-output', id: 'cli1', localId: null, createdAt: 2, invokedAt: 2, text: '$ ls', source: 'assistant' },
        ] as unknown as VisibleChatBlock[]
        const { result } = renderHook(() => useHappyRuntime({
            session,
            blocks,
            messagesVersion: 0, historyVersion: 0, isSending: false, isRunning: false,
            onSendMessage: vi.fn(), onAbort: vi.fn(async () => {}),
        }))
        const messages = result.current.thread.getState().messages
        expect(messages).toHaveLength(2)
        expect(messages[0]?.content.some((part) => part.type === 'reasoning' && part.text === 'hidden thinking')).toBe(true)
        expect(messages[0]?.metadata.custom?.kind).not.toBe('cli-output')
        expect(messages[1]?.metadata.custom?.kind).toBe('cli-output')
    })

    it('keeps the reasoning card when a standalone cli-output follows, and renders CodexReasoning as reasoning', () => {
        const session = { id: 'shape-test', active: true, thinking: false } as Session
        const tool = (id: string, name: string, title: string, result: unknown) => ({
            kind: 'tool-call' as const,
            id,
            localId: null,
            createdAt: 3,
            invokedAt: 3,
            tool: {
                id,
                name,
                state: 'completed' as const,
                input: { title },
                result,
                createdAt: 3,
                startedAt: 3,
                completedAt: 4,
                execStartedAt: null,
                execCompletedAt: null,
                description: null,
            },
            children: [],
        })
        const blocks = [
            { kind: 'agent-reasoning', id: 'r1', localId: null, createdAt: 1, invokedAt: 1, text: 'main thought' },
            { kind: 'cli-output', id: 'cli1', localId: null, createdAt: 2, invokedAt: 2, text: '$ ls', source: 'assistant' },
            tool('codex-r', 'CodexReasoning', 'Inspecting', { text: 'why the code does this' }),
            { kind: 'agent-text', id: 'a1', localId: null, createdAt: 5, invokedAt: 5, text: 'final answer' },
        ] as unknown as VisibleChatBlock[]
        const { result } = renderHook(() => useHappyRuntime({
            session,
            blocks,
            messagesVersion: 0, historyVersion: 0, isSending: false, isRunning: false,
            onSendMessage: vi.fn(), onAbort: vi.fn(async () => {}),
        }))
        const messages = result.current.thread.getState().messages
        // The reasoning before the cli-output stays on its own message instead of
        // being hidden when the joined card's metadata.custom.kind becomes cli-output.
        expect(messages[0]?.content.some((part) => part.type === 'reasoning')).toBe(true)
        const cliMessage = messages.find((message) => message.metadata.custom?.kind === 'cli-output')
        expect(cliMessage).toBeTruthy()
        // CodexReasoning is a reasoning fold part, not a standalone tool row.
        const codexMessage = messages.find((message) => message.content.some(
            (part) => part.type === 'reasoning' && part.text.includes('Inspecting') && part.text.includes('why the code does this')
        ))
        expect(codexMessage?.content.some((part) => part.type === 'tool-call')).not.toBe(true)
        expect(messages.at(-1)?.content.some((part) => part.type === 'text' && part.text.includes('final answer'))).toBe(true)
    })

    it('keeps snapshots stable and updates running state without a composer edit', async () => {
        const onSendMessage = vi.fn()
        const onAbort = vi.fn(async () => {})
        const session = { id: 'snapshot-test', active: true, thinking: false } as Session
        const { result, rerender } = renderHook(({ isRunning }) => {
            const runtime = useHappyRuntime({
                session,
                blocks: [],
                messagesVersion: 0,
                historyVersion: 0,
                isSending: false,
                isRunning,
                onSendMessage,
                onAbort,
            })
            const composer = runtime.thread.composer
            const snapshot = useSyncExternalStore(composer.subscribe, composer.getState)
            return { composer, snapshot }
        }, { initialProps: { isRunning: false }, wrapper: StrictMode })

        expect(result.current.snapshot.canCancel).toBe(false)
        expect(result.current.composer.getState()).toBe(result.current.snapshot)

        // Dictation and draft restoration both write through setText.
        act(() => result.current.composer.setText('dictated words'))
        expect(result.current.snapshot.text).toBe('dictated words')
        expect(result.current.composer.getState()).toBe(result.current.snapshot)

        rerender({ isRunning: true })
        expect(result.current.snapshot.canCancel).toBe(true)
        expect(result.current.snapshot.text).toBe('dictated words')
        rerender({ isRunning: false })
        expect(result.current.snapshot.canCancel).toBe(false)

        await act(async () => result.current.composer.send())
        expect(onSendMessage).toHaveBeenCalledExactlyOnceWith('dictated words', undefined, null, 'default')
        expect(result.current.snapshot.text).toBe('')
        expect(result.current.composer.getState()).toBe(result.current.snapshot)
    })
})
