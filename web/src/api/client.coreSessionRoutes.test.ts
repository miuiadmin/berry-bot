import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient, ApiError } from '@/api/client'
import { __resetDefaultCoreFacadeForTests, __setDefaultCoreFacadeForTests } from '@/core-bridge/facade'
import { nativeGetCommandReceipt } from './coreSessionOps'
import type { CoreNativeTransport } from './coreNative'
import { setDefaultLegacyTransport } from './clientTypes'

function respond(status: number, body: unknown, statusText = ''): Response {
    const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText,
        headers: new Headers({ 'content-type': 'application/json' }),
        type: 'basic',
        async text() { return text },
        async json() { return JSON.parse(text) }
    } as unknown as Response
}

interface Recorded {
    url: string
    path: string
    query: Record<string, string>
    method: string
    body: unknown
}

function stubFetch(handler: (req: Recorded) => Response) {
    const requests: Recorded[] = []
    const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input))
        const raw = typeof init?.body === 'string' ? init.body : null
        let body: unknown = null
        if (raw) {
            try { body = JSON.parse(raw) } catch { body = raw }
        }
        const req: Recorded = {
            url: String(input),
            path: url.pathname,
            query: Object.fromEntries(url.searchParams.entries()),
            method: (init?.method ?? 'GET').toUpperCase(),
            body
        }
        requests.push(req)
        return handler(req)
    })
    vi.stubGlobal('fetch', mock)
    return { requests, mock }
}

function dtoOf(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id,
        namespace: 'default',
        machineId: null,
        agent: 'claude',
        model: 'sonnet',
        cwd: '/work',
        status: 'active',
        title: `Session ${id}`,
        epoch: 7,
        lastSeq: 50,
        createdAt: 100,
        updatedAt: 200,
        lastEventAt: 200,
        metadata: {},
        ...overrides
    }
}

describe('ApiClient native /api/v1 session routes (W2-03/W3-02 strangler)', () => {
    beforeEach(() => {
        sessionStorage.clear()
        window.history.replaceState(null, '', '/?core=rust')
        setDefaultLegacyTransport(undefined)
        __resetDefaultCoreFacadeForTests()
    })

    afterEach(() => {
        __resetDefaultCoreFacadeForTests()
        window.history.replaceState(null, '', '/')
        sessionStorage.clear()
        setDefaultLegacyTransport(undefined)
        vi.unstubAllGlobals()
        vi.useRealTimers()
    })

    it('spawns via POST /api/v1/sessions, keeps receipts per client and turns hub refusals into error results', async () => {
        let failWith: { status: number; body: unknown } | null = null
        const { requests } = stubFetch((req) => {
            if (req.path === '/api/v1/sessions' && req.method === 'POST') {
                if (failWith) return respond(failWith.status, failWith.body)
                return respond(201, { session: dtoOf('req-1', { namespace: 'work', cwd: '/work/proj', agent: 'claude', model: 'sonnet' }) })
            }
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok:work')
        const created = await api.spawnSession('m1', '/work/proj', 'claude', 'sonnet', undefined, undefined, 'simple', undefined, 'high', 'acceptEdits', undefined, undefined, undefined, undefined, 'req-1')
        expect(created).toEqual({ type: 'success', sessionId: 'req-1' })
        const createReq = requests.find((r) => r.path === '/api/v1/sessions' && r.method === 'POST')!
        expect(createReq.body).toEqual({
            machineId: 'm1',
            cwd: '/work/proj',
            namespace: 'work',
            agent: 'claude',
            model: 'sonnet',
            sessionId: 'req-1',
            metadata: {
                flavor: 'claude',
                effort: 'high',
                permissionMode: 'acceptEdits',
                sessionType: 'simple'
            }
        })
        expect(await api.getSpawnReceipt('m1', 'req-1')).toEqual({ type: 'success', sessionId: 'req-1' })
        const missing = await api.getSpawnReceipt('m1', 'unknown')
        expect(missing.type).toBe('error')
        expect((missing as { code?: string }).code).toBe('spawn_receipt_unavailable')

        // auto model / invalid requestId are omitted
        await api.spawnSession('m1', '/work', 'codex', 'auto', undefined, undefined, 'simple', undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'bad id!')
        const sent = requests.at(-1)!.body as Record<string, unknown>
        expect(sent).toMatchObject({ machineId: 'm1', cwd: '/work', agent: 'codex', namespace: 'work' })
        expect('model' in sent).toBe(false)
        expect('sessionId' in sent).toBe(false)

        failWith = { status: 403, body: { error: { code: 'machine_namespace_mismatch', message: 'machine m1 belongs to another namespace' } } }
        expect(await api.spawnSession('m1', '/work')).toEqual({
            type: 'error',
            message: 'machine m1 belongs to another namespace',
            code: 'machine_namespace_mismatch'
        })
        failWith = { status: 401, body: { error: { code: 'invalid_credentials', message: 'bad token' } } }
        await expect(api.spawnSession('m1', '/work')).rejects.toThrow('Session expired')
        failWith = null
        await expect(api.spawnSession('m1', '   ')).rejects.toMatchObject({ status: 400, code: 'invalid_request' })
    })

    it('reads machine agent availability from capabilities.agents and falls back to creatable flavors', async () => {
        let capabilities: unknown = { agents: ['claude', 'codex'], streaming: true }
        stubFetch((req) => {
            if (req.path === '/api/v1/machines/m1') return respond(200, { machine: { id: 'm1', namespace: 'default', capabilities } })
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok')
        expect((await api.getMachineAgentAvailability('m1')).agents).toEqual([
            { agent: 'claude', available: true },
            { agent: 'codex', available: true }
        ])
        capabilities = null
        const agents = (await api.getMachineAgentAvailability('m1')).agents
        expect(agents.some((entry) => entry.agent === 'claude' && entry.available === true)).toBe(true)
        expect(agents.some((entry) => entry.agent === 'opencode')).toBe(true)
    })

    it('maps per-flavor model catalogs to the legacy picker shapes', async () => {
        const { requests } = stubFetch((req) => {
            if (req.path === '/api/v1/models') {
                if (req.query.agent === 'claude') {
                    return respond(200, {
                        models: [
                            { id: 'sonnet', name: 'Sonnet', reasoningEffortOptions: ['low', 'high'], defaultReasoningEffort: 'high' },
                            { id: 'old', name: 'Old', deprecated: true }
                        ],
                        updatedAt: 123
                    })
                }
                if (req.query.agent === 'codex') {
                    return respond(200, {
                        models: [
                            { id: 'gpt-5.5', name: 'GPT-5.5', reasoningEffortOptions: ['low', 'high'], defaultReasoningEffort: 'medium' },
                            { id: 'gpt-5.2', provider: 'openai' }
                        ]
                    })
                }
                return respond(200, { models: [] })
            }
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok')
        expect(await api.getMachineClaudeModels('m1')).toEqual({
            success: true,
            catalogRevision: 123,
            availableModels: [{ value: 'sonnet', displayName: 'Sonnet', available: true, effortLevels: ['low', 'high'] }]
        })
        expect(requests.find((r) => r.path === '/api/v1/models')!.query).toEqual({ agent: 'claude', machine: 'm1' })
        expect(await api.getSessionCodexModels('s1')).toEqual({
            success: true,
            models: [
                { id: 'gpt-5.5', displayName: 'GPT-5.5', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'high'] },
                { id: 'gpt-5.2', displayName: 'gpt-5.2', isDefault: false, defaultReasoningEffort: null }
            ]
        })
        expect(await api.getMachineGrokModelsForCwd('m1', '/work')).toEqual({ success: true, availableModels: [], currentModelId: null })
        expect(await api.getSessionOpencodeReasoningEffortOptions('s1')).toMatchObject({ success: true, options: [], currentValue: null })
        expect(await api.getMachineOpencodeModelVariants('m1')).toEqual({ success: true, variants: {} })
    })

    it('maps session model/permission/collaboration/plan setters without 501', async () => {
        const modelPosts: unknown[] = []
        const modePosts: unknown[] = []
        const planPosts: unknown[] = []
        stubFetch((req) => {
            if (req.path === '/api/v1/sessions/s1/model' && req.method === 'POST') {
                modelPosts.push(req.body)
                return respond(200, { ok: true, session: dtoOf('s1', { model: 'opus' }) })
            }
            if (req.path === '/api/v1/sessions/s1/mode' && req.method === 'POST') {
                modePosts.push(req.body)
                return respond(202, { commandId: 'c1', state: 'dispatched', error: null })
            }
            if (req.path === '/api/v1/sessions/s1/plan/approve' && req.method === 'POST') {
                planPosts.push(req.body)
                return respond(202, { commandId: 'c2', state: 'dispatched', error: null })
            }
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok')
        await api.setModel('s1', 'opus', { effort: 'high' })
        expect(modelPosts[0]).toEqual({ model: 'opus', effort: 'high' })
        await api.setModel('s1', null, { effort: null })
        expect(modelPosts[1]).toEqual({ model: null, effort: null })
        await api.setModelReasoningEffort('s1', 'high')
        expect(modelPosts[2]).toEqual({ effort: 'high' })
        await api.setEffort('s1', 'low')
        expect(modelPosts[3]).toEqual({ effort: 'low' })
        await api.setModel('s1', 'auto')
        expect(modelPosts).toHaveLength(4)
        await api.setServiceTier('s1', 'fast')
        await api.setCopilotAgentMode('s1', 'interactive')
        await api.setPermissionMode('s1', 'acceptEdits')
        await api.setCollaborationMode('s1', 'plan')
        expect(modePosts).toEqual([{ permissionMode: 'acceptEdits' }, { interactionMode: 'plan' }])
        await api.implementCodexPlan('s1', 'p1')
        expect(planPosts[0]).toEqual({ planId: 'p1', decision: 'approve' })
    })

    it('adapts global/session content search and message lookup', async () => {
        const { requests } = stubFetch((req) => {
            if (req.path === '/api/v1/search') {
                return respond(200, {
                    messages: [
                        { sessionId: 's1', messageId: 'm1', seq: 3, role: 'user', snippet: 'hello world', createdAt: 500 },
                        { sessionId: 's2', messageId: 'm2', seq: 1, role: 'assistant', snippet: 'say hello', createdAt: 400 }
                    ]
                })
            }
            if (req.path === '/api/v1/sessions') {
                return respond(200, { sessions: [dtoOf('s1', { updatedAt: 200 }), dtoOf('s2', { updatedAt: 300 })] })
            }
            if (req.path === '/api/v1/sessions/s1/messages/search') {
                return respond(200, { messages: [{ sessionId: 's1', messageId: 'm1', seq: 3, role: 'user', snippet: 'hello world', createdAt: 500 }] })
            }
            if (req.path === '/api/v1/sessions/s1/messages' && req.method === 'GET') {
                return respond(200, {
                    messages: [
                        { id: 'm1', seq: 1, role: 'user', content: { type: 'text', text: 'one' }, createdAt: 100, deliveryState: 'sent' },
                        { id: 'm2', seq: 2, role: 'assistant', content: { type: 'text', text: 'two' }, createdAt: 200, deliveryState: 'sent' },
                        { id: 'm3', seq: 3, role: 'user', content: { type: 'text', text: 'three' }, createdAt: 300, deliveryState: 'sent' }
                    ]
                })
            }
            if (req.path === '/api/v1/sessions/s1') return respond(200, { session: dtoOf('s1', { epoch: 7, lastSeq: 3, lastEventAt: 300 }) })
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok')
        const search = await api.searchSessionContent('hello', 20)
        expect(search.hasPotentiallyIncompleteResults).toBe(false)
        expect(search.results).toHaveLength(2)
        expect(search.results.find((row) => row.session.id === 's2')!.match).toEqual({
            messageId: 'm2', role: 'assistant', seq: 1, createdAt: 400, snippet: 'say hello', truncated: false
        })
        const scoped = await api.searchSessionContent('hello', 10, undefined, ['s1', 's2'])
        expect(scoped.results).toHaveLength(2)
        expect(scoped.hasPotentiallyIncompleteResults).toBe(true)
        const single = await api.searchSessionContent('hello', 10, undefined, ['s2'])
        expect(single.results).toHaveLength(1)
        expect(requests.filter((r) => r.path === '/api/v1/search').at(-1)!.query.sessionId).toBe('s2')
        const matches = await api.searchSessionContentMatches('s1', 'hello', 10)
        expect(matches).toMatchObject({
            total: 1,
            matches: [{ messageId: 'm1', role: 'user', seq: 3, createdAt: 500, snippet: 'hello world', truncated: false }]
        })
        const context = await api.getMessageContext('s1', 'm2')
        expect(context?.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3'])
        expect(context?.targetMessageId).toBe('m2')
        expect(context?.page).toEqual({
            epoch: 7,
            nextBeforeSeq: null,
            nextBeforeAt: null,
            snapshotHeadSeq: 3,
            snapshotHeadAt: 300,
            hasMore: false
        })
        expect(await api.getMessageContext('s1', 'missing')).toBeNull()
        const one = await api.getMessage('s1', 'm2')
        expect(one.message).toMatchObject({ id: 'm2', seq: 2 })
        const absent = await api.getMessage('s1', 'nope').then(() => null, (error: unknown) => error as ApiError)
        expect(absent).toBeInstanceOf(ApiError)
        expect(absent!.status).toBe(404)
        expect(absent!.code).toBe('message_not_found')
    })

    it('exports the full conversation and verifies/delivers/retries prompt rows', async () => {
        const retryReplies: Record<string, Record<string, unknown>> = {
            a: { status: 'retried', localId: 'a' },
            b: { status: 'queued', localId: 'b' },
            c: { status: 'not_now', localId: 'c' },
            d: { status: 'invoked', localId: 'd', invokedAt: 1234 }
        }
        stubFetch((req) => {
            if (req.path === '/api/v1/sessions/s1/messages' && req.method === 'GET') {
                return respond(200, {
                    messages: [
                        { id: 'm1', seq: 1, role: 'user', content: { type: 'text', text: 'hi' }, createdAt: 100, deliveryState: 'sent' }
                    ]
                })
            }
            if (req.path === '/api/v1/sessions/s1') return respond(200, { session: dtoOf('s1', { title: 'One' }) })
            if (req.path === '/api/v1/sessions/s1/drafts') {
                return respond(200, { drafts: [{ id: 'd1', text: 'note', createdAt: 10, updatedAt: 20, attachments: [] }] })
            }
            if (req.path === '/api/v1/sessions/s1/messages/states') {
                return respond(200, {
                    states: [
                        { localId: 'a', createdAt: 100, invokedAt: 1234, deliveryState: 'invoked' },
                        { localId: 'b', createdAt: 100, invokedAt: null, deliveryState: 'queued' },
                        { localId: 'c', createdAt: 100, invokedAt: null, deliveryState: 'cancelled' },
                        { localId: 'd', createdAt: 100, invokedAt: null, deliveryState: 'held' }
                    ]
                })
            }
            const retry = /^\/api\/v1\/sessions\/s1\/messages\/([^/]+)\/retry$/.exec(req.path)
            if (retry) return respond(200, retryReplies[retry[1]!] ?? { status: 'not_found' })
            if (req.path === '/api/v1/sessions/s1/title-suggestion') return respond(200, { title: 'Suggested' })
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok')
        expect(await api.verifyDelivery('s1', ['a', 'b', 'c', 'd', 'e'])).toEqual({
            verdicts: [
                { localId: 'a', state: 'invoked', invokedAt: 1234 },
                { localId: 'b', state: 'held' },
                { localId: 'c', state: 'absent' },
                { localId: 'd', state: 'unknown' },
                { localId: 'e', state: 'absent' }
            ],
            unsupported: false
        })
        expect(await api.retryIndeterminateMessage('s1', 'a')).toEqual({ status: 'retried', localId: 'a' })
        expect(await api.retryIndeterminateMessage('s1', 'b')).toEqual({ status: 'already-queued', localId: 'b' })
        expect(await api.retryIndeterminateMessage('s1', 'c')).toEqual({ status: 'retry-unavailable', localId: 'c' })
        expect(await api.retryIndeterminateMessage('s1', 'd')).toEqual({ status: 'invoked', message: { localId: 'd', invokedAt: 1234 } })
        expect(await api.retryIndeterminateMessage('s1', 'zz')).toEqual({ status: 'not-found' })
        expect(await api.deliverQueuedMessageNow('s1', 'a')).toEqual({ status: 'delivered', localId: 'a' })
        expect(await api.deliverQueuedMessageNow('s1', 'c')).toEqual({ status: 'busy', localId: 'c' })

        const exported = await api.getSessionExport('s1') as unknown as { schemaVersion: number; session: { id: string }; messages: unknown[]; scratchlist: unknown[] }
        expect(exported).toMatchObject({
            schemaVersion: 2,
            session: { id: 's1' },
            scratchlist: [{ entryId: 'd1', text: 'note' }]
        })
        expect(exported.messages).toHaveLength(1)
        expect(await api.suggestSessionTitle('s1')).toEqual({ title: 'One' })
    })

    it('maps fork/rewind/branch, restart/reopen/clear/switch and session settings', async () => {
        const posts: Array<{ path: string; method: string; body: unknown }> = []
        stubFetch((req) => {
            if (req.path === '/api/v1/sessions/s1/messages' && req.method === 'GET') {
                return respond(200, {
                    messages: [
                        { id: 'm1', seq: 1, role: 'user', content: { type: 'text', text: 'one' }, createdAt: 100, invokedAt: 100, deliveryState: 'invoked' },
                        { id: 'm2', seq: 2, role: 'assistant', content: { type: 'text', text: 'two' }, createdAt: 200, invokedAt: 200, deliveryState: 'invoked' },
                        { id: 'm3', seq: 3, role: 'user', content: { type: 'text', text: 'three' }, createdAt: 300, invokedAt: null, deliveryState: 'queued' }
                    ]
                })
            }
            if (req.path === '/api/v1/sessions/s1') {
                if (req.method === 'GET') return respond(200, { session: dtoOf('s1', { epoch: 7, lastSeq: 3, status: 'active' }) })
                posts.push({ path: req.path, method: req.method, body: req.body })
                return respond(200, { session: dtoOf('s1', { status: 'active' }) })
            }
            if (req.path === '/api/v1/sessions/s1/fork' || req.path === '/api/v1/sessions/s2/fork') {
                posts.push({ path: req.path, method: req.method, body: req.body })
                return respond(200, { session: dtoOf('s2', { title: 'Fork' }) })
            }
            if (req.path === '/api/v1/sessions/s2/prompt') {
                posts.push({ path: req.path, method: req.method, body: req.body })
                return respond(202, { commandId: 'c1', state: 'dispatched', error: null })
            }
            if (req.path === '/api/v1/sessions/s1/rewind' || req.path === '/api/v1/sessions/s1/clear' || req.path === '/api/v1/sessions/s1/restart') {
                posts.push({ path: req.path, method: req.method, body: req.body })
                return respond(200, { ok: true, session: dtoOf('s1') })
            }
            if (req.path === '/api/v1/machines/m1' && req.method === 'PATCH') {
                posts.push({ path: req.path, method: req.method, body: req.body })
                return respond(200, { ok: true })
            }
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok')
        const preview = await api.forkPreview('s1', 'message', 'm2')
        expect(preview.mode).toBe('message')
        expect(preview.counts).toEqual({ kept: 1, excluded: 2 })
        expect((await api.forkConversation('s1', 'm2')).sessionId).toBe('s2')
        expect(await api.rewindConversation('s1', 'm2')).toEqual({ success: true })
        expect((await api.branchConversation('s1', { requestId: 'r1', boundary: 'after', agent: 'claude', workspace: 'current', instruction: 'go', messageId: 'm2' })).sessionId).toBe('s2')
        expect(posts.find((r) => r.path === '/api/v1/sessions/s2/prompt')!.body).toEqual({ prompt: 'go' })
        expect(await api.restartSession('s1')).toMatchObject({ ok: true, outcome: 'restarted' })
        expect(await api.reopenSession('s1')).toMatchObject({ ok: true, sessionId: 's1', resumed: true })
        expect(await api.clearConversation('s1')).toEqual({ sessionId: 's1' })
        await api.switchSession('s1')
        await api.setSessionHistoryRetention('s1', '7d' as never)
        expect(posts.some((r) => r.method === 'PATCH' && r.body && (r.body as { metadataPatch?: unknown }).metadataPatch)).toBe(true)
        await api.setSessionExternalRefs('s1', [{ type: 'pr', id: '1', url: 'u', primary: true } as never])
        await api.upsertSessionExternalRef('s1', { type: 'pr', id: '2', url: 'u2' } as never)
        await api.removePrimarySessionExternalRef('s1')
        await api.acknowledgeModelError('s1', 'e1')
        await api.setModelErrorAutoBridge('s1', true)
        await api.deleteSessionJob('s1', 'job-1')
        await api.clearStaleSessionJob('s1', { key: 'job-1', runId: 'r1', startedAt: 1, heartbeatAt: 2 } as never)
        await api.renameMachine('m1', 'Box')
        expect(posts.find((r) => r.path === '/api/v1/machines/m1')!.body).toEqual({ name: 'Box' })
    })

    it('maps session task routes under the legacy task shape', async () => {
        const task = {
            id: 'task_1',
            sessionId: 's1',
            kind: 'repeat',
            state: 'active',
            items: ['loop'],
            intervalMs: 600_000,
            runCount: 12,
            nextRunAt: 1_700_000
        }
        const { requests } = stubFetch((req) => {
            if (req.method === 'GET' && req.path === '/api/v1/sessions/s1/tasks') {
                return respond(200, { tasks: [task, { ...task, id: 'oneshot', kind: 'repeat', maxRuns: 1, runCount: 0, pendingLocalId: null }] })
            }
            if (req.method === 'GET' && req.path === '/api/v1/sessions/s1/tasks/history') return respond(200, { runs: [{ id: 'r1', outcome: 'taken' }] })
            if (req.method === 'POST' && req.path === '/api/v1/sessions/s1/tasks') return respond(200, { task: { ...task, id: 'task_2', runCount: 0 } })
            if (req.method === 'PATCH' && req.path === '/api/v1/sessions/s1/tasks/task_1') return respond(200, { task: { ...task, state: 'paused', nextRunAt: null } })
            if (req.method === 'DELETE' && req.path === '/api/v1/sessions/s1/tasks/task_1') return respond(200, { ok: true, prompt: 'cancelled' })
            if (req.method === 'POST' && req.path === '/api/v1/sessions/s1/tasks/task_1/run') {
                return respond(409, { error: { code: 'prompt_pending', message: "the task's last prompt has not settled yet" } })
            }
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok')
        expect(await api.listSessionTasks('s1')).toEqual({
            tasks: [{ ...task, items: [{ text: 'loop' }], totalRuns: null }]
        })
        expect(await api.listSessionTaskRuns('s1', 20)).toEqual({ runs: [{ id: 'r1', outcome: 'taken' }] })
        expect(requests.find((r) => r.path === '/api/v1/sessions/s1/tasks/history')!.query).toEqual({ limit: '20' })
        expect((await api.createSessionTask('s1', { text: 'loop', intervalMs: 600_000, maxRuns: 3 } as never)).task).toMatchObject({ id: 'task_2' })
        expect(requests.find((r) => r.method === 'POST' && r.path === '/api/v1/sessions/s1/tasks')!.body)
            .toEqual({ text: 'loop', intervalMs: 600_000, maxRuns: 3 })
        await api.createSessionTask('s1', { kind: 'queue', items: [{ text: 'a' }, { text: 'b' }], intervalMs: 600_000 } as never)
        expect(requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/sessions/s1/tasks')[1]!.body)
            .toEqual({ kind: 'queue', items: ['a', 'b'], intervalMs: 600_000 })
        expect((await api.updateSessionTask('s1', 'task_1', { paused: true } as never)).task).toMatchObject({ state: 'paused' })
        expect(await api.deleteSessionTask('s1', 'task_1')).toEqual({ ok: true, prompt: 'cancelled' })
        const run = await api.runSessionTask('s1', 'task_1').then(() => null, (error: unknown) => error as ApiError)
        expect(run).toBeInstanceOf(ApiError)
        expect(run!.status).toBe(409)
        expect(run!.code).toBe('prompt_pending')
    })

    it('maps command receipts from the hub command record', async () => {
        stubFetch((req) => {
            if (req.path === '/api/v1/commands/c1') {
                return respond(200, { command: { state: 'applied', kind: 'prompt' } })
            }
            if (req.path === '/api/v1/commands/c2') {
                return respond(200, { command: { state: 'rejected', kind: 'cancel', error: { status: 409, code: 'conflict', message: 'no' } } })
            }
            if (req.path === '/api/v1/commands/c3') return respond(404, { error: { code: 'not_found', message: 'no' } })
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const transport = {
            owner: {},
            request: async (method: string, path: string) => {
                const res = await fetch(`https://hub.test${path}`, { method })
                const json = await res.json() as { command?: unknown }
                if (!res.ok) throw new ApiError(`HTTP ${res.status}`, res.status, 'not_found')
                return json
            },
            raw: async () => { throw new Error('unused') },
            token: () => 'tok',
            now: () => 1,
            namespace: () => 'default'
        } as CoreNativeTransport
        expect(await nativeGetCommandReceipt(transport, 's1', 'c1', 'send')).toMatchObject({ state: 'completed', kind: 'send', result: { ok: true } })
        expect(await nativeGetCommandReceipt(transport, 's1', 'c2', 'send')).toMatchObject({ state: 'failed', kind: 'cancel', status: 409 })
        expect(await nativeGetCommandReceipt(transport, 's1', 'c3', 'send')).toMatchObject({ state: 'unknown', kind: 'send' })
        __setDefaultCoreFacadeForTests(null)
    })
})
