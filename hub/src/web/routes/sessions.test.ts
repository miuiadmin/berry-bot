import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import type { Session, SyncEngine } from '../../sync/syncEngine'
import { RpcTargetMissingError, RpcTimeoutError } from '../../sync/rpcGateway'
import { OPENCODE_REWIND_PENDING_MESSAGE } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createSessionsRoutes } from './sessions'
import { ArchiveCleanupError } from '../../sync/archiveCleanupError'
import { SessionDeleteConflict, SESSION_DELETE_CONFLICT_MESSAGES } from '../../sync/sessionDeleteConflict'

function createSession(overrides?: Partial<Session>): Session {
    const baseMetadata = {
        path: '/tmp/project',
        host: 'localhost',
        flavor: 'codex' as const
    }
    const base: Session = {
        id: 'session-1',
        namespace: 'default',
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: true,
        activeAt: 1,
        metadata: baseMetadata,
        metadataVersion: 1,
        agentState: {
            controlledByUser: false,
            requests: {},
            completedRequests: {}
        },
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 1,
        model: 'gpt-5.4',
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        permissionMode: 'default',
        collaborationMode: 'default'
    }

    return {
        ...base,
        ...overrides,
        metadata: overrides?.metadata === undefined
            ? base.metadata
            : overrides.metadata === null
                ? null
                : {
                    ...baseMetadata,
                    ...overrides.metadata
                },
        agentState: overrides?.agentState === undefined ? base.agentState : overrides.agentState
    }
}

type ReopenResultMock =
    | { type: 'success'; sessionId: string; resumed: boolean; cursorSessionProtocol?: 'acp' | 'stream-json' }
    | { type: 'error'; message: string; code: string }
    | { type: 'incomplete'; message: string; missing: [string, ...string[]] }

function createApp(session: Session, opts?: {
    resumeSession?: (sessionId: string, namespace: string, resumeOpts?: { permissionMode?: string }) => Promise<{ type: string; sessionId?: string; message?: string; code?: string }>
    reopenSession?: (sessionId: string, namespace: string) => Promise<ReopenResultMock>
    abortSession?: SyncEngine['abortSession']
    forceStopSession?: SyncEngine['forceStopSession']
    switchSession?: SyncEngine['switchSession']
    uploadFile?: SyncEngine['uploadFile']
    deleteUploadFile?: SyncEngine['deleteUploadFile']
    listSlashCommands?: SyncEngine['listSlashCommands']
    getSessionExport?: (sessionId: string, session: Session, options?: { force?: boolean }) => unknown
    sessionExists?: boolean
    archiveSession?: (sessionId: string) => Promise<void>
    acknowledgeModelError?: (sessionId: string, eventId: string) => Promise<void>
    getCursorChatStoreStatus?: SyncEngine['getCursorChatStoreStatus']
    setSessionExternalRefs?: SyncEngine['setSessionExternalRefs']
    mutateSessionExternalRefs?: SyncEngine['mutateSessionExternalRefs']
    githubPrAwarenessEnabled?: boolean
    listCodexModelsForSession?: SyncEngine['listCodexModelsForSession']
    branchConversation?: SyncEngine['branchConversation']
    listDshModelsForSession?: SyncEngine['listDshModelsForSession']
    listHermesModelsForSession?: SyncEngine['listHermesModelsForSession']
    listZcodeModelsForSession?: SyncEngine['listZcodeModelsForSession']
    listPiModelsForSession?: SyncEngine['listPiModelsForSession']
    forkConversation?: SyncEngine['forkConversation']
    forkPreview?: SyncEngine['forkPreview']
    clearConversation?: SyncEngine['clearConversation']
    implementCodexPlan?: SyncEngine['implementCodexPlan']
    rewindConversation?: SyncEngine['rewindConversation']
    suggestSessionTitle?: SyncEngine['suggestSessionTitle']
    renameSession?: SyncEngine['renameSession']
    updateSessionSummary?: SyncEngine['updateSessionSummary']
    getPrimaryAttachedJobsBySessionIds?: SyncEngine['getPrimaryAttachedJobsBySessionIds']
    allocateAttachedJobVersion?: SyncEngine['allocateAttachedJobVersion']
    setSessionPinned?: (sessionId: string, pinned: boolean) => void
    setSessionPinMode?: (sessionId: string, mode: 'none' | 'project' | 'global') => void
    callPiRpc?: SyncEngine['callPiRpc']
    namespace?: string
}) {
    const applySessionConfigCalls: Array<[string, Record<string, unknown>]> = []
    const applySessionConfig = async (sessionId: string, config: Record<string, unknown>) => {
        applySessionConfigCalls.push([sessionId, config])
    }
    const listOpencodeModelsForSession = async () => ({
        success: true,
        availableModels: [
            { modelId: 'ollama/exaone:4.5-33b-q8', name: 'Ollama (SER8)/EXAONE 4.5 33B Q8' },
            { modelId: 'mlx/qwen3:0.6b', name: 'MLX/Qwen3 0.6B' }
        ],
        currentModelId: 'ollama/exaone:4.5-33b-q8'
    })
    const listOpencodeReasoningEffortOptionsForSession = async () => ({
        success: true,
        options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' }
        ],
        currentValue: 'low'
    })
    const listCursorModelsForSession = async () => ({
        success: true,
        availableModels: [
            { modelId: 'composer-2.5', name: 'Composer 2.5' },
            { modelId: 'gpt-5.5-high-fast', name: 'GPT-5.5 High Fast' }
        ],
        currentModelId: 'composer-2.5'
    })
    const listGrokModelsForSession = async () => ({
        success: true,
        availableModels: [
            {
                modelId: 'grok-4.5',
                name: 'Grok 4.5',
                reasoningEfforts: [{ value: 'low', name: 'Low' }]
            }
        ],
        currentModelId: 'grok-4.5'
    })
    const listGrokReasoningEffortOptionsForSession = async () => ({
        success: true,
        options: [{ value: 'low', name: 'Low' }],
        currentValue: 'low'
    })
    const listKimiModelsForSession = async () => ({
        success: true,
        availableModels: [
            {
                modelId: 'GLM-5.3-flash',
                name: 'thehive / GLM-5.3-flash',
                provider: 'thehive'
            }
        ],
        currentModelId: 'GLM-5.3-flash'
    })
    const resumeSession = opts?.resumeSession ?? (async (sessionId: string) => ({ type: 'success', sessionId }))
    const reopenSession = opts?.reopenSession ?? (async (sessionId: string) => ({
        type: 'success' as const,
        sessionId,
        resumed: true
    }))
    const sessionExists = opts?.sessionExists !== false
    const archiveSessionMock = opts?.archiveSession ?? (async () => {})
    const acknowledgeModelErrorMock = opts?.acknowledgeModelError ?? (async () => {})
    const engine = {
        resolveSessionAccess: () => sessionExists
            ? { ok: true, sessionId: session.id, session }
            : { ok: false, reason: 'not-found' },
        applySessionConfig,
        listCursorModelsForSession,
        listCodexModelsForSession: opts?.listCodexModelsForSession ?? (async () => ({
            success: true,
            models: []
        })),
        listDshModelsForSession: opts?.listDshModelsForSession ?? (async () => ({
            success: true,
            models: []
        })),
        listHermesModelsForSession: opts?.listHermesModelsForSession ?? (async () => ({
            success: true,
            availableModels: [],
            currentModelId: null
        })),
        listZcodeModelsForSession: opts?.listZcodeModelsForSession ?? (async () => ({
            success: true,
            availableModels: [],
            currentModelId: null
        })),
        listPiModelsForSession: opts?.listPiModelsForSession ?? (async () => ({
            success: true,
            availableModels: [],
            currentModelId: null
        })),
        listOpencodeModelsForSession,
        listOpencodeReasoningEffortOptionsForSession,
        listGrokModelsForSession,
        listGrokReasoningEffortOptionsForSession,
        listKimiModelsForSession,
        resumeSession,
        reopenSession,
        abortSession: opts?.abortSession ?? (async () => {}),
        forceStopSession: opts?.forceStopSession ?? (async () => ({ outcome: 'already-idle', pausedTasks: 0 })),
        switchSession: opts?.switchSession ?? (async () => {}),
        uploadFile: opts?.uploadFile ?? (async () => ({ success: true })),
        deleteUploadFile: opts?.deleteUploadFile ?? (async () => ({ success: true })),
        getCursorChatStoreStatus: opts?.getCursorChatStoreStatus ?? (async () => ({
            type: 'success' as const,
            status: { onDisk: true, store: 'acp' as const }
        })),
        archiveSession: archiveSessionMock,
        setSessionExternalRefs: opts?.setSessionExternalRefs ?? (async () => {}),
        mutateSessionExternalRefs: opts?.mutateSessionExternalRefs ?? (async (_sessionId, mutate) => mutate([])),
        setSessionPinned: opts?.setSessionPinned ?? (() => {}),
        setSessionPinMode: opts?.setSessionPinMode ?? (() => {}),
        acknowledgeModelError: acknowledgeModelErrorMock,
        getSessionExport: opts?.getSessionExport ?? (() => ({
            type: 'success',
            payload: {
                schemaVersion: 2,
                exportedAt: 1_762_000_000_000,
                session,
                messages: [],
                scratchlist: []
            }
        })),
        listSlashCommands: opts?.listSlashCommands ?? (async () => ({
            success: true,
            commands: []
        })),
        branchConversation: opts?.branchConversation,
        forkConversation: opts?.forkConversation ?? (async () => ({ type: 'success', sessionId: 'child-1' })),
        forkPreview: opts?.forkPreview ?? (async () => ({
            type: 'success' as const,
            preview: {
                mode: 'current' as const,
                boundary: { v: 1 as const, mode: 'current' as const, epoch: 3, tailSeq: 7 },
                keptTail: [],
                excluded: [],
                counts: { kept: 0, excluded: 0 }
            }
        })),
        clearConversation: opts?.clearConversation,
        implementCodexPlan: opts?.implementCodexPlan,
        rewindConversation: opts?.rewindConversation ?? (async () => ({ type: 'success' })),
        suggestSessionTitle: opts?.suggestSessionTitle ?? (async () => 'Generated title'),
        renameSession: opts?.renameSession ?? (async () => {}),
        updateSessionSummary: opts?.updateSessionSummary ?? (async () => {}),
        callPiRpc: opts?.callPiRpc ?? (async () => ({ success: true })),
        getPrimaryAttachedJobsBySessionIds: opts?.getPrimaryAttachedJobsBySessionIds ?? (() => new Map()),
        allocateAttachedJobVersion: opts?.allocateAttachedJobVersion ?? (() => Date.now())
    } as Partial<SyncEngine>

    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', opts?.namespace ?? 'default')
        await next()
    })
    app.route('/api', createSessionsRoutes(() => engine as SyncEngine, {
        isGithubPrAwarenessEnabled: () => opts?.githubPrAwarenessEnabled ?? true
    }))

    return { app, applySessionConfigCalls }
}

describe('sessions routes', () => {
    it('returns structured externalRefs for a session', async () => {
        const externalRefs = [{
            kind: 'github_pr' as const,
            repo: 'miuiadmin/berry-bot',
            number: 1160,
            url: 'https://github.com/miuiadmin/berry-bot/pull/1160',
            role: 'primary' as const
        }]
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'cursor',
                externalRefs
            }
        })
        const { app } = createApp(session)

        const response = await app.request('/api/sessions/session-1/external-refs')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ externalRefs })
    })

    it('returns an empty externalRefs array when metadata has none', async () => {
        const { app } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/external-refs')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ externalRefs: [] })
    })

    it('rejects PUT external-refs when github PR awareness is disabled', async () => {
        const { app } = createApp(createSession(), { githubPrAwarenessEnabled: false })
        const response = await app.request('/api/sessions/session-1/external-refs', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                externalRefs: [{
                    kind: 'github_pr',
                    repo: 'miuiadmin/berry-bot',
                    number: 1162,
                    url: 'https://github.com/miuiadmin/berry-bot/pull/1162',
                    role: 'primary'
                }]
            })
        })
        expect(response.status).toBe(403)
        expect(await response.json()).toMatchObject({ code: 'github_pr_awareness_disabled' })
    })

    it('puts external-refs when awareness is enabled', async () => {
        const calls: unknown[] = []
        const externalRefs = [{
            kind: 'github_pr' as const,
            repo: 'miuiadmin/berry-bot',
            number: 1162,
            url: 'https://github.com/miuiadmin/berry-bot/pull/1162',
            role: 'primary' as const,
            source: 'user' as const,
            linkedAt: 1_700_000_000_000
        }]
        const { app } = createApp(createSession(), {
            githubPrAwarenessEnabled: true,
            setSessionExternalRefs: async (_sessionId, refs) => {
                calls.push(refs)
            }
        })

        const response = await app.request('/api/sessions/session-1/external-refs', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ externalRefs })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true, externalRefs })
        expect(calls).toEqual([externalRefs])
    })

    it('rejects PUT external-refs with two primary GitHub PRs', async () => {
        const { app } = createApp(createSession(), {
            githubPrAwarenessEnabled: true
        })

        const response = await app.request('/api/sessions/session-1/external-refs', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                externalRefs: [
                    {
                        kind: 'github_pr',
                        repo: 'miuiadmin/berry-bot',
                        number: 1,
                        url: 'https://github.com/miuiadmin/berry-bot/pull/1',
                        role: 'primary'
                    },
                    {
                        kind: 'github_pr',
                        repo: 'miuiadmin/berry-bot',
                        number: 2,
                        url: 'https://github.com/miuiadmin/berry-bot/pull/2',
                        role: 'primary'
                    }
                ]
            })
        })

        expect(response.status).toBe(400)
    })

    it('returns 400 when upsert exceeds MAX_EXTERNAL_REFS', async () => {
        const { InvalidExternalRefsError } = await import('../../sync/externalRefErrors')
        const { app } = createApp(createSession(), {
            mutateSessionExternalRefs: async () => {
                throw new InvalidExternalRefsError('at most 32 external refs are allowed')
            }
        })

        const response = await app.request('/api/sessions/session-1/external-refs/upsert', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                ref: {
                    kind: 'github_pr',
                    repo: 'miuiadmin/berry-bot',
                    number: 99,
                    url: 'https://github.com/miuiadmin/berry-bot/pull/99',
                    role: 'secondary'
                }
            })
        })

        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({ error: 'at most 32 external refs are allowed' })
    })

    it('allows PUT empty externalRefs to unlink', async () => {
        const calls: unknown[] = []
        const { app } = createApp(createSession(), {
            setSessionExternalRefs: async (_sessionId, refs) => {
                calls.push(refs)
            }
        })

        const response = await app.request('/api/sessions/session-1/external-refs', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ externalRefs: [] })
        })

        expect(response.status).toBe(200)
        expect(calls).toEqual([[]])
    })

    it('dispatches plan implementation using the authenticated namespace and returns stale/unknown outcomes', async () => {
        const session = createSession({ metadata: { path: '/tmp', host: 'test', flavor: 'codex', capabilities: { concurrentClients: true } } })
        const calls: unknown[] = []
        let result: Awaited<ReturnType<SyncEngine['implementCodexPlan']>> = { ok: true }
        const { app } = createApp(session, { implementCodexPlan: async (...args) => { calls.push(args); return result } })
        const post = () => app.request('/api/sessions/session-1/codex/plan/implement', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ planId: 'plan' })
        })
        expect((await post()).status).toBe(200)
        expect(calls).toEqual([['session-1', 'default', 'plan']])
        result = { ok: false, code: 'stale_plan', error: 'Old plan' }
        expect((await post()).status).toBe(409)
        result = { ok: false, code: 'failed', error: 'Try again' }
        expect((await post()).status).toBe(503)
        result = { ok: false, code: 'indeterminate', error: 'Unknown result' }
        expect((await post()).status).toBe(503)
    })

    it('does not dispatch plan actions with an invalid body, inactive session or unsupported runtime', async () => {
        for (const [active, shared, body, expected] of [
            [true, true, {}, 400], [false, true, { planId: 'plan' }, 409], [true, false, { planId: 'plan' }, 409]
        ] as const) {
            let called = false
            const { app } = createApp(createSession({ active, metadata: { path: '/tmp', host: 'test', flavor: 'codex', capabilities: { concurrentClients: shared } } }), {
                implementCodexPlan: async () => { called = true; return { ok: true } }
            })
            const response = await app.request('/api/sessions/session-1/codex/plan/implement', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
            })
            expect(response.status).toBe(expected)
            expect(called).toBe(false)
        }
    })

    it('reports a lost plan RPC reply as indeterminate', async () => {
        const { app } = createApp(createSession({ metadata: { path: '/tmp', host: 'test', flavor: 'codex', capabilities: { concurrentClients: true } } }), {
            implementCodexPlan: async () => { throw new Error('timeout') }
        })
        const response = await app.request('/api/sessions/session-1/codex/plan/implement', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ planId: 'plan' })
        })
        expect(response.status).toBe(503)
        expect(await response.json()).toMatchObject({ ok: false, code: 'indeterminate' })
    })

    it.each([true, false])('clears shared sessions after resuming only when inactive (active: %s)', async active => {
        const calls: string[] = []
        const { app } = createApp(createSession({ active, permissionMode: 'read-only', metadata: {
            path: '/tmp/project', host: 'localhost', flavor: 'codex', capabilities: { concurrentClients: true }
        } }), {
            resumeSession: async (id, namespace, opts) => {
                calls.push('resume')
                expect([id, namespace, opts]).toEqual(['session-1', 'default', { permissionMode: 'read-only' }])
                return { type: 'success', sessionId: 'resumed-session' }
            },
            clearConversation: async (id, namespace) => {
                calls.push('clear')
                expect([id, namespace]).toEqual([active ? 'session-1' : 'resumed-session', 'default'])
                return { sessionId: 'new-root' }
            }
        })
        const response = await app.request('/api/sessions/session-1/clear', { method: 'POST' })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ sessionId: 'new-root' })
        expect(calls).toEqual(active ? ['clear'] : ['resume', 'clear'])
    })

    it('does not clear or retry when resume fails', async () => {
        let clears = 0
        const { app } = createApp(createSession({ active: false, metadata: {
            path: '/tmp/project', host: 'localhost', flavor: 'codex', capabilities: { concurrentClients: true }
        } }), {
            resumeSession: async () => ({ type: 'error', code: 'no_machine_online', message: 'No Runner online' }),
            clearConversation: async () => { clears++; return { sessionId: 'unexpected' } }
        })
        const response = await app.request('/api/sessions/session-1/clear', { method: 'POST' })
        expect(response.status).toBe(503)
        expect(await response.json()).toEqual({ error: 'No Runner online', code: 'no_machine_online' })
        expect(clears).toBe(0)
    })
    it('passes a null name through as an explicit clear-custom-name request', async () => {
        const calls: unknown[] = []
        const { app } = createApp(createSession(), { renameSession: async (...args) => { calls.push(args) } })
        const response = await app.request('/api/sessions/session-1', {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: null })
        })
        expect(response.status).toBe(200)
        expect(calls).toEqual([['session-1', null, undefined]])
    })

    it('still rejects an empty-string name (clear must be explicit null)', async () => {
        const { app } = createApp(createSession())
        const response = await app.request('/api/sessions/session-1', {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '' })
        })
        expect(response.status).toBe(400)
    })

    it('accepts a lock-only save without converting a generated title to a manual name', async () => {
        const calls: unknown[] = []
        const { app } = createApp(createSession(), { renameSession: async (...args) => { calls.push(args) } })
        const response = await app.request('/api/sessions/session-1', {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ titleLocked: true })
        })
        expect(response.status).toBe(200)
        expect(calls).toEqual([['session-1', undefined, true]])
    })

    it.each([true, false])('passes explicit title lock %s atomically through both user title routes', async (titleLocked) => {
        const calls: unknown[] = []
        const { app } = createApp(createSession(), {
            renameSession: async (...args) => { calls.push(args) },
            updateSessionSummary: async (...args) => { calls.push(args) }
        })
        for (const [suffix, field] of [['', 'name'], ['/summary', 'text']]) {
            const response = await app.request(`/api/sessions/session-1${suffix}`, {
                method: 'PATCH', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ [field]: 'Chosen', titleLocked })
            })
            expect(response.status).toBe(200)
        }
        expect(calls).toEqual([['session-1', 'Chosen', titleLocked], ['session-1', 'Chosen', titleLocked]])
    })

    it('rejects invalid lock values and missing-session title saves', async () => {
        const { app } = createApp(createSession())
        for (const suffix of ['', '/summary']) {
            expect((await app.request(`/api/sessions/session-1${suffix}`, {
                method: 'PATCH', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: 'Title', text: 'Title', titleLocked: 'true' })
            })).status).toBe(400)
        }
        const other = createApp(createSession(), { sessionExists: false }).app
        expect((await other.request('/api/sessions/session-1', {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'Title', titleLocked: false })
        })).status).toBe(404)
    })

    it('generates a title suggestion without changing session metadata', async () => {
        const suggest = async (sessionId: string) => {
            expect(sessionId).toBe('session-1')
            return 'Generated title'
        }
        const { app } = createApp(createSession(), { suggestSessionTitle: suggest })

        const response = await app.request('/api/sessions/session-1/title-suggestion', { method: 'POST' })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ title: 'Generated title' })
    })

    it('writes generated titles through the summary metadata endpoint', async () => {
        const updates: Array<[string, string]> = []
        const { app } = createApp(createSession(), {
            updateSessionSummary: async (sessionId, text) => {
                updates.push([sessionId, text])
            }
        })

        const response = await app.request('/api/sessions/session-1/summary', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: '  Generated title  ' })
        })

        expect(response.status).toBe(200)
        expect(updates).toEqual([['session-1', 'Generated title']])
    })

    it('rejects an empty summary', async () => {
        const { app } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/summary', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: '   ' })
        })

        expect(response.status).toBe(400)
    })
    it('updates the persisted pin mode', async () => {
        const calls: Array<[string, 'none' | 'project' | 'global']> = []
        const { app } = createApp(createSession(), {
            setSessionPinMode: (sessionId, mode) => calls.push([sessionId, mode])
        })

        const response = await app.request('/api/sessions/session-1/pin', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: 'global' })
        })

        expect(response.status).toBe(200)
        expect(calls).toEqual([['session-1', 'global']])
    })

    it('rejects an invalid pin body', async () => {
        const { app } = createApp(createSession())
        const response = await app.request('/api/sessions/session-1/pin', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: 'yes' })
        })

        expect(response.status).toBe(400)
    })

    it('uses session-scoped Codex model discovery for the fallback endpoint', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'codex',
                machineId: 'machine-1'
            }
        })
        const captured: string[] = []
        const { app } = createApp(session, {
            listCodexModelsForSession: async (sessionId) => {
                captured.push(sessionId)
                return {
                    success: true,
                    models: [{ id: 'gpt-5.5', displayName: 'GPT-5.5', isDefault: true }]
                }
            }
        })

        const response = await app.request('/api/sessions/session-1/codex-models')

        expect(response.status).toBe(200)
        expect(captured).toEqual(['session-1'])
        expect(await response.json()).toEqual({
            success: true,
            models: [{ id: 'gpt-5.5', displayName: 'GPT-5.5', isDefault: true }]
        })
    })

    it('returns a stable code when the Codex session model RPC target is absent', async () => {
        const session = createSession()
        const { app } = createApp(session, {
            listCodexModelsForSession: async () => {
                throw new RpcTargetMissingError('session-1:listCodexModels', 'handler-not-registered')
            }
        })

        const response = await app.request('/api/sessions/session-1/codex-models')

        expect(response.status).toBe(503)
        expect(await response.json()).toEqual({
            success: false,
            error: 'RPC handler not registered: session-1:listCodexModels',
            code: 'rpc_target_missing'
        })
    })

    it('returns a stable code when the DSH session model RPC target is absent', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'dsh' }
        })
        const { app } = createApp(session, {
            listDshModelsForSession: async () => {
                throw new RpcTargetMissingError('session-1:listDshModels', 'handler-not-registered')
            }
        })

        const response = await app.request('/api/sessions/session-1/dsh-models')

        expect(response.status).toBe(503)
        expect(await response.json()).toEqual({
            success: false,
            error: 'RPC handler not registered: session-1:listDshModels',
            code: 'rpc_target_missing'
        })
    })

    it('serves Hermes session model lists and rejects other flavors', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'hermes' }
        })
        const { app } = createApp(session, {
            listHermesModelsForSession: async () => ({
                success: true,
                availableModels: [{ modelId: 'newapi:glm-5.3', name: 'GLM 5.3' }],
                currentModelId: 'newapi:glm-5.3'
            })
        })

        const response = await app.request('/api/sessions/session-1/hermes-models')
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            success: true,
            availableModels: [{ modelId: 'newapi:glm-5.3', name: 'GLM 5.3' }],
            currentModelId: 'newapi:glm-5.3'
        })

        const other = createSession({
            id: 'session-2',
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'claude' }
        })
        const { app: otherApp } = createApp(other, {})
        const rejected = await otherApp.request('/api/sessions/session-2/hermes-models')
        expect(rejected.status).toBe(400)
    })

    it('no longer serves Berry session model lists (runtime rail retired)', async () => {
        // Berry exposes no ACP config-option or model-list face (its only
        // model lever is the spawn-time BERRY_AGENT_MODEL env owned by the
        // CLI agent), so the berry-models route was removed outright: any
        // caller — berry sessions included — now gets a plain 404 instead of
        // an RPC round-trip to a permanently dead handler.
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'berry' }
        })
        const { app } = createApp(session, {})

        const response = await app.request('/api/sessions/session-1/berry-models')
        expect(response.status).toBe(404)
    })

    it('serves ZCode session model lists and rejects other flavors', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'zcode' }
        })
        const { app } = createApp(session, {
            listZcodeModelsForSession: async () => ({
                success: true,
                availableModels: [{ modelId: 'zhipu\\glm-5.3', name: 'GLM 5.3' }],
                currentModelId: 'zhipu\\glm-5.3'
            })
        })

        const response = await app.request('/api/sessions/session-1/zcode-models')
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            success: true,
            availableModels: [{ modelId: 'zhipu\\glm-5.3', name: 'GLM 5.3' }],
            currentModelId: 'zhipu\\glm-5.3'
        })

        const other = createSession({
            id: 'session-2',
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'claude' }
        })
        const { app: otherApp } = createApp(other, {})
        const rejected = await otherApp.request('/api/sessions/session-2/zcode-models')
        expect(rejected.status).toBe(400)
    })

    it('returns a stable code when the ZCode session model RPC target is absent', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'zcode' }
        })
        const { app } = createApp(session, {
            listZcodeModelsForSession: async () => {
                throw new RpcTargetMissingError('session-1:listZcodeModels', 'handler-not-registered')
            }
        })

        const response = await app.request('/api/sessions/session-1/zcode-models')

        expect(response.status).toBe(503)
        expect(await response.json()).toEqual({
            success: false,
            error: 'RPC handler not registered: session-1:listZcodeModels',
            code: 'rpc_target_missing'
        })
    })

    it('serves Pi session model lists through the engine cache wrapper', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'pi' }
        })
        const captured: string[] = []
        const { app } = createApp(session, {
            listPiModelsForSession: async (sessionId) => {
                captured.push(sessionId)
                return {
                    success: true,
                    availableModels: [{ provider: 'openai-codex', modelId: 'gpt-5.6-sol' }],
                    currentModelId: 'gpt-5.6-sol'
                }
            }
        })

        const response = await app.request('/api/sessions/session-1/pi-models')

        expect(response.status).toBe(200)
        expect(captured).toEqual(['session-1'])
        expect(await response.json()).toEqual({
            success: true,
            availableModels: [{ provider: 'openai-codex', modelId: 'gpt-5.6-sol' }],
            currentModelId: 'gpt-5.6-sol'
        })
    })

    it('returns the machine-scoped Cursor chat store status', async () => {
        const session = createSession({
            active: false,
            metadata: {
                path: '/tmp/project',
                host: 'cursor-host',
                flavor: 'cursor',
                cursorSessionId: 'cursor-thread-1'
            }
        })
        const { app } = createApp(session, {
            getCursorChatStoreStatus: async () => ({
                type: 'success',
                status: { onDisk: false, store: null }
            })
        })

        const response = await app.request('/api/sessions/session-1/cursor-chat-store')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ onDisk: false, store: null })
    })

    it('exports an empty session conversation payload', async () => {
        const session = createSession()
        const { app } = createApp(session)

        const response = await app.request('/api/sessions/session-1/export')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            schemaVersion: 2,
            exportedAt: 1_762_000_000_000,
            session,
            messages: [],
            scratchlist: []
        })
    })

    it('exports visible messages in chronological order', async () => {
        const session = createSession()
        const messages = [
            {
                id: 'msg-1',
                seq: 1,
                localId: null,
                content: { role: 'user', content: 'Hello' },
                createdAt: 1000,
                invokedAt: 1001,
                scheduledAt: null
            },
            {
                id: 'msg-2',
                seq: 2,
                localId: null,
                content: { role: 'agent', content: 'Hi there' },
                createdAt: 1002,
                invokedAt: 1002,
                scheduledAt: null
            }
        ]
        const { app } = createApp(session, {
            getSessionExport: () => ({
                type: 'success',
                payload: {
                    schemaVersion: 2,
                    exportedAt: 1_762_000_000_000,
                    session,
                    messages,
                    scratchlist: []
                }
            })
        })

        const response = await app.request('/api/sessions/session-1/export')

        expect(response.status).toBe(200)
        const body = await response.json() as { messages: Array<{ id: string }> }
        expect(body.messages.map((message) => message.id)).toEqual(['msg-1', 'msg-2'])
    })

    it('returns a structured warning instead of rejecting an export above the message threshold', async () => {
        const session = createSession()
        const warning = {
            type: 'warning' as const,
            count: 20_001,
            limit: 20_000,
            estimatedBytes: 12_345_678
        }
        const { app } = createApp(session, {
            getSessionExport: () => warning
        })

        const response = await app.request('/api/sessions/session-1/export')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual(warning)
    })

    it('passes an explicit force confirmation through for the complete export', async () => {
        const session = createSession()
        let receivedOptions: { force?: boolean } | undefined
        const payload = {
            schemaVersion: 2 as const,
            exportedAt: 1_762_000_000_000,
            session,
            messages: [],
            scratchlist: []
        }
        const { app } = createApp(session, {
            getSessionExport: (_sessionId, _session, options) => {
                receivedOptions = options
                return { type: 'success', payload }
            }
        })

        const response = await app.request('/api/sessions/session-1/export?force=true')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual(payload)
        expect(receivedOptions).toEqual({ force: true })
    })

    it('returns structured 413 details for exports over the resource limit', async () => {
        const session = createSession()
        const { app } = createApp(session, {
            getSessionExport: () => ({
                type: 'too-large',
                count: 20_001,
                estimatedBytes: 104_857_601,
                maxBytes: 104_857_600
            })
        })

        const response = await app.request('/api/sessions/session-1/export?force=true')

        expect(response.status).toBe(413)
        expect(await response.json()).toEqual({
            type: 'too-large',
            error: 'Session export exceeds the resource limit',
            code: 'session_export_too_large',
            count: 20_001,
            estimatedBytes: 104_857_601,
            maxBytes: 104_857_600
        })
    })

    it('rejects collaboration mode changes for local Codex sessions', async () => {
        const session = createSession({
            agentState: {
                controlledByUser: true,
                requests: {},
                completedRequests: {}
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/collaboration-mode', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'plan' })
        })

        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
            error: 'Collaboration mode can only be changed for remote Codex sessions'
        })
        expect(applySessionConfigCalls).toEqual([])
    })

    it('rejects collaboration mode changes for non-Codex sessions', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude'
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/collaboration-mode', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'plan' })
        })

        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({
            error: 'Collaboration mode is only supported for Codex sessions'
        })
        expect(applySessionConfigCalls).toEqual([])
    })

    it('applies collaboration mode changes for remote Codex sessions', async () => {
        const { app, applySessionConfigCalls } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/collaboration-mode', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'plan' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { collaborationMode: 'plan' }]
        ])
    })

    it('rejects model reasoning effort changes for unsupported sessions', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude'
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model-reasoning-effort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ modelReasoningEffort: 'high' })
        })

        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({
            error: 'Model reasoning effort is only supported for Codex, OpenCode, DSH, and Hermes sessions'
        })
        expect(applySessionConfigCalls).toEqual([])
    })

    it('applies model reasoning effort changes for remote DSH sessions', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'dsh'
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model-reasoning-effort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ modelReasoningEffort: 'max' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { modelReasoningEffort: 'max' }]
        ])
    })

    it('rejects model reasoning effort changes for local Codex sessions', async () => {
        const session = createSession({
            agentState: {
                controlledByUser: true,
                requests: {},
                completedRequests: {}
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model-reasoning-effort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ modelReasoningEffort: 'high' })
        })

        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
            error: 'Model reasoning effort can only be changed for remote sessions'
        })
        expect(applySessionConfigCalls).toEqual([])
    })

    it('applies model reasoning effort changes for remote Codex sessions', async () => {
        const { app, applySessionConfigCalls } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/model-reasoning-effort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ modelReasoningEffort: 'xhigh' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { modelReasoningEffort: 'xhigh' }]
        ])
    })



    it('applies model reasoning effort changes for remote OpenCode sessions', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'opencode'
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model-reasoning-effort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ modelReasoningEffort: 'high' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { modelReasoningEffort: 'high' }]
        ])
    })

    it('applies model reasoning effort changes for remote Hermes sessions', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'hermes'
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model-reasoning-effort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ modelReasoningEffort: 'ultra' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { modelReasoningEffort: 'ultra' }]
        ])
    })

    it('applies fast service tier changes for remote Codex sessions', async () => {
        const { app, applySessionConfigCalls } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/service-tier', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ serviceTier: 'fast' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { serviceTier: 'fast' }]
        ])
    })

    it('persists an explicit Standard service tier (distinct from untouched)', async () => {
        const { app, applySessionConfigCalls } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/service-tier', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ serviceTier: 'standard' })
        })

        expect(response.status).toBe(200)
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { serviceTier: 'standard' }]
        ])
    })

    it('rejects unsupported service tier values', async () => {
        const { app, applySessionConfigCalls } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/service-tier', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ serviceTier: 'turbo' })
        })

        expect(response.status).toBe(400)
        expect(applySessionConfigCalls).toEqual([])
    })

    it('rejects service tier changes for local Codex sessions', async () => {
        const { app, applySessionConfigCalls } = createApp(
            createSession({
                agentState: {
                    controlledByUser: true,
                    requests: {},
                    completedRequests: {}
                }
            })
        )

        const response = await app.request('/api/sessions/session-1/service-tier', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ serviceTier: 'fast' })
        })

        expect(response.status).toBe(409)
        expect(applySessionConfigCalls).toEqual([])
    })

    it('applies model changes for remote Codex sessions', async () => {
        const { app, applySessionConfigCalls } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'gpt-5.5' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { model: 'gpt-5.5' }]
        ])
    })

    it('applies a Claude model and the effort it keeps in one session config change', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'claude' }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'haiku', effort: null })
        })

        expect(response.status).toBe(200)
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { model: 'haiku', effort: null }]
        ])
    })

    it.each(['high', null])('applies an Antigravity model and effort %s atomically', async (effort) => {
        const { app, applySessionConfigCalls } = createApp(createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'agy' }
        }))

        const response = await app.request('/api/sessions/session-1/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'gemini-4-argon', effort })
        })

        expect(response.status).toBe(200)
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { model: 'gemini-4-argon', effort }]
        ])
    })

    it('rejects an effort sent with a model change for Pi, which applies the two separately', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'pi' }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'gpt-5.6-sol', effort: null })
        })

        expect(response.status).toBe(400)
        expect(applySessionConfigCalls).toEqual([])
    })

    it('rejects an effort sent with a model change for a flavor without effort', async () => {
        const { app, applySessionConfigCalls } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'gpt-5.5', effort: 'high' })
        })

        expect(response.status).toBe(400)
        expect(applySessionConfigCalls).toEqual([])
    })

    it('rejects model changes for local Codex sessions', async () => {
        const session = createSession({
            agentState: {
                controlledByUser: true,
                requests: {},
                completedRequests: {}
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'gpt-5.5' })
        })

        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
            error: 'Model selection can only be changed for remote Codex sessions'
        })
        expect(applySessionConfigCalls).toEqual([])
    })

    it('applies model changes for OpenCode sessions', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'opencode'
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'ollama/exaone:4.5-33b-q8' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { model: 'ollama/exaone:4.5-33b-q8' }]
        ])
    })

    it('applies model changes for Gemini sessions (regression: opencode addition does not break Gemini)', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'gemini'
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'gemini-2.5-pro' })
        })

        expect(response.status).toBe(200)
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { model: 'gemini-2.5-pro' }]
        ])
    })

    it('applies model changes for Cursor sessions', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'cursor'
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'sonnet' })
        })

        expect(response.status).toBe(200)
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { model: 'sonnet' }]
        ])
    })

    it('rejects model changes for local Cursor sessions', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'cursor'
            },
            agentState: {
                controlledByUser: true,
                requests: {},
                completedRequests: {}
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'composer-2.5[fast=true]' })
        })

        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
            error: 'Model selection can only be changed for remote Cursor sessions'
        })
        expect(applySessionConfigCalls).toEqual([])
    })

    it('applies model changes for remote Grok sessions', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'grok' }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'grok-4.5' })
        })

        expect(response.status).toBe(200)
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { model: 'grok-4.5' }]
        ])
    })

    it('rejects model changes for local Grok sessions', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'grok' },
            agentState: { controlledByUser: true, requests: {}, completedRequests: {} }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'grok-4.5' })
        })

        expect(response.status).toBe(409)
        expect(applySessionConfigCalls).toEqual([])
    })

    it('rejects effort changes for non-Claude sessions', async () => {
        const { app, applySessionConfigCalls } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/effort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ effort: 'high' })
        })

        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({
            error: 'Effort selection is not supported for this session type'
        })
        expect(applySessionConfigCalls).toEqual([])
    })

    it('applies effort changes for Antigravity sessions', async () => {
        const { app, applySessionConfigCalls } = createApp(createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'agy' }
        }))
        const response = await app.request('/api/sessions/session-1/effort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ effort: 'high' })
        })

        expect(response.status).toBe(200)
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { effort: 'high' }]
        ])
    })

    it('applies effort changes for Claude sessions', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude'
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/effort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ effort: 'max' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { effort: 'max' }]
        ])
    })

    it('applies effort changes for remote Grok sessions and rejects local control', async () => {
        const remote = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'grok' }
        })
        const remoteApp = createApp(remote)
        const remoteResponse = await remoteApp.app.request('/api/sessions/session-1/effort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ effort: 'low' })
        })
        expect(remoteResponse.status).toBe(200)
        expect(remoteApp.applySessionConfigCalls).toEqual([
            ['session-1', { effort: 'low' }]
        ])

        const local = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'grok' },
            agentState: { controlledByUser: true, requests: {}, completedRequests: {} }
        })
        const localApp = createApp(local)
        const localResponse = await localApp.app.request('/api/sessions/session-1/effort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ effort: 'low' })
        })
        expect(localResponse.status).toBe(409)
        expect(localApp.applySessionConfigCalls).toEqual([])
    })

    it('returns OpenCode reasoning effort options for active OpenCode sessions', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'opencode' }
        })
        const { app } = createApp(session)

        const response = await app.request('/api/sessions/session-1/opencode-reasoning-effort-options')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            success: true,
            options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' }
            ],
            currentValue: 'low'
        })
    })

    it('returns Grok model and effort catalogs for active Grok sessions', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'grok' }
        })
        const { app } = createApp(session)

        const modelsResponse = await app.request('/api/sessions/session-1/grok-models')
        expect(modelsResponse.status).toBe(200)
        expect(await modelsResponse.json()).toMatchObject({
            success: true,
            currentModelId: 'grok-4.5'
        })

        const effortResponse = await app.request('/api/sessions/session-1/grok-reasoning-effort-options')
        expect(effortResponse.status).toBe(200)
        expect(await effortResponse.json()).toEqual({
            success: true,
            options: [{ value: 'low', name: 'Low' }],
            currentValue: 'low'
        })
    })

    it('returns the Kimi catalog for an active Kimi session over its own connection', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'kimi' }
        })
        const { app } = createApp(session)

        const response = await app.request('/api/sessions/session-1/kimi-models')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            success: true,
            availableModels: [
                {
                    modelId: 'GLM-5.3-flash',
                    name: 'thehive / GLM-5.3-flash',
                    provider: 'thehive'
                }
            ],
            currentModelId: 'GLM-5.3-flash'
        })
    })

    it('rejects kimi-models for non-Kimi sessions', async () => {
        const { app } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/kimi-models')

        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({
            success: false,
            error: 'Kimi models are only available for Kimi sessions'
        })
    })

    it('rejects opencode-reasoning-effort-options for non-OpenCode sessions', async () => {
        const { app } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/opencode-reasoning-effort-options')

        expect(response.status).toBe(400)
    })

    it('returns OpenCode models for active OpenCode sessions', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'opencode' }
        })
        const { app } = createApp(session)

        const response = await app.request('/api/sessions/session-1/opencode-models')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            success: true,
            availableModels: [
                { modelId: 'ollama/exaone:4.5-33b-q8', name: 'Ollama (SER8)/EXAONE 4.5 33B Q8' },
                { modelId: 'mlx/qwen3:0.6b', name: 'MLX/Qwen3 0.6B' }
            ],
            currentModelId: 'ollama/exaone:4.5-33b-q8'
        })
    })

    it('returns Cursor models for active Cursor sessions', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'cursor' }
        })
        const { app } = createApp(session)

        const response = await app.request('/api/sessions/session-1/cursor-models')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            success: true,
            availableModels: [
                { modelId: 'composer-2.5', name: 'Composer 2.5' },
                { modelId: 'gpt-5.5-high-fast', name: 'GPT-5.5 High Fast' }
            ],
            currentModelId: 'composer-2.5'
        })
    })

    it('rejects cursor-models for non-Cursor sessions', async () => {
        const { app } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/cursor-models')

        expect(response.status).toBe(400)
    })

    it('rejects opencode-models for non-OpenCode sessions', async () => {
        const { app } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/opencode-models')

        expect(response.status).toBe(400)
    })

    it('rejects OpenCode plan mode changes for local sessions', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'opencode' },
            agentState: {
                controlledByUser: true,
                requests: {},
                completedRequests: {}
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/permission-mode', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'plan' })
        })

        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
            error: 'OpenCode plan mode is only supported for remote sessions'
        })
        expect(applySessionConfigCalls).toEqual([])
    })

    it('applies OpenCode plan mode changes for remote sessions', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'opencode' }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/permission-mode', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'plan' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { permissionMode: 'plan' }]
        ])
    })

    it('rejects Safe Yolo for Codex', async () => {
        const session = createSession({
            active: false,
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'codex' }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/permission-mode', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'safe-yolo' })
        })

        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({ error: 'Invalid permission mode for session flavor' })
        expect(applySessionConfigCalls).toEqual([])
    })

    it('applies permission mode changes for inactive sessions', async () => {
        const session = createSession({
            active: false,
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'claude' }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/permission-mode', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'bypassPermissions' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { permissionMode: 'bypassPermissions' }]
        ])
    })

    it('rejects unsupported permission mode for flavor via resume body', async () => {
        const session = createSession({
            active: false,
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'codex' }
        })
        const { app } = createApp(session)

        const response = await app.request('/api/sessions/session-1/resume', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ permissionMode: 'bypassPermissions' })
        })

        expect(response.status).toBe(400)
    })

    it('passes permissionMode from resume body to resumeSession', async () => {
        const session = createSession({
            active: false,
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'claude' }
        })
        let capturedResumeOpts: { permissionMode?: string } | undefined
        const { app } = createApp(session, {
            resumeSession: async (sessionId, _namespace, resumeOpts) => {
                capturedResumeOpts = resumeOpts
                return { type: 'success', sessionId }
            }
        })

        const response = await app.request('/api/sessions/session-1/resume', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ permissionMode: 'bypassPermissions' })
        })

        expect(response.status).toBe(200)
        expect(capturedResumeOpts).toEqual({ permissionMode: 'bypassPermissions' })
    })

    it('returns 409 when resume token is unavailable', async () => {
        const session = createSession({
            active: false,
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'cursor' }
        })
        const { app } = createApp(session, {
            resumeSession: async () => ({
                type: 'error',
                message: 'Resume session ID unavailable. Start a new session in this directory, or retry after the agent has initialized.',
                code: 'resume_unavailable'
            })
        })

        const response = await app.request('/api/sessions/session-1/resume', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({})
        })

        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
            error: 'Resume session ID unavailable. Start a new session in this directory, or retry after the agent has initialized.',
            code: 'resume_unavailable'
        })
    })

    it('falls back to metadata slash commands when RPC listing fails', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                slashCommands: ['help', 'memory', 'status']
            }
        })
        const { app } = createApp(session, {
            listSlashCommands: async () => {
                throw new Error('RPC unavailable')
            }
        })

        const response = await app.request('/api/sessions/session-1/slash-commands')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            success: true,
            commands: [
                { name: 'help', source: 'builtin' },
                { name: 'memory', source: 'builtin' },
                { name: 'status', source: 'builtin' }
            ]
        })
    })

    it('reopens an archived session and reports resumed=true', async () => {
        const session = createSession({
            active: false,
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'cursor',
                cursorSessionId: 'cursor-thread-1',
                cursorSessionProtocol: 'acp',
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'User terminated'
            }
        })
        const reopenCalls: Array<[string, string]> = []
        const { app } = createApp(session, {
            reopenSession: async (sessionId, namespace) => {
                reopenCalls.push([sessionId, namespace])
                return { type: 'success', sessionId, resumed: true, cursorSessionProtocol: 'acp' }
            }
        })

        const response = await app.request('/api/sessions/session-1/reopen', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({})
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            ok: true,
            sessionId: 'session-1',
            resumed: true,
            cursorSessionProtocol: 'acp'
        })
        expect(reopenCalls).toEqual([['session-1', 'default']])
    })

    it('reopens a running session as an idempotent no-op (resumed=false)', async () => {
        const session = createSession({ active: true })
        const { app } = createApp(session, {
            reopenSession: async (sessionId) => ({ type: 'success', sessionId, resumed: false })
        })

        const response = await app.request('/api/sessions/session-1/reopen', { method: 'POST' })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            ok: true,
            sessionId: 'session-1',
            resumed: false
        })
    })

    it('returns 422 when a cursor archive is missing cursorSessionId', async () => {
        const session = createSession({
            active: false,
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'cursor',
                lifecycleState: 'archived'
            }
        })
        const { app } = createApp(session, {
            reopenSession: async () => ({
                type: 'incomplete',
                message: 'Cursor session id is missing from metadata; reopen requires the original cursor chat id',
                missing: ['cursorSessionId']
            })
        })

        const response = await app.request('/api/sessions/session-1/reopen', { method: 'POST' })

        expect(response.status).toBe(422)
        expect(await response.json()).toEqual({
            error: 'Cursor session id is missing from metadata; reopen requires the original cursor chat id',
            missing: ['cursorSessionId']
        })
    })

    it('returns 404 when reopening a non-existent session', async () => {
        const session = createSession()
        const { app } = createApp(session, { sessionExists: false })

        const response = await app.request('/api/sessions/missing-id/reopen', { method: 'POST' })

        expect(response.status).toBe(404)
        expect(await response.json()).toEqual({ error: 'Session not found', code: 'session_not_found' })
    })

    it('maps engine resume_unavailable into a 409', async () => {
        const session = createSession({ active: false })
        const { app } = createApp(session, {
            reopenSession: async () => ({
                type: 'error',
                message: 'Resume session ID unavailable',
                code: 'resume_unavailable'
            })
        })

        const response = await app.request('/api/sessions/session-1/reopen', { method: 'POST' })

        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
            error: 'Resume session ID unavailable',
            code: 'resume_unavailable'
        })
    })

    it('maps engine no_machine_online into a 503', async () => {
        const session = createSession({ active: false })
        const { app } = createApp(session, {
            reopenSession: async () => ({
                type: 'error',
                message: 'No machine online',
                code: 'no_machine_online'
            })
        })

        const response = await app.request('/api/sessions/session-1/reopen', { method: 'POST' })

        expect(response.status).toBe(503)
        expect((await response.json() as { code: string }).code).toBe('no_machine_online')
    })

    it('merges RPC and metadata slash commands without hiding built-ins', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                slashCommands: ['help', 'memory']
            }
        })
        const { app } = createApp(session, {
            listSlashCommands: async () => ({
                success: true,
                commands: [
                    { name: 'clear', source: 'builtin' },
                    { name: 'project-only', source: 'project', content: 'Project prompt' }
                ]
            })
        })

        const response = await app.request('/api/sessions/session-1/slash-commands')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            success: true,
            commands: [
                { name: 'help', source: 'builtin' },
                { name: 'memory', source: 'builtin' },
                { name: 'clear', source: 'builtin' },
                { name: 'project-only', source: 'project', content: 'Project prompt' }
            ]
        })
    })

    // tiann/hapi#916: archive endpoint must be idempotent for already-archived
    // rows and for split-brain rows whose CLI is gone but the in-memory `active`
    // flag has not been reconciled to false yet.
    describe('POST /sessions/:id/archive (tiann/hapi#916)', () => {
        it.each(['timeout', 'unavailable', 'unconfirmed'] as const)('returns a structured cleanup %s without claiming archive success', async (reason) => {
            const error = new ArchiveCleanupError(reason)
            const { app } = createApp(createSession({ active: true }), {
                archiveSession: async () => { throw error },
            })
            const response = await app.request('/api/sessions/session-1/archive', { method: 'POST' })
            expect(response.status).toBe(error.status)
            expect(await response.json()).toEqual({ error: error.message, code: error.code })
        })

        it.each([
            ['archived_fork_pending', 'Archived fork is pending; retry the fork to reconcile it before archiving'],
            ['history_action_in_flight', SESSION_DELETE_CONFLICT_MESSAGES.history_action_in_flight]
        ] as const)('answers a typed %s lock conflict as 409 {code,error}', async (code, message) => {
            const { app } = createApp(createSession({ active: true }), {
                archiveSession: async () => { throw new SessionDeleteConflict(code, message) },
            })
            const response = await app.request('/api/sessions/session-1/archive', { method: 'POST' })
            expect(response.status).toBe(409)
            expect(await response.json()).toEqual({ code, error: message })
        })

        it('rechecks Runner cleanup for an already inactive archived row on retry', async () => {
            let calls = 0
            const session = createSession({ active: false, metadata: {
                path: '/tmp/project', host: 'localhost', flavor: 'codex', machineId: 'machine-1',
                lifecycleState: 'archived', startedBy: 'runner',
            } })
            const { app } = createApp(session, { archiveSession: async () => { calls++ } })
            const response = await app.request('/api/sessions/session-1/archive', { method: 'POST' })
            expect(response.status).toBe(200)
            expect(calls).toBe(1)
        })
        it('returns 2xx and calls archiveSession for an active session', async () => {
            const calls: string[] = []
            const session = createSession({ active: true })
            const { app } = createApp(session, {
                archiveSession: async (sessionId: string) => { calls.push(sessionId) }
            })

            const response = await app.request('/api/sessions/session-1/archive', { method: 'POST' })

            expect(response.status).toBe(200)
            expect(await response.json()).toEqual({ ok: true })
            expect(calls).toEqual(['session-1'])
        })

        it('archives an active session with stale archived lifecycle metadata', async () => {
            const calls: string[] = []
            const session = createSession({
                active: true,
                metadata: {
                    path: '/tmp/project',
                    host: 'localhost',
                    flavor: 'codex',
                    lifecycleState: 'archived'
                }
            })
            const { app } = createApp(session, {
                archiveSession: async (sessionId: string) => { calls.push(sessionId) }
            })

            const response = await app.request('/api/sessions/session-1/archive', { method: 'POST' })

            expect(response.status).toBe(200)
            expect(calls).toEqual(['session-1'])
            expect(await response.json()).toEqual({ ok: true })
        })

        // tiann/hapi#1820: 'idle' is a live lifecycle. Once a keepalive-only
        // session finally loses its socket it must stay archivable, exactly
        // like a stale 'running' row — comparing against the 'running'
        // literal here would strand it behind a 409.
        it('archives an inactive session left in the keepalive-idle lifecycle', async () => {
            const calls: string[] = []
            const session = createSession({
                active: false,
                metadata: {
                    path: '/tmp/project',
                    host: 'localhost',
                    flavor: 'cursor',
                    lifecycleState: 'idle'
                }
            })
            const { app } = createApp(session, {
                archiveSession: async (sessionId: string) => { calls.push(sessionId) }
            })

            const response = await app.request('/api/sessions/session-1/archive', { method: 'POST' })

            expect(response.status).toBe(200)
            expect(await response.json()).toEqual({ ok: true })
            expect(calls).toEqual(['session-1'])
        })

        it('returns 2xx and skips archiveSession when the row is already archived (idempotent)', async () => {
            let called = false
            const session = createSession({
                active: false,
                metadata: {
                    path: '/tmp/project',
                    host: 'localhost',
                    flavor: 'codex',
                    lifecycleState: 'archived',
                    archivedBy: 'cli',
                    archiveReason: 'User terminated'
                }
            })
            const { app } = createApp(session, {
                archiveSession: async () => { called = true }
            })

            const response = await app.request('/api/sessions/session-1/archive', { method: 'POST' })

            expect(response.status).toBe(200)
            expect(await response.json()).toEqual({ ok: true, alreadyArchived: true })
            expect(called).toBe(false)
        })

        it('returns 2xx when the active session\'s CLI is gone — engine.archiveSession swallows the missing-RPC error', async () => {
            // Pre-fix this returned 500 because rpcGateway.killSession threw
            // 'RPC handler not registered'. Post-fix the engine narrows on
            // RpcTargetMissingError and still flips lifecycle to archived.
            const session = createSession({ active: true })
            const { app } = createApp(session, {
                archiveSession: async () => {
                    // Simulates the post-fix behavior: engine catches the
                    // RpcTargetMissingError, calls markSessionArchivedFromHub,
                    // and returns normally.
                }
            })

            const response = await app.request('/api/sessions/session-1/archive', { method: 'POST' })

            expect(response.status).toBe(200)
            expect(await response.json()).toEqual({ ok: true })
        })

        it('still surfaces a 5xx for non-RPC errors (e.g. DB write failure)', async () => {
            const session = createSession({ active: true })
            const { app } = createApp(session, {
                archiveSession: async () => {
                    throw new Error('DB write failed')
                }
            })

            const response = await app.request('/api/sessions/session-1/archive', { method: 'POST' })
            expect(response.status).toBe(500)
        })

        it('returns 404 when the session id is unknown', async () => {
            const session = createSession()
            const { app } = createApp(session, { sessionExists: false })

            const response = await app.request('/api/sessions/missing-id/archive', { method: 'POST' })

            expect(response.status).toBe(404)
            expect(await response.json()).toEqual({ error: 'Session not found', code: 'session_not_found' })
        })

        it('returns 409 for an inactive non-archived row whose lifecycle is not running', async () => {
            let called = false
            const session = createSession({ active: false })
            const { app } = createApp(session, {
                archiveSession: async () => { called = true }
            })

            const response = await app.request('/api/sessions/session-1/archive', { method: 'POST' })

            expect(response.status).toBe(409)
            expect(await response.json()).toEqual({ error: 'Session is inactive' })
            expect(called).toBe(false)
        })

        it('returns 2xx for an inactive split-brain row still marked lifecycleState=running', async () => {
            const calls: string[] = []
            const session = createSession({
                active: false,
                metadata: {
                    path: '/tmp/project',
                    host: 'localhost',
                    flavor: 'codex',
                    lifecycleState: 'running'
                }
            })
            const { app } = createApp(session, {
                archiveSession: async (sessionId: string) => { calls.push(sessionId) }
            })

            const response = await app.request('/api/sessions/session-1/archive', { method: 'POST' })

            expect(response.status).toBe(200)
            expect(await response.json()).toEqual({ ok: true })
            expect(calls).toEqual(['session-1'])
        })
    })

    it('dispatches an archived source fork to the engine without requiring an active CLI', async () => {
        const source = createSession({ active: false, metadata: { path: '/work', host: 'test', flavor: 'codex', lifecycleState: 'archived' } })
        const calls: unknown[][] = []
        const { app } = createApp(source, { forkConversation: async (...args) => {
            calls.push(args)
            return { type: 'success', sessionId: 'new-child' }
        } })
        const response = await app.request('/api/sessions/session-1/fork', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messageLocalId: 'boundary' })
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ sessionId: 'new-child' })
        expect(calls[0]?.[0]).toBe('session-1')
        expect(calls[0]?.[2]).toBe('boundary')
    })

    it('validates portable branch options and passes the authenticated namespace', async () => {
        let calls = 0
        const { app } = createApp(createSession({ active: false }), {
            branchConversation: async (id, namespace, options) => {
                calls++
                expect([id, namespace, options.agent, options.boundary]).toEqual(['session-1', 'default', 'codex', 'after'])
                return { type: 'success', sessionId: 'branch-child', warning: 'Inspect uncertain launch' }
            }
        })
        const options = { requestId: 'b428e5be-dc54-4edc-9903-59250c1b5c31', messageLocalId: 'turn-2',
            agent: 'codex', boundary: 'after', instruction: 'Try again' }
        const post = (body: unknown) => app.request('/api/sessions/session-1/branch', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
        })
        expect((await post({ ...options, agent: 'arbitrary-executable' })).status).toBe(400)
        expect((await post({ ...options, requestId: 'invalid' })).status).toBe(400)
        expect((await post({ ...options, instruction: '  ' })).status).toBe(400)
        expect((await post({ ...options, nativeSessionId: 'do-not-reuse' })).status).toBe(400)
        const response = await post(options)
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ sessionId: 'branch-child', warning: 'Inspect uncertain launch' })
        expect(calls).toBe(1)
    })

    it('forks via POST /sessions/:id/fork and returns the child session id', async () => {
        const calls: Array<{ sessionId: string; namespace: string; messageLocalId?: string }> = []
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'codex',
                capabilities: { conversationHistory: { forkCurrent: true } }
            }
        })
        const { app } = createApp(session, {
            forkConversation: async (sessionId, namespace, messageLocalId) => {
                calls.push({ sessionId, namespace, messageLocalId })
                return { type: 'success', sessionId: 'forked-child' }
            }
        })

        const response = await app.request('/api/sessions/session-1/fork', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({})
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ sessionId: 'forked-child' })
        expect(calls).toEqual([{ sessionId: 'session-1', namespace: 'default', messageLocalId: undefined }])
    })

    it('answers fork previews via POST /sessions/:id/fork-preview', async () => {
        const calls: Array<{ sessionId: string; namespace: string; intent: string; messageLocalId?: string }> = []
        const session = createSession({
            metadata: {
                path: '/tmp/project', host: 'localhost', flavor: 'codex',
                capabilities: { conversationHistory: { forkCurrent: true } }
            }
        })
        const preview = {
            mode: 'current' as const,
            boundary: { v: 1 as const, mode: 'current' as const, epoch: 3, tailSeq: 7 },
            keptTail: [{ id: 'm1', seq: 7, localId: 'u2', content: {}, createdAt: 1, invokedAt: 1 }],
            excluded: [],
            counts: { kept: 1, excluded: 0 }
        }
        const { app } = createApp(session, {
            forkPreview: async (sessionId, namespace, intent, messageLocalId) => {
                calls.push({ sessionId, namespace, intent, messageLocalId })
                return { type: 'success', preview }
            }
        })

        const response = await app.request('/api/sessions/session-1/fork-preview', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ intent: 'current' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual(preview)
        expect(calls).toEqual([{ sessionId: 'session-1', namespace: 'default', intent: 'current', messageLocalId: undefined }])
    })

    it('returns 409 with the guard message when the preview is refused', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'codex', capabilities: {} }
        })
        const { app } = createApp(session, {
            forkPreview: async () => ({ type: 'error', message: 'Session is busy' })
        })
        const response = await app.request('/api/sessions/session-1/fork-preview', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ intent: 'current' })
        })
        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({ error: 'Session is busy' })

        const { app: app503 } = createApp(session, {
            forkPreview: async () => ({ type: 'error', message: 'Runner timed out', code: 'engine_unresponsive' }),
            forkConversation: async () => ({ type: 'error', message: 'Runner offline', code: 'rpc_target_missing' }),
        })
        const resPreview503 = await app503.request('/api/sessions/session-1/fork-preview', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ intent: 'current' })
        })
        expect(resPreview503.status).toBe(503)
        expect(await resPreview503.json()).toEqual({ error: 'Runner timed out', code: 'engine_unresponsive' })

        const resFork503 = await app503.request('/api/sessions/session-1/fork', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ latestCompleted: true })
        })
        expect(resFork503.status).toBe(503)
        expect(await resFork503.json()).toEqual({ error: 'Runner offline', code: 'rpc_target_missing' })
    })

    it('rejects fork previews with an invalid body', async () => {
        const { app } = createApp(createSession())
        const response = await app.request('/api/sessions/session-1/fork-preview', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ intent: 'message' })
        })
        expect(response.status).toBe(400)
    })

    it('passes the confirm boundary to the engine and returns boundary_moved as a coded 409', async () => {
        const calls: unknown[][] = []
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'codex', capabilities: { conversationHistory: { forkCurrent: true } } }
        })
        const boundary = { v: 1, mode: 'current', epoch: 3, tailSeq: 7 }
        const { app } = createApp(session, {
            forkConversation: async (...args) => {
                calls.push(args)
                return { type: 'error', message: 'New conversation rows appeared since the preview', code: 'boundary_moved' }
            }
        })
        const response = await app.request('/api/sessions/session-1/fork', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ boundary })
        })
        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
            error: 'New conversation rows appeared since the preview',
            code: 'boundary_moved'
        })
        expect(calls[0]?.[4]).toEqual(boundary)
    })

    it('passes the rewind boundary to the engine and returns boundary_moved as a coded 409', async () => {
        const calls: unknown[][] = []
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'codex', capabilities: { conversationHistory: { rewindToMessage: true } } }
        })
        const boundary = { v: 1, mode: 'rewind', messageLocalId: 'u2', epoch: 3, tailSeq: 7, sourceActive: true }
        const { app } = createApp(session, {
            rewindConversation: async (...args) => {
                calls.push(args)
                return { type: 'error', message: 'New conversation rows appeared since the preview', code: 'boundary_moved' }
            }
        })
        const response = await app.request('/api/sessions/session-1/rewind', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messageLocalId: 'u2', boundary })
        })
        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
            error: 'New conversation rows appeared since the preview',
            code: 'boundary_moved',
            hydrateFailed: false
        })
        expect(calls[0]?.[3]).toEqual(boundary)
    })

    it('lets a rewind confirm with a boundary token reach the engine on an inactive source', async () => {
        const calls: unknown[][] = []
        const session = createSession({
            active: false,
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'codex', capabilities: { conversationHistory: { rewindToMessage: true } } }
        })
        const boundary = { v: 1, mode: 'rewind', messageLocalId: 'u2', epoch: 3, tailSeq: 7, sourceActive: true }
        const { app } = createApp(session, {
            rewindConversation: async (...args) => {
                calls.push(args)
                return { type: 'error', message: 'The source session stopped running since the preview', code: 'boundary_moved' }
            }
        })
        const response = await app.request('/api/sessions/session-1/rewind', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messageLocalId: 'u2', boundary })
        })
        // Every rewind token is minted on an active source, so an inactive
        // confirm is a moved boundary: the engine must re-check it instead of
        // the route short-circuiting with session_inactive.
        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
            error: 'The source session stopped running since the preview',
            code: 'boundary_moved',
            hydrateFailed: false
        })
        expect(calls[0]?.[3]).toEqual(boundary)
    })

    it('keeps the session_inactive 409 for a legacy rewind without a boundary token', async () => {
        const calls: unknown[][] = []
        const session = createSession({ active: false })
        const { app } = createApp(session, {
            rewindConversation: async (...args) => {
                calls.push(args)
                return { type: 'success' }
            }
        })
        const response = await app.request('/api/sessions/session-1/rewind', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messageLocalId: 'u2' })
        })
        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({ error: 'Session is inactive', code: 'session_inactive' })
        expect(calls).toEqual([])
    })

    it('rewinds via POST /sessions/:id/rewind', async () => {
        const calls: Array<{ sessionId: string; messageLocalId: string }> = []
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'codex',
                capabilities: { conversationHistory: { rewindToMessage: true } }
            }
        })
        const { app } = createApp(session, {
            rewindConversation: async (sessionId, _namespace, messageLocalId) => {
                calls.push({ sessionId, messageLocalId })
                return { type: 'success' }
            }
        })

        const response = await app.request('/api/sessions/session-1/rewind', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ messageLocalId: 'local-2' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ success: true })
        expect(calls).toEqual([{ sessionId: 'session-1', messageLocalId: 'local-2' }])
    })

    it('returns a structured ambiguous-boundary code for deterministic rewind rejection', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'codex',
                capabilities: { conversationHistory: { rewindToMessage: true } }
            }
        })
        const { app } = createApp(session, {
            rewindConversation: async () => ({
                type: 'error',
                message: 'Rewind is unavailable for this Codex history',
                code: 'ambiguous_native_boundary_fork_safe'
            })
        })

        const response = await app.request('/api/sessions/session-1/rewind', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ messageLocalId: 'local-2' })
        })

        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
            error: 'Rewind is unavailable for this Codex history',
            code: 'ambiguous_native_boundary_fork_safe',
            hydrateFailed: false
        })
    })

    it('rejects rewind without messageLocalId', async () => {
        const { app } = createApp(createSession())
        const response = await app.request('/api/sessions/session-1/rewind', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({})
        })
        expect(response.status).toBe(400)
    })

    it('honors optional limit on GET /sessions after sort', async () => {
        const sessions = [
            createSession({ id: 'older-active', active: true, updatedAt: 99, lastUserMessageAt: 10 }),
            createSession({ id: 'newer-active', active: true, updatedAt: 20, lastUserMessageAt: 20 }),
            createSession({ id: 'inactive', active: false, updatedAt: 30, lastUserMessageAt: 30 })
        ]
        const scheduledIds: string[][] = []
        const engine = {
            getSessionsByNamespace: () => sessions,
            getFutureScheduledMessageCounts: (ids: string[]) => {
                scheduledIds.push(ids)
                return new Map(ids.map((id) => [id, 0]))
            },
            getNextScheduledAtBySessionIds: (_ids: string[]) => new Map<string, number>(),
            getSessionTaskSummaries: () => new Map(),
            getPromptWait: () => undefined,
            getPrimaryAttachedJobsBySessionIds: () => new Map(),
            allocateAttachedJobVersion: () => Date.now(),
            resolveSessionAccess: () => ({ ok: false, reason: 'not-found' as const })
        } as unknown as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine as SyncEngine))

        const limited = await app.request('/api/sessions?limit=2')
        expect(limited.status).toBe(200)
        const limitedBody = await limited.json() as { sessions: Array<{ id: string }> }
        expect(limitedBody.sessions.map((s) => s.id)).toEqual(['inactive', 'newer-active'])
        expect(scheduledIds.at(-1)).toEqual(['inactive', 'newer-active'])

        const unlimited = await app.request('/api/sessions')
        expect(unlimited.status).toBe(200)
        const unlimitedBody = await unlimited.json() as { sessions: Array<{ id: string }> }
        expect(unlimitedBody.sessions).toHaveLength(3)
    })

    it('omits detail-only and empty-default fields for view=slim', async () => {
        const session = createSession({
            id: 'slim-session',
            model: 'gpt-5.4',
            modelReasoningEffort: 'medium',
            effort: 'high',
            // Non-default read state must survive slim (unread dot machinery).
            readState: { readRevision: 7, manualUnread: true, version: 3 },
            todos: [
                { content: 'one', status: 'completed', priority: 'medium', id: '1' },
                { content: 'two', status: 'in_progress', priority: 'medium', id: '2' }
            ],
            agentState: {
                controlledByUser: false,
                requests: {
                    'req-1': { tool: 'Bash', arguments: {}, createdAt: 5 }
                },
                completedRequests: {}
            },
            metadata: {
                berryMcpUrl: 'http://127.0.0.1:52999/mcp',
                lastModelError: {
                    eventId: 'evt-1',
                    kind: 'overloaded_error',
                    transient: true,
                    rawSnippet: 'x'.repeat(2048),
                    atTs: 123,
                    priorAssistantClaimsDone: true
                }
            } as never
        })
        const engine = {
            getSessionsByNamespace: () => [session],
            getFutureScheduledMessageCounts: () => new Map([['slim-session', 0]]),
            getNextScheduledAtBySessionIds: () => new Map([['slim-session', null]]),
            getSessionTaskSummaries: () => new Map(),
            getPromptWait: () => undefined,
            getPrimaryAttachedJobsBySessionIds: () => new Map(),
            allocateAttachedJobVersion: () => 111,
            resolveSessionAccess: () => ({ ok: false, reason: 'not-found' as const })
        } as unknown as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine as SyncEngine))

        const slim = await app.request('/api/sessions?view=slim')
        expect(slim.status).toBe(200)
        const slimRow = ((await slim.json()) as { sessions: Array<Record<string, unknown>> }).sessions[0]!

        // Identity, order key and SSE patch-gate watermarks always present.
        expect(slimRow.id).toBe('slim-session')
        expect(slimRow.updatedAt).toBe(1)
        expect(slimRow.createdAt).toBe(1)
        expect(slimRow.metadataVersion).toBe(1)
        expect(slimRow.agentStateVersion).toBe(1)
        expect(slimRow.todosUpdatedAt).toBe(0)

        // Referenced list state survives slim.
        expect(slimRow.active).toBe(true)
        expect(slimRow.readState).toEqual({ readRevision: 7, manualUnread: true, version: 3 })
        expect(slimRow.todoProgress).toEqual({ completed: 1, total: 2 })
        expect(slimRow.pendingRequests).toEqual([
            { id: 'req-1', kind: 'permission', tool: 'Bash', since: 5 }
        ])
        expect(slimRow.pendingRequestsCount).toBe(1)
        expect(slimRow.pendingRequestKinds).toEqual(['permission'])
        expect((slimRow.metadata as Record<string, unknown>).lastModelError).toEqual({
            eventId: 'evt-1',
            kind: 'overloaded_error',
            transient: true,
            bridgedForEventId: undefined,
            retriedAndFailed: undefined,
            supersededByUserTurn: undefined,
            bridgeable: undefined,
            acknowledgedAt: undefined
        })

        // Detail-only fields are absent.
        expect('model' in slimRow).toBe(false)
        expect('modelReasoningEffort' in slimRow).toBe(false)
        expect('effort' in slimRow).toBe(false)
        expect('activeAt' in slimRow).toBe(false)
        expect((slimRow.metadata as Record<string, unknown>).berryMcpUrl).toBeUndefined()
        expect(((slimRow.metadata as Record<string, unknown>).lastModelError as Record<string, unknown>)?.rawSnippet).toBeUndefined()

        // Empty-default fields are omitted rather than materialized.
        expect('thinking' in slimRow).toBe(false)
        expect('pinned' in slimRow).toBe(false)
        expect('globalPinned' in slimRow).toBe(false)
        expect('derivedToolWork' in slimRow).toBe(false)
        expect('backgroundTaskCount' in slimRow).toBe(false)
        expect('futureScheduledMessageCount' in slimRow).toBe(false)
        expect('nextScheduledAt' in slimRow).toBe(false)
        expect('activeTaskCount' in slimRow).toBe(false)
        expect('nextTaskRunAt' in slimRow).toBe(false)
        expect('attachedJob' in slimRow).toBe(false)
        // A non-zero allocated job watermark survives even without a job —
        // REST must not reset the client's SSE patch gate to 0.
        expect(slimRow.attachedJobUpdatedAt).toBe(111)

        // Default (no view) keeps the full shape for existing clients.
        const full = await app.request('/api/sessions')
        expect(full.status).toBe(200)
        const fullRow = ((await full.json()) as { sessions: Array<Record<string, unknown>> }).sessions[0]!
        expect(fullRow.model).toBe('gpt-5.4')
        expect(fullRow.effort).toBe('high')
        expect(fullRow.activeAt).toBe(1)
        expect(fullRow.backgroundTaskCount).toBe(0)
        expect(fullRow.futureScheduledMessageCount).toBe(0)
        expect(fullRow.nextScheduledAt).toBeNull()
        expect(fullRow.activeTaskCount).toBe(0)
        expect(fullRow.nextTaskRunAt).toBeNull()
        expect(fullRow.attachedJob).toBeNull()
        expect(fullRow.attachedJobUpdatedAt).toBe(111)
        expect((fullRow.metadata as Record<string, unknown>).berryMcpUrl).toBe('http://127.0.0.1:52999/mcp')
    })

    it('keeps non-zero scheduled extras and default read state omission in slim rows', async () => {
        const session = createSession({ id: 'sched-session' })
        const engine = {
            getSessionsByNamespace: () => [session],
            getFutureScheduledMessageCounts: () => new Map([['sched-session', 2]]),
            getNextScheduledAtBySessionIds: () => new Map([['sched-session', 1700000000000]]),
            getSessionTaskSummaries: () => new Map([['sched-session', { activeTaskCount: 2, nextTaskRunAt: 1700000000001 }]]),
            getPromptWait: () => undefined,
            getPrimaryAttachedJobsBySessionIds: () => new Map(),
            allocateAttachedJobVersion: () => 0,
            resolveSessionAccess: () => ({ ok: false, reason: 'not-found' as const })
        } as unknown as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine as SyncEngine))

        const slim = await app.request('/api/sessions?view=slim')
        expect(slim.status).toBe(200)
        const slimRow = ((await slim.json()) as { sessions: Array<Record<string, unknown>> }).sessions[0]!
        expect(slimRow.futureScheduledMessageCount).toBe(2)
        expect(slimRow.nextScheduledAt).toBe(1700000000000)
        // The task counts ride along the same way.
        expect(slimRow.activeTaskCount).toBe(2)
        expect(slimRow.nextTaskRunAt).toBe(1700000000001)
        // No read state on the session → key omitted entirely (readers treat
        // absent as EMPTY_READ_STATE).
        expect('readState' in slimRow).toBe(false)
        // Zero allocated job watermark collapses to the omitted default.
        expect('attachedJobUpdatedAt' in slimRow).toBe(false)
    })

    it('carries each session\'s task summary in the list and in search results', async () => {
        const withTasks = createSession({ id: 'with-tasks', createdAt: 10 })
        const withoutTasks = createSession({ id: 'without-tasks', createdAt: 20 })
        const summaries = new Map([[withTasks.id, { activeTaskCount: 2, nextTaskRunAt: 1_700_000_000_000 }]])
        const asked: string[][] = []
        const engine = {
            getSessionsByNamespace: () => [withTasks, withoutTasks],
            getFutureScheduledMessageCounts: (ids: string[]) => new Map(ids.map((id) => [id, 0])),
            getNextScheduledAtBySessionIds: () => new Map(),
            getSessionTaskSummaries: (ids: string[]) => {
                asked.push(ids)
                return summaries
            },
            getPromptWait: () => undefined,
            getPrimaryAttachedJobsBySessionIds: () => new Map(),
            allocateAttachedJobVersion: () => Date.now(),
            searchSessionContent: () => [{
                sessionId: withTasks.id,
                messageId: 'message-1',
                role: 'user' as const,
                seq: 3,
                createdAt: 123,
                snippet: 'context needle',
                truncated: false
            }],
            hasPotentiallyIncompleteSessionContent: () => false,
            resolveSessionAccess: () => ({ ok: false, reason: 'not-found' as const })
        } as unknown as Partial<SyncEngine>
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine as SyncEngine))

        const list = await (await app.request('/api/sessions')).json() as { sessions: Array<Record<string, unknown>> }
        expect([...list.sessions].sort((a, b) => String(a.id).localeCompare(String(b.id)))
            .map((session) => [session.id, session.activeTaskCount, session.nextTaskRunAt])).toEqual([
            ['with-tasks', 2, 1_700_000_000_000],
            ['without-tasks', 0, null]
        ])
        expect(asked.at(-1)?.sort()).toEqual(['with-tasks', 'without-tasks'])

        const search = await app.request('/api/sessions/content-search?query=needle')
        const body = await search.json() as { results: Array<{ session: Record<string, unknown> }> }
        expect(body.results[0].session).toMatchObject({ id: withTasks.id, activeTaskCount: 2, nextTaskRunAt: 1_700_000_000_000 })
        expect(asked.at(-1)).toEqual([withTasks.id])
    })

    it('searches message content only through the explicit content endpoint', async () => {
        const session = createSession({ id: 'content-session' })
        const engine = {
            getSessionsByNamespace: () => [session],
            getFutureScheduledMessageCounts: (ids: string[]) => new Map(ids.map((id) => [id, 0])),
            getNextScheduledAtBySessionIds: (ids: string[]) => new Map(ids.map((id) => [id, null])),
            getSessionTaskSummaries: () => new Map(),
            getPromptWait: () => undefined,
            getPrimaryAttachedJobsBySessionIds: () => new Map(),
            allocateAttachedJobVersion: () => Date.now(),
            hasPotentiallyIncompleteSessionContent: (namespace: string, query: string, sessionIds?: readonly string[]) => {
                expect(namespace).toBe('default')
                expect(query).toBe('needle')
                expect(sessionIds).toEqual([session.id])
                return true
            },
            searchSessionContent: (query: string, namespace: string, limit: number, sessionIds?: readonly string[]) => {
                expect(query).toBe('needle')
                expect(namespace).toBe('default')
                expect(limit).toBe(7)
                expect(sessionIds).toEqual([session.id])
                return [{
                    sessionId: session.id,
                    messageId: 'message-1',
                    role: 'assistant' as const,
                    seq: 3,
                    createdAt: 123,
                    snippet: 'context needle',
                    truncated: true
                }]
            }
        } as unknown as Partial<SyncEngine>
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/sessions/content-search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                query: 'needle',
                limit: 7,
                sessionIds: [session.id, 'unknown-session', session.id]
            })
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            hasPotentiallyIncompleteResults: true,
            results: [{
                session: expect.objectContaining({ id: session.id }),
                match: {
                    messageId: 'message-1',
                    role: 'assistant',
                    seq: 3,
                    createdAt: 123,
                    snippet: 'context needle',
                    truncated: true
                }
            }]
        })
    })

    it('allows scoped content-search requests with more than 500 session IDs', async () => {
        const sessions = Array.from({ length: 501 }, (_, index) => createSession({ id: `session-${index}` }))
        let receivedSessionIds: readonly string[] | undefined
        const engine = {
            getSessionsByNamespace: () => sessions,
            getFutureScheduledMessageCounts: (ids: string[]) => new Map(ids.map((id) => [id, 0])),
            getNextScheduledAtBySessionIds: (ids: string[]) => new Map(ids.map((id) => [id, null])),
            getSessionTaskSummaries: () => new Map(),
            getPromptWait: () => undefined,
            getPrimaryAttachedJobsBySessionIds: () => new Map(),
            allocateAttachedJobVersion: () => Date.now(),
            hasPotentiallyIncompleteSessionContent: () => false,
            searchSessionContent: (_query: string, _namespace: string, _limit: number, sessionIds?: readonly string[]) => {
                receivedSessionIds = sessionIds
                return []
            }
        } as unknown as Partial<SyncEngine>
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/sessions/content-search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                query: 'needle',
                sessionIds: Array.from({ length: 501 }, (_, index) => `session-${index}`)
            })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ results: [], hasPotentiallyIncompleteResults: false })
        expect(receivedSessionIds).toEqual(sessions.map((session) => session.id))
    })

    it('rejects an oversized content-search body before JSON parsing', async () => {
        const engine = {
            getSessionsByNamespace: () => [],
            getFutureScheduledMessageCounts: () => new Map(),
            getNextScheduledAtBySessionIds: () => new Map(),
            getSessionTaskSummaries: () => new Map(),
            getPromptWait: () => undefined,
            searchSessionContent: () => []
        } as unknown as Partial<SyncEngine>
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/sessions/content-search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: 'x'.repeat(300 * 1024)
        })

        expect(response.status).toBe(413)
        expect(await response.json()).toEqual({ error: 'Content search request too large' })
    })

    it('rejects overlong content-search queries consistently across endpoints', async () => {
        const session = createSession({ id: 'overlong-content-query-session' })
        const engine = {
            getSessionsByNamespace: () => [session],
            resolveSessionAccess: () => ({ ok: true as const, sessionId: session.id, session }),
            searchSessionContent: () => {
                throw new Error('must reject before searching')
            },
            searchSessionContentMatches: () => {
                throw new Error('must reject before searching')
            },
            getFutureScheduledMessageCounts: () => new Map(),
            getNextScheduledAtBySessionIds: () => new Map(),
            getSessionTaskSummaries: () => new Map(),
            getPromptWait: () => undefined
        } as unknown as Partial<SyncEngine>
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine as SyncEngine))

        const query = 'x'.repeat(201)
        const expected = { error: 'Content search query too long' }
        const postResponse = await app.request('/api/sessions/content-search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query })
        })
        const getResponse = await app.request(`/api/sessions/content-search?query=${query}`)
        const sessionResponse = await app.request(
            `/api/sessions/${session.id}/content-search?query=${query}`
        )

        expect(postResponse.status).toBe(400)
        expect(await postResponse.json()).toEqual(expected)
        expect(getResponse.status).toBe(400)
        expect(await getResponse.json()).toEqual(expected)
        expect(sessionResponse.status).toBe(400)
        expect(await sessionResponse.json()).toEqual(expected)
    })

    it('lists all content matches for an opened session without exposing its session id', async () => {
        const session = createSession({ id: 'content-session-matches' })
        const engine = {
            resolveSessionAccess: (sessionId: string, namespace: string) => {
                expect(sessionId).toBe(session.id)
                expect(namespace).toBe('default')
                return { ok: true as const, sessionId, session }
            },
            searchSessionContentMatches: (query: string, namespace: string, sessionId: string, limit: number) => {
                expect(query).toBe('needle')
                expect(namespace).toBe('default')
                expect(sessionId).toBe(session.id)
                expect(limit).toBe(12)
                return {
                    total: 2,
                    matches: [
                        {
                            sessionId,
                            messageId: 'message-new',
                            role: 'assistant' as const,
                            seq: 8,
                            createdAt: 456,
                            snippet: 'new needle',
                            truncated: false
                        },
                        {
                            sessionId,
                            messageId: 'message-old',
                            role: 'user' as const,
                            seq: 3,
                            createdAt: 123,
                            snippet: 'old needle',
                            truncated: false
                        }
                    ],
                    hasPotentiallyIncompleteResults: false
                }
            }
        } as unknown as Partial<SyncEngine>
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine as SyncEngine))

        const response = await app.request(`/api/sessions/${session.id}/content-search?query=needle&limit=12`)
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            matches: [
                {
                    messageId: 'message-new',
                    role: 'assistant',
                    seq: 8,
                    createdAt: 456,
                    snippet: 'new needle',
                    truncated: false
                },
                {
                    messageId: 'message-old',
                    role: 'user',
                    seq: 3,
                    createdAt: 123,
                    snippet: 'old needle',
                    truncated: false
                }
            ],
            total: 2,
            hasPotentiallyIncompleteResults: false
        })
    })

    it('order=updatedAt truncates newest-first including inactive peers', async () => {
        const sessions = [
            createSession({ id: 'old-active', active: true, updatedAt: 10 }),
            createSession({ id: 'new-inactive', active: false, updatedAt: 50 }),
            createSession({ id: 'mid-active', active: true, updatedAt: 20 })
        ]
        const engine = {
            getSessionsByNamespace: () => sessions,
            getFutureScheduledMessageCounts: (ids: string[]) => new Map(ids.map((id) => [id, 0])),
            getNextScheduledAtBySessionIds: (_ids: string[]) => new Map<string, number>(),
            getSessionTaskSummaries: () => new Map(),
            getPromptWait: () => undefined,
            getPrimaryAttachedJobsBySessionIds: () => new Map(),
            allocateAttachedJobVersion: () => Date.now(),
            resolveSessionAccess: () => ({ ok: false, reason: 'not-found' as const })
        } as unknown as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/sessions?limit=1&order=updatedAt')
        expect(response.status).toBe(200)
        const body = await response.json() as { sessions: Array<{ id: string }> }
        expect(body.sessions.map((s) => s.id)).toEqual(['new-inactive'])
    })

    describe('POST /sessions/:id/model-error/acknowledge', () => {
        it('forwards eventId to the engine when body is valid', async () => {
            const calls: Array<[string, string]> = []
            const { app } = createApp(createSession(), {
                acknowledgeModelError: async (sessionId, eventId) => {
                    calls.push([sessionId, eventId])
                }
            })

            const response = await app.request('/api/sessions/session-1/model-error/acknowledge', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ eventId: 'evt-ack-1' })
            })

            expect(response.status).toBe(200)
            expect(await response.json()).toEqual({ ok: true })
            expect(calls).toEqual([['session-1', 'evt-ack-1']])
        })

        it('returns 400 when eventId is missing', async () => {
            let called = false
            const { app } = createApp(createSession(), {
                acknowledgeModelError: async () => { called = true }
            })

            const response = await app.request('/api/sessions/session-1/model-error/acknowledge', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({})
            })

            expect(response.status).toBe(400)
            expect(called).toBe(false)
        })

        it('returns 409 when the displayed error no longer matches', async () => {
            const { app } = createApp(createSession(), {
                acknowledgeModelError: async () => {
                    throw new Error('Model error changed; refresh before acknowledging.')
                }
            })

            const response = await app.request('/api/sessions/session-1/model-error/acknowledge', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ eventId: 'evt-stale' })
            })

            expect(response.status).toBe(409)
            expect(await response.json()).toEqual({
                error: 'Model error changed; refresh before acknowledging.'
            })
        })
    })

    describe('POST /sessions/:id/model-error/bridge', () => {
        it('returns 409 session_inactive when the session is not active', async () => {
            const { app } = createApp(createSession({
                active: false,
                metadata: { path: '/tmp/project', host: 'localhost', flavor: 'cursor' }
            }))

            const response = await app.request('/api/sessions/session-1/model-error/bridge', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ eventId: 'evt-1' })
            })

            expect(response.status).toBe(409)
            expect(await response.json()).toEqual({
                error: 'Session is inactive',
                code: 'session_inactive'
            })
        })

        it('returns 400 when eventId is missing', async () => {
            const { app } = createApp(createSession({
                metadata: { path: '/tmp/project', host: 'localhost', flavor: 'cursor' }
            }))

            const response = await app.request('/api/sessions/session-1/model-error/bridge', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({})
            })

            expect(response.status).toBe(400)
        })
    })

    describe('POST /sessions/:id/model-error/auto-bridge-setting', () => {
        it('rejects non-default namespaces with 403 and does not apply config', async () => {
            const { app, applySessionConfigCalls } = createApp(createSession({
                metadata: { path: '/tmp/project', host: 'localhost', flavor: 'cursor' }
            }), { namespace: 'tenant-a' })

            const response = await app.request('/api/sessions/session-1/model-error/auto-bridge-setting', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ enabled: true })
            })

            expect(response.status).toBe(403)
            expect(await response.json()).toEqual({
                error: 'Model error auto-bridge is only available to the hub owner'
            })
            expect(applySessionConfigCalls).toEqual([])
        })

        it('applies the setting for the default namespace', async () => {
            const { app, applySessionConfigCalls } = createApp(createSession({
                metadata: { path: '/tmp/project', host: 'localhost', flavor: 'cursor' }
            }))

            const response = await app.request('/api/sessions/session-1/model-error/auto-bridge-setting', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ enabled: true })
            })

            expect(response.status).toBe(200)
            expect(await response.json()).toEqual({ ok: true })
            expect(applySessionConfigCalls).toEqual([
                ['session-1', { autoBridgeTransientModelErrors: true }]
            ])
        })
    })

    it('active=true filters inactive sessions before limit truncation', async () => {
        const sessions = [
            createSession({ id: 'old-active', active: true, updatedAt: 10 }),
            createSession({ id: 'new-inactive', active: false, updatedAt: 50 }),
            createSession({ id: 'mid-active', active: true, updatedAt: 20 })
        ]
        const engine = {
            getSessionsByNamespace: () => sessions,
            getFutureScheduledMessageCounts: (ids: string[]) => new Map(ids.map((id) => [id, 0])),
            getNextScheduledAtBySessionIds: (_ids: string[]) => new Map<string, number>(),
            getSessionTaskSummaries: () => new Map(),
            getPromptWait: () => undefined,
            getPrimaryAttachedJobsBySessionIds: () => new Map(),
            allocateAttachedJobVersion: () => Date.now(),
            resolveSessionAccess: () => ({ ok: false, reason: 'not-found' as const })
        } as unknown as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/sessions?limit=1&order=updatedAt&active=true')
        expect(response.status).toBe(200)
        const body = await response.json() as { sessions: Array<{ id: string }> }
        expect(body.sessions.map((s) => s.id)).toEqual(['mid-active'])
    })

    it('allocates attachedJob watermark before reading jobs (SSE race)', async () => {
        const session = createSession({ id: 'session-watermark' })
        const callOrder: string[] = []
        let watermark = 0
        const runningJob = {
            key: 'beets',
            label: 'beets',
            status: 'running' as const,
            remaining: 3,
            heartbeatAt: 1,
            startedAt: 1,
            updatedAt: 1
        }
        let primary: typeof runningJob | null = runningJob
        const engine = {
            getSessionsByNamespace: () => [session],
            getFutureScheduledMessageCounts: (ids: string[]) => new Map(ids.map((id) => [id, 0])),
            getNextScheduledAtBySessionIds: (_ids: string[]) => new Map<string, number>(),
            getSessionTaskSummaries: () => new Map(),
            getPromptWait: () => undefined,
            allocateAttachedJobVersion: (id: string) => {
                expect(id).toBe(session.id)
                callOrder.push('allocate')
                watermark += 1
                return watermark
            },
            getPrimaryAttachedJobsBySessionIds: (ids: string[]) => {
                callOrder.push('read')
                // Concurrent terminal mutation in the old read→allocate gap:
                // SSE would allocate the next watermark with the cleared job.
                primary = null
                watermark += 1
                return new Map(ids.map((id) => [id, primary]))
            },
            resolveSessionAccess: () => ({ ok: true as const, sessionId: session.id, session })
        } as unknown as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/sessions')
        expect(response.status).toBe(200)
        expect(callOrder).toEqual(['allocate', 'read'])
        const body = await response.json() as {
            sessions: Array<{ id: string; attachedJob: unknown; attachedJobUpdatedAt: number }>
        }
        const row = body.sessions.find((s) => s.id === session.id)
        expect(row?.attachedJobUpdatedAt).toBe(1)
        // Snapshot watermark must stay behind the concurrent SSE emit so useSSE applies it.
        expect(row?.attachedJobUpdatedAt).toBeLessThan(watermark)
    })

})

/**
 * `?jobStates=true` — the list's own verdict (2026-12-11 audit, A).
 *
 * Three clients derived "busy" from the raw projection, each with its own
 * window and its own clock; the fix is that the *list* asks the hub, exactly
 * like `GET /sessions/:id/jobs` already answered. The switch is the two-phase
 * release: a request that does not pass it must receive the bytes it always
 * received, because `attachedJob` is parsed strictly downstream and a new key
 * in the wrong place makes a shipped client drop the row's meter silently.
 */
describe('list job verdict opt-in', () => {
    const STALE_AFTER = 15 * 60 * 1000

    /**
     * A JSON body with the two gated keys removed, re-serialized through the
     * same parse/stringify on both sides so the comparison is about keys,
     * their order and their values — not about formatting.
     */
    function stripVerdictKeys(body: string): string {
        return JSON.stringify(JSON.parse(body), (key, value) =>
            key === 'attachedJobState' || key === 'attachedJobLiveUntil' ? undefined : value)
    }

    type TestJob = {
        key: string
        label: string
        status: 'running'
        heartbeatAt: number
        startedAt: number
        updatedAt: number
    }

    function build() {
        const now = Date.now()
        const sessions = [
            createSession({ id: 'live', createdAt: 3 }),
            createSession({ id: 'zombie', createdAt: 2 }),
            createSession({ id: 'idle', createdAt: 1 }),
        ]
        const jobs = new Map<string, TestJob>([
            ['live', { key: 'beets', label: 'beets import', status: 'running', heartbeatAt: now - 60_000, startedAt: now - 3 * 60 * 60_000, updatedAt: now - 60_000 }],
            ['zombie', { key: 'rip', label: 'rip', status: 'running', heartbeatAt: now - 16 * 60_000, startedAt: now - 3 * 60 * 60_000, updatedAt: now - 16 * 60_000 }],
        ])
        // Everything the list is allowed to touch, counted: the verdict must ride
        // the projection the row already carries, not add a lookup per session.
        const calls = { batch: 0, single: 0, live: 0, list: 0 }
        const engine = {
            getSessionsByNamespace: () => sessions,
            getFutureScheduledMessageCounts: (ids: string[]) => new Map(ids.map((id) => [id, 0])),
            getNextScheduledAtBySessionIds: () => new Map<string, number>(),
            getSessionTaskSummaries: () => new Map(),
            getPromptWait: () => undefined,
            allocateAttachedJobVersion: () => 7,
            getPrimaryAttachedJobsBySessionIds: (ids: string[]) => {
                calls.batch += 1
                return new Map(ids.flatMap((id) => {
                    const job = jobs.get(id)
                    return job ? [[id, job] as const] : []
                }))
            },
            resolveAttachedJobSessionId: (id: string) => id,
            getPrimaryAttachedJob: (id: string) => {
                calls.single += 1
                return jobs.get(id) ?? null
            },
            getPrimaryLiveAttachedJob: () => {
                calls.live += 1
                return null
            },
            listSessionJobs: () => {
                calls.list += 1
                return []
            },
            searchSessionContent: () => [{
                sessionId: 'live',
                messageId: 'message-1',
                role: 'user' as const,
                seq: 3,
                createdAt: 123,
                snippet: 'needle',
                truncated: false
            }],
            hasPotentiallyIncompleteSessionContent: () => false,
            resolveSessionAccess: (sessionId: string) => {
                const session = sessions.find((candidate) => candidate.id === sessionId)
                return session
                    ? { ok: true as const, sessionId, session }
                    : { ok: false as const, reason: 'not-found' as const }
            }
        } as unknown as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine as SyncEngine))
        return { app, calls, jobs, now }
    }

    type Row = {
        id: string
        attachedJob?: unknown
        attachedJobState?: string
        attachedJobLiveUntil?: number | null
    }

    async function listRows(app: Hono<WebAppEnv>, query: string): Promise<{ rows: Row[]; serverTime?: number }> {
        const response = await app.request(`/api/sessions${query}`)
        expect(response.status).toBe(200)
        const body = await response.json() as { sessions: Row[]; serverTime?: number }
        return { rows: body.sessions, serverTime: body.serverTime }
    }

    it('adds nothing at all to a request that did not ask, for both projections', async () => {
        // Freeze the hub clock: the claim is not "deep-equal" but "the same
        // document plus two keys", so `serverTime` must not move between the
        // two reads either.
        const realNow = Date.now
        Date.now = () => 1_700_000_000_000
        try {
            const { app } = build()

            for (const query of ['', '?view=slim']) {
                const { rows } = await listRows(app, query)
                expect(rows).toHaveLength(3)
                for (const row of rows) {
                    expect('attachedJobState' in row).toBe(false)
                    expect('attachedJobLiveUntil' in row).toBe(false)
                }
            }

            // The opted-in answer and the plain one are the same bytes with
            // those two keys removed from each row — same keys, same order,
            // same values. That is what "a request that did not ask gets what it
            // got before" has to mean for a client that diffs or hashes a body,
            // and a deep-equal comparison would not catch a reordered key.
            const plainText = await (await app.request('/api/sessions')).text()
            const optedText = await (await app.request('/api/sessions?jobStates=true')).text()
            expect(plainText).not.toContain('attachedJobState')
            expect(plainText).not.toContain('attachedJobLiveUntil')
            expect(stripVerdictKeys(optedText)).toBe(stripVerdictKeys(plainText))

            // The opted-in rows differ from the plain ones by exactly those two
            // keys: nothing else about the projection moved for anyone.
            const plain = await listRows(app, '?view=slim')
            const opted = await listRows(app, '?view=slim&jobStates=true')
            const stripped = opted.rows.map((row) => {
                const { attachedJobState: _state, attachedJobLiveUntil: _until, ...rest } = row
                return rest
            })
            expect(stripped).toEqual(plain.rows)
        } finally {
            Date.now = realNow
        }
    })

    it('sends the same word /sessions/:id/jobs sends as primaryState', async () => {
        const { app } = build()
        const { rows } = await listRows(app, '?jobStates=true')

        for (const id of ['live', 'zombie', 'idle']) {
            const jobsResponse = await app.request(`/api/sessions/${id}/jobs`)
            expect(jobsResponse.status).toBe(200)
            const jobsBody = await jobsResponse.json() as { primaryState: string }
            expect(rows.find((row) => row.id === id)?.attachedJobState).toBe(jobsBody.primaryState)
        }
        expect(rows.find((row) => row.id === 'live')?.attachedJobState).toBe('live')
        expect(rows.find((row) => row.id === 'zombie')?.attachedJobState).toBe('stale')
        expect(rows.find((row) => row.id === 'idle')?.attachedJobState).toBe('none')
    })

    it('sends the instant a live verdict stops holding, on the response clock', async () => {
        const { app, jobs } = build()
        const { rows, serverTime } = await listRows(app, '?jobStates=true')
        expect(typeof serverTime).toBe('number')

        const live = rows.find((row) => row.id === 'live')
        expect(live?.attachedJobLiveUntil).toBe((jobs.get('live')!.heartbeatAt) + STALE_AFTER)
        expect(live?.attachedJobLiveUntil).toBeGreaterThan(serverTime!)
        // A record and an idle row have nothing to age.
        expect(rows.find((row) => row.id === 'zombie')?.attachedJobLiveUntil).toBeNull()
        expect(rows.find((row) => row.id === 'idle')?.attachedJobLiveUntil).toBeNull()
    })

    it('reads the jobs of a list once per request, never once per session', async () => {
        const { app, calls } = build()
        await listRows(app, '?jobStates=true')
        expect(calls.batch).toBe(1)
        expect(calls.single).toBe(0)
        expect(calls.live).toBe(0)
        expect(calls.list).toBe(0)
    })

    it('leaves content-search alone: no verdict, no clock, and the old switch changes nothing', async () => {
        const { app, calls } = build()

        // The switch never had a reader on this route (web's content-search
        // calls carry query/limit/sessionIds only, iOS has no content search,
        // Android asks `GET /sessions/:id/jobs`), so it was removed rather than
        // kept warm — and a request that still sends it is answered with the
        // route's one answer. Pinned here so a later "let's add it back" has to
        // delete this assertion first.
        const plain = await app.request('/api/sessions/content-search?query=needle')
        expect(plain.status).toBe(200)
        // Read the bytes once: the comparison below is between two bodies.
        const plainText = await plain.text()
        const plainBody = JSON.parse(plainText) as { results: Array<{ session: Row }>; serverTime?: number }
        expect(plainBody.results).toHaveLength(1)
        expect('attachedJobState' in plainBody.results[0]!.session).toBe(false)
        expect('attachedJobLiveUntil' in plainBody.results[0]!.session).toBe(false)
        expect('serverTime' in plainBody).toBe(false)

        const ignored = await app.request('/api/sessions/content-search?query=needle&jobStates=true')
        expect(ignored.status).toBe(200)
        expect(await ignored.text()).toBe(plainText)

        // Still one batched job read per search: the row's projection is what a
        // client derives its word from, never a per-session lookup.
        expect(calls.batch).toBe(2)
        expect(calls.single).toBe(0)
        expect(calls.live).toBe(0)
        expect(calls.list).toBe(0)
    })
})

// Aborting a session whose engine socket is gone or wedged used to escape as a
// bare 500 (RpcTargetMissingError / the socket.io ack deadline were never
// mapped). It must fail fast with typed delivery semantics instead.
describe('session abort delivery errors', () => {
    it('returns 503 rpc_target_missing when the engine socket is gone', async () => {
        const { app } = createApp(createSession(), {
            abortSession: async () => { throw new RpcTargetMissingError('session-1:abort', 'handler-not-registered') }
        })
        const res = await app.request('/api/sessions/session-1/abort', { method: 'POST' })
        expect(res.status).toBe(503)
        expect(await res.json()).toEqual({
            error: expect.stringContaining('not connected to the hub'),
            code: 'rpc_target_missing'
        })
    })

    it('returns 503 engine_unresponsive when the engine never acks the abort', async () => {
        const { app } = createApp(createSession(), {
            abortSession: async () => { throw new RpcTimeoutError('session-1:abort', 30_000) }
        })
        const res = await app.request('/api/sessions/session-1/abort', { method: 'POST' })
        expect(res.status).toBe(503)
        expect(await res.json()).toEqual({
            error: expect.stringContaining('did not acknowledge'),
            code: 'engine_unresponsive'
        })
    })

    it('returns ok when the abort is delivered', async () => {
        let aborted: string | undefined
        const { app } = createApp(createSession(), {
            abortSession: async (sessionId: string) => { aborted = sessionId }
        })
        const res = await app.request('/api/sessions/session-1/abort', { method: 'POST' })
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ ok: true })
        expect(aborted).toBe('session-1')
    })
})

// A stop for a session that an abort did not stop or cannot reach. Unlike
// abort it takes an offline session: the case it is for is one whose CLI
// socket is gone while the hub still shows it running.
describe('session force-stop', () => {
    const post = (app: ReturnType<typeof createApp>['app'], body?: string) => app.request('/api/sessions/session-1/force-stop', {
        method: 'POST',
        ...(body === undefined ? {} : { body, headers: { 'content-type': 'application/json' } })
    })

    it('takes a session that is offline and says which way the stop went', async () => {
        const calls: Array<[string, { kill: boolean }]> = []
        const { app } = createApp(createSession({ active: false }), {
            forceStopSession: async (sessionId: string, options: { kill: boolean }) => {
                calls.push([sessionId, options])
                return { outcome: 'killed', pausedTasks: 2 }
            }
        })
        const res = await post(app, JSON.stringify({ kill: true }))
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ ok: true, outcome: 'killed', pausedTasks: 2 })
        // The process is ended only on the caller's explicit word
        for (const body of [undefined, '{}', '{"kill":"yes"}', 'not json']) {
            expect(((await (await post(app, body)).json()) as { outcome: string }).outcome).toBe('killed')
        }
        expect(calls).toEqual(Array.from({ length: 5 }, (_, index) => ['session-1', { kill: index === 0 }]))
    })

    it('answers 404 for a session that is gone by the time of the stop, and 409 while an OpenCode rewind is unresolved', async () => {
        const gone = createApp(createSession(), {
            forceStopSession: async () => { throw new Error('Session not found') }
        })
        expect((await post(gone.app)).status).toBe(404)

        const rewind = createApp(createSession(), {
            forceStopSession: async () => { throw new Error(OPENCODE_REWIND_PENDING_MESSAGE) }
        })
        const res = await post(rewind.app)
        expect(res.status).toBe(409)
        expect(await res.json()).toEqual({ error: OPENCODE_REWIND_PENDING_MESSAGE, code: 'opencode_rewind_pending' })
    })

    it('lets any other failure of the stop surface as it is', async () => {
        const { app } = createApp(createSession(), {
            forceStopSession: async () => { throw new Error('disk is full') }
        })
        const res = await post(app)
        expect(res.status).toBe(500)
    })
})

// The same delivery semantics as abort apply to switch and file uploads: a
// dead or wedged engine socket must surface as 503, not a bare 500.
describe('session switch/upload delivery errors', () => {
    it('returns 503 rpc_target_missing when the engine socket is gone for switch', async () => {
        const { app } = createApp(createSession(), {
            switchSession: async () => { throw new RpcTargetMissingError('session-1:switch', 'handler-not-registered') }
        })
        const res = await app.request('/api/sessions/session-1/switch', { method: 'POST' })
        expect(res.status).toBe(503)
        expect(await res.json()).toEqual({
            error: expect.stringContaining('not connected to the hub'),
            code: 'rpc_target_missing'
        })
    })

    it('returns 503 engine_unresponsive when the engine never acks the switch', async () => {
        const { app } = createApp(createSession(), {
            switchSession: async () => { throw new RpcTimeoutError('session-1:switch', 30_000) }
        })
        const res = await app.request('/api/sessions/session-1/switch', { method: 'POST' })
        expect(res.status).toBe(503)
        expect(await res.json()).toEqual({
            error: expect.stringContaining('did not acknowledge'),
            code: 'engine_unresponsive'
        })
    })

    it('returns ok when the switch is delivered', async () => {
        let switched: string | undefined
        const { app } = createApp(createSession(), {
            switchSession: async (sessionId: string) => { switched = sessionId }
        })
        const res = await app.request('/api/sessions/session-1/switch', { method: 'POST' })
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ ok: true })
        expect(switched).toBe('session-1')
    })

    it('returns 503 rpc_target_missing when the engine socket is gone for upload', async () => {
        const { app } = createApp(createSession(), {
            uploadFile: async () => { throw new RpcTargetMissingError('session-1:upload', 'handler-not-registered') }
        })
        const res = await app.request('/api/sessions/session-1/upload', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ filename: 'a.txt', content: 'aGVsbG8=', mimeType: 'text/plain' })
        })
        expect(res.status).toBe(503)
        expect(await res.json()).toEqual({
            success: false,
            error: expect.stringContaining('not connected to the hub'),
            code: 'rpc_target_missing'
        })
    })

    it('returns 503 engine_unresponsive when the engine never acks an upload delete', async () => {
        const { app } = createApp(createSession(), {
            deleteUploadFile: async () => { throw new RpcTimeoutError('session-1:upload', 30_000) }
        })
        const res = await app.request('/api/sessions/session-1/upload/delete', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: '/tmp/a.txt' })
        })
        expect(res.status).toBe(503)
        expect(await res.json()).toEqual({
            success: false,
            error: expect.stringContaining('did not acknowledge'),
            code: 'engine_unresponsive'
        })
    })

    it('returns the engine result when the upload is delivered', async () => {
        const { app } = createApp(createSession())
        const res = await app.request('/api/sessions/session-1/upload', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ filename: 'a.txt', content: 'aGVsbG8=', mimeType: 'text/plain' })
        })
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ success: true })
    })
})

// Extends the #1921 error-typing family beyond abort: RPC delivery failures
// raised through rpcGateway (RpcTargetMissingError / RpcTimeoutError) and the
// typed error codes surfaced by syncEngine (rpc_target_missing /
// engine_unresponsive) must map onto honest statuses instead of collapsing
// into 500s across resume/reopen/clear/archive and the model-list RPCs.
describe('session RPC delivery error typing', () => {
    it.each([
        ['rpc_target_missing', 503, 'RPC handler not registered: machine-1:spawn-happy-session'],
        ['engine_unresponsive', 503, 'RPC timed out after 30s without an ack: machine-1:spawn-happy-session']
    ] as const)('maps %s resume results to %s', async (code, status, message) => {
        const { app } = createApp(createSession(), {
            resumeSession: async () => ({ type: 'error', message, code })
        })
        const response = await app.request('/api/sessions/session-1/resume', { method: 'POST' })
        expect(response.status).toBe(status)
        expect(await response.json()).toEqual({ error: message, code })
    })

    it.each([
        ['rpc_target_missing', 503, 'RPC handler not registered: machine-1:spawn-happy-session'],
        ['engine_unresponsive', 503, 'RPC timed out after 30s without an ack: machine-1:spawn-happy-session']
    ] as const)('maps %s reopen results to %s', async (code, status, message) => {
        const { app } = createApp(createSession(), {
            reopenSession: async () => ({ type: 'error', message, code })
        })
        const response = await app.request('/api/sessions/session-1/reopen', { method: 'POST' })
        expect(response.status).toBe(status)
        expect(await response.json()).toEqual({ error: message, code })
    })

    it('maps engine_unresponsive resume failures during clear to 503', async () => {
        const message = 'RPC timed out after 30s without an ack: machine-1:spawn-happy-session'
        const { app } = createApp(createSession({ active: false, metadata: {
            path: '/tmp/project', host: 'localhost', flavor: 'codex', capabilities: { concurrentClients: true }
        } }), {
            resumeSession: async () => ({ type: 'error', message, code: 'engine_unresponsive' })
        })
        const response = await app.request('/api/sessions/session-1/clear', { method: 'POST' })
        expect(response.status).toBe(503)
        expect(await response.json()).toEqual({ error: message, code: 'engine_unresponsive' })
    })

    it('returns 503 engine_unresponsive when the archive ack deadline blows', async () => {
        const { app } = createApp(createSession(), {
            archiveSession: async () => { throw new RpcTimeoutError('session-1:kill', 30_000) }
        })
        const response = await app.request('/api/sessions/session-1/archive', { method: 'POST' })
        expect(response.status).toBe(503)
        expect(await response.json()).toEqual({
            error: 'Session did not acknowledge the archive within 30s; it may be unresponsive.',
            code: 'engine_unresponsive'
        })
    })

    it.each([
        [503, 'rpc_target_missing', new RpcTargetMissingError('session-1:listCodexModels', 'handler-not-registered')],
        [503, 'engine_unresponsive', new RpcTimeoutError('session-1:listCodexModels', 120_000)]
    ] as const)('maps typed delivery failures from the session codex-models RPC to %s (%s)', async (status, code, error) => {
        const { app } = createApp(createSession(), {
            listCodexModelsForSession: async () => { throw error }
        })
        const response = await app.request('/api/sessions/session-1/codex-models')
        expect(response.status).toBe(status)
        expect(await response.json()).toEqual({ success: false, error: error.message, code })
    })

    it.each([
        [503, 'rpc_target_missing', new RpcTargetMissingError('session-1:listPiModels', 'handler-not-registered')],
        [503, 'engine_unresponsive', new RpcTimeoutError('session-1:listPiModels', 120_000)]
    ] as const)('maps typed delivery failures from the session pi-models RPC to %s (%s)', async (status, code, error) => {
        const { app } = createApp(createSession({ metadata: {
            path: '/tmp/project', host: 'localhost', flavor: 'pi'
        } }), {
            listPiModelsForSession: async () => { throw error }
        })
        const response = await app.request('/api/sessions/session-1/pi-models')
        expect(response.status).toBe(status)
        expect(await response.json()).toEqual({ success: false, error: error.message, code })
    })

})

describe('per-flavor model and effort config gates', () => {
    type ConfigOp = 'model' | 'modelReasoningEffort' | 'effort'
    type SessionState = 'remote' | 'local' | 'local-shared' | 'shared' | 'inactive'
    type Expected = { status: number; error?: string }

    const ROUTES: Record<ConfigOp, string> = {
        model: '/model',
        modelReasoningEffort: '/model-reasoning-effort',
        effort: '/effort'
    }
    const BODIES: Record<ConfigOp, Record<string, unknown>> = {
        model: { model: 'test-model' },
        modelReasoningEffort: { modelReasoningEffort: 'high' },
        effort: { effort: 'high' }
    }
    // This fork's flavors are in the lists too: Berry cannot change model, DSH and Hermes carry
    // their effort on the reasoning-effort wire, none of the four has the separate effort wire.
    const FLAVORS = [
        'agy', 'berry', 'claude', 'codex', 'dsh', 'copilot', 'cursor',
        'gemini', 'grok', 'hermes', 'kimi', 'opencode', 'pi', 'zcode', 'unknown', null
    ] as const
    const MODEL_CHANGE = new Set<string | null>([
        'agy', 'claude', 'codex', 'dsh', 'copilot', 'cursor', 'gemini', 'grok', 'hermes', 'kimi', 'opencode', 'pi', 'zcode', null
    ])
    const EFFORT = new Set<string | null>([
        'agy', 'claude', 'copilot', 'grok', 'kimi', 'pi', null
    ])
    const MRE = new Set<string | null>(['codex', 'opencode', 'dsh', 'hermes'])
    const MODEL_LOCAL_MESSAGES: Record<string, string> = {
        codex: 'Model selection can only be changed for remote Codex sessions',
        cursor: 'Model selection can only be changed for remote Cursor sessions',
        grok: 'Model selection can only be changed for remote Grok sessions'
    }

    function expected(flavor: string | null, op: ConfigOp, state: SessionState): Expected {
        if (state === 'inactive') return { status: 409, error: 'Session is inactive' }
        const local = state === 'local'
        if (op === 'model') {
            if (!MODEL_CHANGE.has(flavor)) return { status: 400, error: 'Model selection is not supported for this session' }
            const message = local ? MODEL_LOCAL_MESSAGES[flavor ?? ''] : undefined
            return message ? { status: 409, error: message } : { status: 200 }
        }
        if (op === 'modelReasoningEffort') {
            if (!MRE.has(flavor)) return { status: 400, error: 'Model reasoning effort is only supported for Codex, OpenCode, DSH, and Hermes sessions' }
            return local
                ? { status: 409, error: 'Model reasoning effort can only be changed for remote sessions' }
                : { status: 200 }
        }
        if (!EFFORT.has(flavor)) return { status: 400, error: 'Effort selection is not supported for this session type' }
        return local && flavor === 'grok'
            ? { status: 409, error: 'Effort can only be changed for remote Grok sessions' }
            : { status: 200 }
    }

    function makeSession(flavor: string | null, state: SessionState): Session {
        const controlledByUser = state === 'local' || state === 'local-shared'
        const concurrentClients = state === 'local-shared' || state === 'shared'
        return createSession({
            active: state !== 'inactive',
            metadata: { path: '/tmp/project', host: 'localhost', flavor },
            agentState: { controlledByUser, requests: {}, completedRequests: {} },
            ...(concurrentClients ? { metadata: { path: '/tmp/project', host: 'localhost', flavor, capabilities: { concurrentClients: true } } } : {})
        })
    }

    for (const op of ['model', 'modelReasoningEffort', 'effort'] as const) {
        for (const state of ['remote', 'local', 'local-shared', 'shared', 'inactive'] as const) {
            it(`${op} / ${state}: pins status, message and apply call for every flavor`, async () => {
                for (const flavor of FLAVORS) {
                    const { app, applySessionConfigCalls } = createApp(makeSession(flavor, state))
                    const response = await app.request(`/api/sessions/session-1${ROUTES[op]}`, {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify(BODIES[op])
                    })
                    const want = expected(flavor, op, state)
                    expect(response.status, `${op} flavor=${flavor} state=${state}`).toBe(want.status)
                    const body = await response.json() as { error?: string; code?: string }
                    if (want.error) expect(body.error, `${op} flavor=${flavor} state=${state}`).toBe(want.error)
                    expect(applySessionConfigCalls, `${op} flavor=${flavor} state=${state}`).toEqual(
                        want.status === 200 ? [['session-1', BODIES[op]]] : []
                    )
                }
            })
        }
    }
})
