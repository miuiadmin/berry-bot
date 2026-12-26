import { describe, expect, it, vi } from 'vitest'
import type { AgentBackend, PermissionRequest } from '@/agent/types'
import type { ApiSessionClient } from '@/api/apiSession'
import type { PermissionMode } from '@berry/protocol/types'
import { PERMISSION_REQUEST_NOT_FOUND_MESSAGE } from '@berry/protocol/rpcMethods'
import { AcpPermissionHandler } from './AcpPermissionHandler'

function setup(mode: PermissionMode, options?: ConstructorParameters<typeof AcpPermissionHandler>[3]) {
    let onRequest: ((request: PermissionRequest) => void) | null = null
    const backend = {
        onPermissionRequest: vi.fn((handler: (request: PermissionRequest) => void) => { onRequest = handler }),
        respondToPermission: vi.fn(async () => {}),
        cancelPrompt: vi.fn(async () => {})
    }
    const client = {
        updateAgentState: vi.fn(),
        rpcHandlerManager: { registerHandler: vi.fn() }
    }
    new AcpPermissionHandler(
        client as unknown as ApiSessionClient,
        backend as unknown as AgentBackend,
        () => mode,
        options
    )
    return { backend, client, request: (request: PermissionRequest) => onRequest!(request) }
}

function setupWithHandler(mode: PermissionMode, options?: ConstructorParameters<typeof AcpPermissionHandler>[3]) {
    let onRequest: ((request: PermissionRequest) => void) | null = null
    const backend = {
        onPermissionRequest: vi.fn((h: (request: PermissionRequest) => void) => { onRequest = h }),
        respondToPermission: vi.fn(async () => {}),
        cancelPrompt: vi.fn(async () => {})
    }
    const client = {
        updateAgentState: vi.fn(),
        rpcHandlerManager: { registerHandler: vi.fn() }
    }
    const handler = new AcpPermissionHandler(
        client as unknown as ApiSessionClient,
        backend as unknown as AgentBackend,
        () => mode,
        options
    )
    return { backend, client, handler, request: (request: PermissionRequest) => onRequest!(request) }
}

const commandRequest: PermissionRequest = {
    id: 'perm-1',
    sessionId: 'acp-1',
    toolCallId: 'call_1',
    // agy titles a run_command request with the command line itself.
    title: 'grep -n think notes.md',
    kind: 'execute',
    rawInput: { CommandLine: 'grep -n think notes.md' },
    options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
    ]
}

describe('AcpPermissionHandler auto-approval rules', () => {
    it('auto-approves a tool name hint by default', async () => {
        const { backend, request } = setup('default')

        request(commandRequest)

        await vi.waitFor(() => expect(backend.respondToPermission).toHaveBeenCalledWith(
            'acp-1',
            commandRequest,
            { outcome: 'selected', optionId: 'allow' }
        ))
    })

    it('asks the user when the agent disables the name and id hints', () => {
        const { backend, client, request } = setup('default', { autoApprovalRules: { alwaysToolNameHints: [], alwaysToolIdHints: [] } })

        request(commandRequest)

        expect(backend.respondToPermission).not.toHaveBeenCalled()
        const update = client.updateAgentState.mock.calls[0]![0] as (state: object) => { requests: Record<string, unknown> }
        expect(update({}).requests['perm-1']).toMatchObject({
            tool: 'grep -n think notes.md',
            toolCallId: 'call_1'
        })
    })

    it('still approves everything in an always-approve mode without hints', async () => {
        const { backend, request } = setup('always-proceed', { autoApprovalRules: { alwaysToolNameHints: [], alwaysToolIdHints: [] } })

        request(commandRequest)

        await vi.waitFor(() => expect(backend.respondToPermission).toHaveBeenCalledWith(
            'acp-1',
            commandRequest,
            { outcome: 'selected', optionId: 'allow' }
        ))
    })

    const offersAlways: PermissionRequest = {
        ...commandRequest,
        options: [
            { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
        ]
    }

    it('grants an always-approve request for the session by default', async () => {
        const { backend, request } = setup('always-proceed')

        request(offersAlways)

        await vi.waitFor(() => expect(backend.respondToPermission).toHaveBeenCalledWith(
            'acp-1', offersAlways, { outcome: 'selected', optionId: 'always' }
        ))
    })

    it('answers automatic approvals once when the agent asks for it', async () => {
        const { backend, request } = setup('always-proceed', { autoApproveOnce: true })

        request(offersAlways)

        await vi.waitFor(() => expect(backend.respondToPermission).toHaveBeenCalledWith(
            'acp-1', offersAlways, { outcome: 'selected', optionId: 'once' }
        ))
    })

    it('reports how long a request waited for the user, and only those', async () => {
        const waits: string[] = []
        const { request, handler } = setupWithHandler('request-review', {
            autoApprovalRules: { alwaysToolNameHints: [], alwaysToolIdHints: [] },
            onUserWait: () => {
                waits.push('start')
                return () => waits.push('end')
            }
        })

        request(commandRequest)
        await handler.cancelAll('Prompt finished')
        await handler.cancelAll('Prompt finished')

        expect(waits).toEqual(['start', 'end'])

        const auto = setupWithHandler('always-proceed', { onUserWait: () => { throw new Error('not a user wait') } })
        auto.request(commandRequest)
    })

    it('never auto-answers a request the agent marks as needing the user', () => {
        const { backend, client, request } = setup('always-proceed', { requiresUser: () => true })

        request(commandRequest)

        expect(backend.respondToPermission).not.toHaveBeenCalled()
        const update = client.updateAgentState.mock.calls[0]![0] as (state: object) => { requests: Record<string, unknown> }
        expect(update({}).requests['perm-1']).toBeDefined()
    })

    it('evaluates resolveAutoApproval below requiresUser and falls back to autoApprovalRules when null', async () => {
        const { backend, request } = setup('request-review', {
            autoApprovalRules: { alwaysToolNameHints: [], alwaysToolIdHints: [] },
            resolveAutoApproval: (req) => req.id === 'perm-allow' ? 'approved' : null
        })

        request({ ...commandRequest, id: 'perm-allow' })
        await vi.waitFor(() => expect(backend.respondToPermission).toHaveBeenCalledWith(
            'acp-1',
            expect.objectContaining({ id: 'perm-allow' }),
            { outcome: 'selected', optionId: 'allow' }
        ))

        backend.respondToPermission.mockClear()
        request({ ...commandRequest, id: 'perm-ask' })
        expect(backend.respondToPermission).not.toHaveBeenCalled()

        const gated = setup('request-review', {
            requiresUser: () => true,
            resolveAutoApproval: () => 'approved'
        })
        gated.request(commandRequest)
        expect(gated.backend.respondToPermission).not.toHaveBeenCalled()
    })
})

describe('AcpPermissionHandler questions for the user', () => {
    const questionInput = { questions: [{ question: 'RED or BLUE?', header: null, options: [{ label: 'RED', description: null }], multiSelect: false }] }

    function answerQuestion(client: ReturnType<typeof setupWithHandler>['client'], response: Record<string, unknown>) {
        const register = client.rpcHandlerManager.registerHandler.mock.calls[0]!
        const permissionRpc = register[1] as (payload: unknown) => Promise<void>
        return permissionRpc(response)
    }

    it.each(['request-review', 'always-proceed', 'yolo', 'bypassPermissions'] as const)(
        'waits for the user in %s and returns their answers',
        async (mode) => {
            const waits: string[] = []
            const { client, handler, backend } = setupWithHandler(mode, {
                onUserWait: () => {
                    waits.push('start')
                    return () => waits.push('end')
                }
            })
            const answer = handler.askUser('call_q', 'AskUserQuestion', questionInput)
            expect(handler.hasPendingRequests()).toBe(true)
            const update = client.updateAgentState.mock.calls.at(-1)![0] as (state: object) => { requests: Record<string, { tool: string }> }
            expect(update({}).requests['call_q']).toMatchObject({ tool: 'AskUserQuestion', arguments: questionInput })

            await answerQuestion(client, { id: 'call_q', approved: true, answers: { '0': ['RED'] } })

            await expect(answer).resolves.toEqual({ decision: 'approved', answers: { '0': ['RED'] } })
            expect(handler.hasPendingRequests()).toBe(false)
            expect(backend.respondToPermission).not.toHaveBeenCalled()
            expect(waits).toEqual(['start', 'end'])
        }
    )

    it('reports a declined question, and cancels an open one when everything is cancelled', async () => {
        const { client, handler } = setupWithHandler('request-review')
        const declined = handler.askUser('call_a', 'AskUserQuestion', questionInput)
        await answerQuestion(client, { id: 'call_a', approved: false, decision: 'denied' })
        await expect(declined).resolves.toEqual({ decision: 'denied' })

        const open = handler.askUser('call_b', 'AskUserQuestion', questionInput)
        await handler.cancelAll('User aborted')
        await expect(open).resolves.toEqual({ decision: 'abort' })
        expect(handler.hasPendingRequests()).toBe(false)
    })

    it('keeps native questions through early permission cleanup and cancels only the aborted request', async () => {
        const { client, handler } = setupWithHandler('yolo')
        const a = new AbortController()
        const b = new AbortController()
        const left = handler.askUserUntilCancelled(questionInput, a.signal, 'native-tool-call-left')
        const right = handler.askUserUntilCancelled(questionInput, b.signal, 'native-tool-call-right')
        const state = () => client.updateAgentState.mock.calls.reduce((state, [apply]) => apply(state), {} as any)
        const [leftId, rightId] = Object.keys(state().requests)
        expect(leftId).toMatch(/^askuser-native-/)
        expect(rightId).toMatch(/^askuser-native-/)
        expect(state().requests[leftId]).toMatchObject({
            toolCallId: 'native-tool-call-left',
            arguments: { ...questionInput, berryDshQuestionVersion: 1 }
        })

        await handler.cancelAll('Stopping ACP approvals', { keepNativeQuestions: true })
        expect(Object.keys(state().requests)).toEqual([leftId, rightId])
        a.abort()
        await expect(left).resolves.toMatchObject({ status: 'canceled' })
        expect(Object.keys(state().requests)).toEqual([rightId])
        expect(state().completedRequests[leftId]).toMatchObject({ status: 'canceled', decision: 'abort' })
        await expect(answerQuestion(client, { id: leftId, approved: true, answers: { '0': ['RED'] } }))
            .rejects.toThrow(PERMISSION_REQUEST_NOT_FOUND_MESSAGE)
        await answerQuestion(client, { id: rightId, approved: true, answers: { '0': ['RED', '雨'] } })
        await expect(right).resolves.toEqual({ status: 'answered', answers: [{ id: '0', selected: [], custom: '雨' }] })
        b.abort()
        expect(state().completedRequests[rightId]).toMatchObject({ status: 'approved', toolCallId: 'native-tool-call-right' })
    })

    it('reports waiting for the user for native DSH questions until answered or cancelled', async () => {
        const waits: string[] = []
        const { client, handler } = setupWithHandler('yolo', {
            onUserWait: () => {
                waits.push('start')
                return () => waits.push('end')
            }
        })
        const state = () => client.updateAgentState.mock.calls.reduce((state, [apply]) => apply(state), {} as any)

        const answered = handler.askUserUntilCancelled(questionInput, new AbortController().signal, 'native-q-answered')
        expect(waits).toEqual(['start'])
        const [id] = Object.keys(state().requests)
        await answerQuestion(client, { id, approved: true, answers: { '0': ['RED'] } })
        await expect(answered).resolves.toMatchObject({ status: 'answered' })
        expect(waits).toEqual(['start', 'end'])

        const aborted = new AbortController()
        const cancelled = handler.askUserUntilCancelled(questionInput, aborted.signal, 'native-q-cancelled')
        expect(waits).toEqual(['start', 'end', 'start'])
        aborted.abort()
        await expect(cancelled).resolves.toMatchObject({ status: 'canceled' })
        expect(waits).toEqual(['start', 'end', 'start', 'end'])
    })

    it('rejects a duplicate native answer while finalizing the first response', async () => {
        const { client, handler } = setupWithHandler('request-review')
        const pending = handler.askUserUntilCancelled(questionInput, new AbortController().signal)
        const state = () => client.updateAgentState.mock.calls.reduce((state, [apply]) => apply(state), {} as any)
        const [id] = Object.keys(state().requests)
        const first = answerQuestion(client, { id, approved: true, answers: { '0': ['RED'] } })
        const duplicate = answerQuestion(client, { id, approved: false })
        await expect(duplicate).rejects.toThrow(PERMISSION_REQUEST_NOT_FOUND_MESSAGE)
        await first
        await expect(pending).resolves.toEqual({ status: 'answered', answers: [{ id: '0', selected: ['RED'] }] })
        expect(state().completedRequests[id]).toMatchObject({ status: 'approved' })
    })

    it('clears a stale native card from Hub state but keeps legacy missing replies as no-ops', async () => {
        const { client, backend } = setupWithHandler('request-review')
        const id = 'askuser-native-09cfcdd0-f991-4320-99e1-ca07c0337201'
        const cachedState = { requests: { [id]: { tool: 'ask_user_question', arguments: questionInput, createdAt: 1 } } }
        await expect(answerQuestion(client, { id, approved: false })).rejects.toThrow(PERMISSION_REQUEST_NOT_FOUND_MESSAGE)
        const reconciled = client.updateAgentState.mock.calls.at(-1)![0](cachedState)
        expect(reconciled.requests).toEqual({})
        expect(reconciled.completedRequests[id]).toMatchObject({ status: 'canceled', decision: 'abort' })
        await expect(answerQuestion(client, { id: 'askuser-legacy', approved: true })).resolves.toBeUndefined()
        await expect(answerQuestion(client, { id: 'non-dsh-request', approved: false })).resolves.toBeUndefined()
        expect(backend.respondToPermission).not.toHaveBeenCalled()
    })

    it('cancels an open question even when replying to a permission request fails', async () => {
        const { backend, handler, request } = setupWithHandler('request-review', {
            autoApprovalRules: { alwaysToolNameHints: [], alwaysToolIdHints: [] }
        })
        request(commandRequest)
        const open = handler.askUser('call_b', 'AskUserQuestion', questionInput)
        backend.respondToPermission.mockRejectedValueOnce(new Error('agy is gone'))

        await expect(handler.cancelAll('Antigravity stopped')).rejects.toThrow('agy is gone')
        await expect(open).resolves.toEqual({ decision: 'abort' })
    })
})
