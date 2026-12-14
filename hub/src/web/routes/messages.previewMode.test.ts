import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import type { MessagesResponse } from '@berry/protocol/apiTypes'
import { Store } from '../../store'
import { RpcRegistry } from '../../socket/rpcRegistry'
import { SSEManager } from '../../sse/sseManager'
import { VisibilityTracker } from '../../visibility/visibilityTracker'
import { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import {
    createMessagesRoutes,
    PREVIEW_THINKING_MAX_CHARS,
    PREVIEW_TOOL_HEAD_CHARS,
    PREVIEW_TOOL_TAIL_CHARS,
    PREVIEW_TRUNCATION_MARKER,
    projectPreviewMessageContent
} from './messages'

function buildApp(engine: SyncEngine, namespace = 'ns-1'): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', namespace)
        c.set('userId', 1)
        await next()
    })
    app.route('/api', createMessagesRoutes(() => engine))
    return app
}

function createEngineWithSession(namespace = 'ns-1') {
    const store = new Store(':memory:')
    const sseManager = new SSEManager(0, new VisibilityTracker())
    const engine = new SyncEngine(store, {} as never, new RpcRegistry(), sseManager)
    engine.stop()
    const session = engine.getOrCreateSession(
        `preview-${namespace}`,
        { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
        { requests: {}, completedRequests: {} },
        namespace
    )
    return { store, engine, sessionId: session.id }
}

describe('projectPreviewMessageContent (R3-12)', () => {
    it('truncates oversized Claude tool_result, tool_use input, and thinking while preserving visible assistant text', () => {
        const bigOutput = `HEAD_${'A'.repeat(2_000)}MIDDLE${'B'.repeat(1_000)}_TAIL`
        const bigInput = `INPUT_${'X'.repeat(3_000)}_END`
        const bigThinking = `THINK_${'T'.repeat(800)}_END`
        const bigSignature = 'S'.repeat(256)
        const bigVisibleText = `VISIBLE_${'V'.repeat(5_000)}_KEEP`

        const assistantRecord = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [
                            { type: 'thinking', thinking: bigThinking, signature: bigSignature },
                            { type: 'tool_use', id: 'tu-1', name: 'Write', input: { file_path: 'a.ts', content: bigInput } },
                            { type: 'text', text: bigVisibleText }
                        ]
                    }
                }
            }
        }

        const projected = projectPreviewMessageContent(assistantRecord)
        expect(projected.truncatedContent).toBeDefined()
        expect(projected.truncatedContent!.originalBytes).toBe(Buffer.byteLength(JSON.stringify(assistantRecord), 'utf8'))
        expect(projected.truncatedContent!.fields).toEqual(expect.arrayContaining(['thinking', 'thinking.signature', 'tool_use.input']))

        const blocks = ((projected.content as { content: { data: { message: { content: Array<Record<string, unknown>> } } } }).content.data.message.content)
        // Thinking truncated > 512 chars and signature stripped
        expect((blocks[0]!.thinking as string).startsWith(bigThinking.slice(0, PREVIEW_THINKING_MAX_CHARS))).toBe(true)
        expect(blocks[0]!.signature).toBeUndefined()
        // Tool input field truncated to head 1536 + marker + tail 512
        const truncatedInput = (blocks[1]!.input as { content: string }).content
        expect(truncatedInput).toBe(`${bigInput.slice(0, PREVIEW_TOOL_HEAD_CHARS)}${PREVIEW_TRUNCATION_MARKER}${bigInput.slice(-PREVIEW_TOOL_TAIL_CHARS)}`)
        // Visible assistant text NEVER truncated
        expect(blocks[2]!.text).toBe(bigVisibleText)
        // Pure function: original input untouched
        expect(assistantRecord.content.data.message.content[0]!.signature).toBe(bigSignature)
        expect((assistantRecord.content.data.message.content[1]!.input as { content: string }).content).toBe(bigInput)

        // Claude tool_result carrier (data.type === 'user')
        const toolResultRecord = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'user',
                    message: {
                        content: [
                            { type: 'tool_result', tool_use_id: 'tu-1', content: bigOutput },
                            { type: 'text', text: bigVisibleText }
                        ]
                    }
                }
            }
        }
        const projectedResult = projectPreviewMessageContent(toolResultRecord)
        expect(projectedResult.truncatedContent?.fields).toEqual(['tool_result'])
        const resultBlocks = ((projectedResult.content as { content: { data: { message: { content: Array<Record<string, unknown>> } } } }).content.data.message.content)
        expect(resultBlocks[0]!.content).toBe(`${bigOutput.slice(0, PREVIEW_TOOL_HEAD_CHARS)}${PREVIEW_TRUNCATION_MARKER}${bigOutput.slice(-PREVIEW_TOOL_TAIL_CHARS)}`)
        expect(resultBlocks[1]!.text).toBe(bigVisibleText)
    })

    it('truncates Codex/ACP tool-call, tool-call-result, and reasoning without truncating user or assistant prose', () => {
        const longProse = 'P'.repeat(4_000)
        const userRecord = { role: 'user', content: { type: 'text', text: longProse } }
        expect(projectPreviewMessageContent(userRecord)).toEqual({ content: userRecord })

        const assistantCodexRecord = {
            role: 'agent',
            content: { type: 'codex', data: { type: 'message', message: longProse } }
        }
        expect(projectPreviewMessageContent(assistantCodexRecord)).toEqual({ content: assistantCodexRecord })

        const longToolResult = `OUT_${'Z'.repeat(3_000)}_END`
        const codexToolResult = {
            role: 'agent',
            content: { type: 'codex', data: { type: 'tool-call-result', callId: 'c1', output: longToolResult } }
        }
        const projToolResult = projectPreviewMessageContent(codexToolResult)
        expect(projToolResult.truncatedContent?.fields).toEqual(['tool_result'])
        const out = (projToolResult.content as { content: { data: { output: string } } }).content.data.output
        expect(out).toBe(`${longToolResult.slice(0, PREVIEW_TOOL_HEAD_CHARS)}${PREVIEW_TRUNCATION_MARKER}${longToolResult.slice(-PREVIEW_TOOL_TAIL_CHARS)}`)

        const longReasoning = 'R'.repeat(1_200)
        const codexReasoning = {
            role: 'agent',
            content: { type: 'codex', data: { type: 'reasoning', message: longReasoning } }
        }
        const projReasoning = projectPreviewMessageContent(codexReasoning)
        expect(projReasoning.truncatedContent?.fields).toEqual(['thinking'])
        expect(((projReasoning.content as { content: { data: { message: string } } }).content.data.message).length).toBeLessThan(600)
    })
})

describe('GET /api/sessions/:id/messages?previewMode=1 and GET /api/sessions/:id/messages/:messageId (R3-12)', () => {
    it('keeps default messages response untruncated, truncates collapsible fields when previewMode=1, and serves full message with immutable cache + ETag', async () => {
        const { store, engine, sessionId } = createEngineWithSession('ns-1')
        const otherSession = engine.getOrCreateSession('other-sess', { path: '/tmp/other', host: 'localhost', flavor: 'claude' }, null, 'ns-1')
        const foreignSession = engine.getOrCreateSession('foreign-sess', { path: '/tmp/foreign', host: 'localhost', flavor: 'claude' }, null, 'ns-2')

        const bigOutput = `START_${'O'.repeat(3_500)}_FINISH`
        const longProse = `PROSE_${'M'.repeat(4_000)}_END`

        const mTool = store.messages.addMessage(sessionId, {
            role: 'agent',
            content: {
                type: 'codex',
                data: { type: 'tool-call-result', callId: 'call-1', output: bigOutput }
            }
        })
        const mText = store.messages.addMessage(sessionId, {
            role: 'agent',
            content: {
                type: 'codex',
                data: { type: 'message', message: longProse }
            }
        })
        const mOther = store.messages.addMessage(otherSession.id, {
            role: 'agent',
            content: { type: 'codex', data: { type: 'message', message: 'secret in other session' } }
        })

        const app = buildApp(engine, 'ns-1')

        // Default (no previewMode): 100% backward compatible, full content, no truncatedContent
        const defaultRes = await app.request(`/api/sessions/${sessionId}/messages`)
        expect(defaultRes.status).toBe(200)
        const defaultBody = await defaultRes.json() as MessagesResponse
        const defaultTool = defaultBody.messages.find((m) => m.id === mTool.id)!
        expect((defaultTool.content as { content: { data: { output: string } } }).content.data.output).toBe(bigOutput)
        expect(defaultTool.truncatedContent).toBeUndefined()

        // previewMode=1: truncates tool output and attaches truncatedContent; visible prose stays intact
        const previewRes = await app.request(`/api/sessions/${sessionId}/messages?previewMode=1`)
        expect(previewRes.status).toBe(200)
        const previewBody = await previewRes.json() as MessagesResponse
        const previewTool = previewBody.messages.find((m) => m.id === mTool.id)!
        expect((previewTool.content as { content: { data: { output: string } } }).content.data.output).toContain(PREVIEW_TRUNCATION_MARKER)
        expect(previewTool.truncatedContent).toEqual({
            originalBytes: expect.any(Number),
            fields: ['tool_result']
        })
        const previewText = previewBody.messages.find((m) => m.id === mText.id)!
        expect((previewText.content as { content: { data: { message: string } } }).content.data.message).toBe(longProse)
        expect(previewText.truncatedContent).toBeUndefined()

        // Lazy full-message endpoint returns full untruncated content with immutable cache & ETag
        const fullRes = await app.request(`/api/sessions/${sessionId}/messages/${mTool.id}`)
        expect(fullRes.status).toBe(200)
        expect(fullRes.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
        const etag = fullRes.headers.get('etag')
        expect(etag).toBeTruthy()
        const fullBody = await fullRes.json() as { message: { id: string; content: { content: { data: { output: string } } } } }
        expect(fullBody.message.id).toBe(mTool.id)
        expect(fullBody.message.content.content.data.output).toBe(bigOutput)

        // Conditional If-None-Match returns 304 Not Modified
        const notModifiedRes = await app.request(`/api/sessions/${sessionId}/messages/${mTool.id}`, {
            headers: { 'If-None-Match': etag! }
        })
        expect(notModifiedRes.status).toBe(304)
        expect(notModifiedRes.headers.get('etag')).toBe(etag)

        // Cross-session message id rejected with 404
        const crossSessionRes = await app.request(`/api/sessions/${sessionId}/messages/${mOther.id}`)
        expect(crossSessionRes.status).toBe(404)

        // Cross-namespace session rejected with 403
        const crossNsRes = await app.request(`/api/sessions/${foreignSession.id}/messages/${mTool.id}`)
        expect(crossNsRes.status).toBe(403)
    })
})
