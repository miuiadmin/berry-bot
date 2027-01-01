import { describe, expect, it } from 'vitest'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import type { DecryptedMessage } from '@/types/api'
import {
    normalizeQuestionFields,
    normalizeSessionDto,
    projectAgentState,
    projectArtifactImage,
    projectCoreMessage,
    projectMessageRow,
    projectMessages,
    projectMetadata,
    projectSession,
    projectSessionListItem,
    projectSessionStatus,
    projectSessionSummary,
    projectSessionView,
    projectTool,
    projectTools,
    projectViewMessages,
    type ProjectionContext
} from './projections'
import { resolveActiveTurn } from './projectionCore'

const dto = {
    id: 's1',
    namespace: 'work',
    machineId: 'm1',
    tag: 'tag1',
    agent: 'codex',
    model: 'gpt-x',
    cwd: '/repo',
    status: 'active',
    title: 'My title',
    titleLocked: true,
    pinned: true,
    pinnedAt: 123,
    unreadCount: 6,
    lastReadSeq: 4,
    permissionMode: 'plan',
    interactionMode: 'plan',
    epoch: 2,
    lastSeq: 10,
    createdAt: 500,
    updatedAt: 1400,
    lastEventAt: 1500,
    lastUserMessageAt: 1300,
    metadata: {
        host: 'box',
        name: 'meta-name',
        flavor: 'codex',
        codexSessionId: 'cx-1',
        summary: { text: 'sum' },
        startingMode: 'remote',
        modelReasoningEffort: 'high',
        effort: 'high',
        serviceTier: 'fast',
        keepMe: 1
    }
}

const view = {
    sessionId: 's1',
    epoch: 2,
    lastSeq: 10,
    title: 'My title',
    state: 'running',
    mode: { permissionMode: 'plan', interactionMode: 'plan' },
    needsResync: false,
    resyncReason: null,
    messages: [
        { id: 'core-m1', role: 'assistant', kind: 'message', text: 'hello there', seq: 9, timestamp: 1100, streamId: 'st1' },
        { id: 'core-m2', role: 'assistant', kind: 'thinking', text: 'pondering', seq: 8, timestamp: 1000 },
        { id: 'core-m3', role: 'user', text: 'do it', localId: 'u1', timestamp: 900 }
    ],
    streams: [{ streamId: 'st2', kind: 'text', text: 'partial' }],
    tools: [
        { callId: 'tc1', name: 'Bash', title: 'Run tests', kind: 'execute', status: 'in_progress', input: { command: 'pnpm test' }, output: null, exitCode: null, error: null, scope: 'local', nativeCallId: 'n1' },
        { callId: 'tc2', name: 'request_user_input', title: 'Ask user', kind: 'other', status: 'completed', input: {}, output: { ok: true } }
    ],
    pendingPermissions: [
        {
            requestId: 'p1',
            sessionId: 's1',
            toolCallId: 'tc1',
            kind: 'approval',
            title: 'Bash',
            input: { tool: 'ignored' },
            options: [
                { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
            ]
        },
        { requestId: 'p2', sessionId: 's1', title: 'Edit file', input: { path: 'a.ts' }, description: 'Edit a.ts' },
        { requestId: 'p3', sessionId: 's1', input: { tool: 'CustomTool' } }
    ],
    questions: [
        {
            requestId: 'q1',
            sessionId: 's1',
            toolCallId: 'tc2',
            prompt: 'Pick',
            fields: {
                questions: [
                    {
                        id: 'color',
                        header: 'Color',
                        question: 'Favourite color?',
                        options: [{ label: 'Red', description: 'warm' }, { id: 'blue', label: 'Blue' }],
                        multiSelect: false,
                        allowFreeText: false
                    }
                ]
            }
        },
        {
            requestId: 'q2',
            sessionId: 's1',
            prompt: 'Schema form',
            fields: {
                type: 'object',
                properties: {
                    name: { type: 'string', title: 'Name' },
                    mode: { type: 'string', enum: ['a', 'b'], description: 'Mode' }
                },
                required: ['name']
            }
        }
    ],
    plan: {
        planId: 'pl1',
        kind: 'todo_list',
        status: 'in_progress',
        entries: [
            { id: 't1', content: 'one', status: 'completed', priority: 'high' },
            { id: 't2', content: 'two', status: 'in_progress', priority: 'medium', activeForm: 'doing two' },
            { id: 't3', content: 'three', status: 'weird-status' },
            { id: 't4', content: 'four', status: 'pending', priority: 'low' }
        ]
    },
    background: [
        { taskId: 'b1', kind: 'command', label: 'server', status: 'running' },
        { taskId: 'b2', kind: 'monitor', description: 'watching', status: 'waiting' },
        { taskId: 'b3', kind: 'command', status: 'completed' }
    ],
    activeTurn: { turnId: 'turn1', startedAt: 1200, status: 'running', model: 'gpt-x' },
    usage: { model: 'usage-model', inputTokens: 10 },
    waiting: { waiting: true, reason: 'awaiting_user', timestamp: 1400 },
    goal: { goalId: 'g1' },
    prompts: []
}

const pendingSeenAt = new Map<string, number>([
    ['p1', 1000],
    ['p2', 1150],
    ['q1', 1300],
    ['q2', 1350]
])
const ctx: ProjectionContext = { now: 2000, pendingSeenAt }

describe('session list item projection', () => {
    it('maps real SessionDto fields to a minimal typed list item', () => {
        const item = projectSessionListItem(dto)
        expect(item).toEqual({
            id: 's1',
            namespace: 'work',
            title: 'My title',
            status: 'active',
            epoch: 2,
            lastSeq: 10,
            pinned: true,
            pinnedAt: 123,
            unreadCount: 6,
            lastReadSeq: 4,
            permissionMode: 'plan',
            interactionMode: 'plan',
            tag: 'tag1',
            machineId: 'm1',
            agent: 'codex',
            model: 'gpt-x',
            cwd: '/repo',
            titleLocked: true,
            createdAt: 500,
            updatedAt: 1400,
            lastEventAt: 1500
        })
    })

    it('tolerates missing / unknown fields', () => {
        const item = projectSessionListItem({ id: 'only-id' })
        expect(item.id).toBe('only-id')
        expect(item.namespace).toBe('default')
        expect(item.title).toBeNull()
        expect(item.status).toBeNull()
        expect(item.unreadCount).toBe(0)
        expect(item.lastReadSeq).toBeNull()
        expect(item.pinned).toBe(false)
        expect(item.lastEventAt).toBeNull()
        expect(item.createdAt).toBe(0)
        expect(item.updatedAt).toBe(0)

        expect(projectSessionListItem(null)).toMatchObject({ id: '', namespace: 'default', unreadCount: 0 })
        expect(projectSessionListItem('garbage')).toMatchObject({ id: '', namespace: 'default' })
        expect(projectSessionListItem({ id: 7, pinned: 'yes', unreadCount: 'many' })).toMatchObject({ id: '', pinned: false, unreadCount: 0 })
    })
})

describe('projectSessionSummary', () => {
    it('carries activeTurnStartedAt so the list seed can keep a running clock continuous', () => {
        const summary = projectSessionSummary({ ...dto, thinking: true, activeTurnId: 'turn-1', activeTurnStartedAt: 4_321 }, null)
        expect(summary.activeTurnStartedAt).toBe(4_321)
    })

    it('keeps the earlier turn start when a view turn synthesised a later one', () => {
        const normalized = normalizeSessionDto({ ...dto, thinking: true, activeTurnId: 'turn-1', activeTurnStartedAt: 1_000 })
        const turn = resolveActiveTurn(normalized, {
            epoch: 2,
            lastSeq: 10,
            activeTurn: { turnId: 'turn-1', startedAt: 5_000, status: 'running' },
        } as never)
        expect(turn?.startedAt).toBe(1_000)
    })

    it('projects DTO + SessionView + context into the legacy SessionSummary', () => {
        const summary = projectSessionSummary(dto, view, ctx)
        expect(summary.id).toBe('s1')
        expect(summary.active).toBe(true)
        expect(summary.thinking).toBe(true)
        expect(summary.activeAt).toBe(1200)
        expect(summary.updatedAt).toBe(1500)
        expect(summary.lastUserMessageAt).toBe(1300)
        expect(summary.createdAt).toBe(500)
        expect(summary.pinned).toBe(true)
        expect(summary.globalPinned).toBe(false)
        expect(summary.metadata).toMatchObject({
            path: '/repo',
            name: 'My title',
            titleLocked: true,
            flavor: 'codex',
            machineId: 'm1',
            agentSessionId: 'cx-1',
            summary: { text: 'sum' },
            lifecycleState: 'running'
        })
        expect(summary.metadataVersion).toBe(1400)
        expect(summary.agentStateVersion).toBe(10)
        expect(summary.todosUpdatedAt).toBe(0)
        expect(summary.todoProgress).toEqual({ completed: 1, total: 4 })
        expect(summary.contentRevision).toBe(10)
        expect(summary.hasConversationContent).toBe(true)
        expect(summary.readState).toEqual({ readRevision: 4, manualUnread: false, version: 4 })
        expect(summary.pendingRequestsCount).toBe(5)
        expect(summary.pendingRequestKinds).toEqual(['permission', 'input'])
        expect(summary.pendingRequests).toEqual([
            { id: 'p1', kind: 'permission', tool: 'Bash', since: 1000 },
            { id: 'p2', kind: 'permission', tool: 'Edit file', since: 1150 },
            { id: 'q1', kind: 'input', tool: 'request_user_input', since: 1300 },
            { id: 'q2', kind: 'input', tool: 'AskUserQuestion', since: 1350 },
            { id: 'p3', kind: 'permission', tool: 'CustomTool', since: 1400 }
        ])
        expect(summary.backgroundTaskCount).toBe(2)
        expect(summary.derivedToolWork).toBe(true)
        expect(summary.futureScheduledMessageCount).toBe(0)
        expect(summary.nextScheduledAt).toBeNull()
        expect(summary.activeTaskCount).toBe(0)
        expect(summary.nextTaskRunAt).toBeNull()
        expect(summary.promptWait).toEqual({ reason: 'awaiting_user', since: 1400 })
        expect(summary.attachedJob).toBeNull()
        expect(summary.attachedJobUpdatedAt).toBe(0)
        expect(summary.model).toBe('gpt-x')
        expect(summary.modelReasoningEffort).toBe('high')
        expect(summary.effort).toBe('high')
    })

    it('carries the hub lastUserMessageAt as the list ordering clock, never lastEventAt', () => {
        const summary = projectSessionSummary({ ...dto, lastUserMessageAt: 1300, updatedAt: 9000, lastEventAt: 8000 }, null)
        expect(summary.lastUserMessageAt).toBe(1300)
        expect(summary.updatedAt).toBe(8000)
        expect(projectSessionSummary({ ...dto, lastUserMessageAt: undefined }, null).lastUserMessageAt).toBeUndefined()
        expect(normalizeSessionDto({ id: 'x', lastUserMessageAt: 42 }).lastUserMessageAt).toBe(42)
        expect(normalizeSessionDto({ id: 'x' }).lastUserMessageAt).toBeNull()
    })

    it('caps pendingRequests at 5 while keeping the full count', () => {
        const permissions = Array.from({ length: 7 }, (_, i) => ({ requestId: `r${i}`, input: {} }))
        const seen = new Map<string, number>(permissions.map((p, i) => [p.requestId, 100 + i * 10]))
        const summary = projectSessionSummary(dto, { ...view, questions: [], pendingPermissions: permissions }, { pendingSeenAt: seen })
        expect(summary.pendingRequestsCount).toBe(7)
        expect(summary.pendingRequests).toHaveLength(5)
        expect(summary.pendingRequests.map((r) => r.id)).toEqual(['r0', 'r1', 'r2', 'r3', 'r4'])
        expect(summary.pendingRequestKinds).toEqual(['permission'])
    })

    it('derives inactive/default values when the SessionView is absent or empty', () => {
        // A session bound to a machine is "active" (attached) even before a
        // turn streams; a migrated session without a machine stays inactive.
        const summary = projectSessionSummary(dto, null)
        expect(summary.active).toBe(true)
        expect(projectSessionSummary({ ...dto, machineId: null }, null).active).toBe(false)
        expect(summary.thinking).toBe(false)
        expect(summary.activeAt).toBe(1500)
        expect(summary.updatedAt).toBe(1500)
        expect(summary.lastUserMessageAt).toBe(1300)
        expect(summary.todoProgress).toBeNull()
        expect(summary.pendingRequestsCount).toBe(0)
        expect(summary.pendingRequests).toEqual([])
        expect(summary.pendingRequestKinds).toEqual([])
        expect(summary.backgroundTaskCount).toBe(0)
        expect(summary.derivedToolWork).toBe(false)
        expect(summary.promptWait).toBeNull()
        expect(summary.metadata.lifecycleState).toBe('idle')
        expect(summary.model).toBe('gpt-x')
        expect(summary.readState).toEqual({ readRevision: 4, manualUnread: false, version: 4 })
        expect(summary.contentRevision).toBe(10)
    })

    it('takes the content revision from the last transcript row seen, so a turn ending is not new reading', () => {
        // The hub's head moves on status events too; the bridge notes where the
        // transcript last changed. A row past the head (the DTO not yet caught
        // up) never lifts the revision above what the hub states.
        expect(projectSessionSummary({ ...dto, transcriptSeq: 10 }, null).contentRevision).toBe(10)
        expect(projectSessionSummary({ ...dto, transcriptSeq: 4 }, null).contentRevision).toBe(4)
        expect(projectSessionSummary({ ...dto, transcriptSeq: 99 }, null).contentRevision).toBe(10)
        expect(projectSessionSummary({ ...dto, transcriptSeq: null }, null).contentRevision).toBe(10)
    })

    it('uses view.mode permission/interaction fallbacks and marks archived sessions inactive', () => {
        const archived = projectSessionSummary({ ...dto, status: 'archived', permissionMode: null }, { ...view, activeTurn: { turnId: 't', startedAt: 5, status: 'running' } })
        expect(archived.active).toBe(false)
        expect(archived.thinking).toBe(true)
        expect(archived.metadata.lifecycleState).toBe('archived')
    })

    it('tolerates completely empty / malformed payloads', () => {
        const summary = projectSessionSummary({}, {}, { now: 1 })
        expect(summary.id).toBe('')
        expect(summary.active).toBe(false)
        expect(summary.thinking).toBe(false)
        expect(summary.metadata.path).toBe('')
        expect(summary.metadata.lifecycleState).toBe('idle')
        expect(summary.readState).toEqual({ readRevision: 0, manualUnread: false, version: 0 })
        expect(summary.pendingRequests).toEqual([])
        expect(summary.todoProgress).toBeNull()
        expect(summary.promptWait).toBeNull()
        expect(projectSessionSummary(null, null)).toMatchObject({ id: '', active: false, contentRevision: 0 })
    })

    it('falls back to the usage model when the DTO has no model and defaults updatedAt from DTO only', () => {
        const summary = projectSessionSummary({ ...dto, model: null, updatedAt: 700, lastEventAt: null }, { usage: { model: 'from-usage' } })
        expect(summary.model).toBe('from-usage')
        expect(summary.updatedAt).toBe(700)
        expect(summary.activeAt).toBe(700)
        expect(summary.createdAt).toBe(500)
    })
})

describe('availability: the hub decides whether a session is attached', () => {
    const attached = { id: 'a1', machineId: 'home', agent: 'dsh', cwd: '/work', status: 'active' }
    // A view left over from before the machine went away.
    const busyView = {
        activeTurn: { turnId: 't', startedAt: 5, status: 'running' },
        pendingPermissions: [{ requestId: 'p', input: {} }],
        waiting: { waiting: true }
    }
    const activeOf = (raw: unknown, rawView: unknown, ctx?: ProjectionContext) => [
        projectSessionSummary(raw, rawView, ctx).active,
        projectSession(raw, rawView, ctx).active,
        projectSessionStatus(raw, rawView, ctx).active
    ]

    it('follows the hub over what the view still shows', () => {
        const offline = { ...attached, availability: { state: 'unavailable', reason: 'machine_offline' } }
        expect(activeOf(offline, busyView)).toEqual([false, false, false])
        expect(activeOf(offline, null)).toEqual([false, false, false])
        // What the view shows is still reported for what it is.
        expect(projectSessionSummary(offline, busyView).thinking).toBe(true)
        expect(projectSessionStatus(offline, busyView).pendingRequestsCount).toBe(1)

        const ready = { ...attached, availability: { state: 'ready' } }
        expect(activeOf(ready, null)).toEqual([true, true, true])
        expect(activeOf(ready, busyView)).toEqual([true, true, true])
    })

    it('is not second-guessed by the online machine set', () => {
        // The machine is online but its runner does not offer the agent.
        const unsupported = { ...attached, availability: { state: 'unavailable', reason: 'agent_unsupported' } }
        expect(activeOf(unsupported, null, { onlineMachineIds: new Set(['home']) })).toEqual([false, false, false])
        // Ready, whatever a cached machine list says.
        const ready = { ...attached, availability: { state: 'ready' } }
        expect(activeOf(ready, null, { onlineMachineIds: new Set() })).toEqual([true, true, true])
    })

    it('keeps an archived session inactive whatever the hub says', () => {
        const archived = { ...attached, status: 'archived', availability: { state: 'ready' } }
        expect(activeOf(archived, busyView)).toEqual([false, false, false])
    })

    it('infers as before only when the hub states nothing', () => {
        // No field, a null, or something that is not an object.
        for (const unstated of [undefined, null, 'ready', 1]) {
            const raw = { ...attached, availability: unstated }
            expect(activeOf(raw, null)).toEqual([true, true, true])
            expect(activeOf(raw, null, { onlineMachineIds: new Set(['home']) })).toEqual([true, true, true])
            expect(activeOf(raw, null, { onlineMachineIds: new Set() })).toEqual([false, false, false])
        }
        expect(activeOf({ ...attached, machineId: null }, null)).toEqual([false, false, false])
        expect(activeOf({ ...attached, machineId: null }, busyView)).toEqual([true, true, true])
        // A stated object without a usable state is not ready.
        expect(activeOf({ ...attached, availability: {} }, null)).toEqual([false, false, false])
    })

    it('normalizes the field', () => {
        expect(normalizeSessionDto({ id: 'a' }).availability).toBeNull()
        expect(normalizeSessionDto({ id: 'a', availability: { state: 'ready' } }).availability).toEqual({ state: 'ready', reason: null })
        expect(normalizeSessionDto({ id: 'a', availability: { state: ' unavailable ', reason: ' machine_offline ' } }).availability)
            .toEqual({ state: 'unavailable', reason: 'machine_offline' })
        expect(normalizeSessionDto({ id: 'a', availability: { reason: 'no_machine' } }).availability)
            .toEqual({ state: 'unknown', reason: 'no_machine' })
    })
})

describe('projectMetadata / projectSession', () => {
    it('always fills required metadata path/host and preserves unknown metadata keys', () => {
        const metadata = projectMetadata(dto, view)
        expect(metadata.path).toBe('/repo')
        expect(metadata.host).toBe('box')
        expect(metadata.name).toBe('My title')
        expect(metadata.flavor).toBe('codex')
        expect(metadata.lifecycleState).toBe('running')
        expect(metadata.keepMe).toBe(1)
        expect(metadata.startingMode).toBe('remote')

        const bare = projectMetadata({ id: 'x', cwd: null, metadata: null }, null)
        expect(bare.path).toBe('')
        expect(bare.host).toBe('')
        expect(bare.lifecycleState).toBe('idle')
        expect(bare.flavor).toBeNull()

        const metaPath = projectMetadata({ id: 'x', cwd: null, metadata: { path: '/from/meta', host: 'h', name: 'meta title', flavor: 'claude' } }, null)
        expect(metaPath.path).toBe('/from/meta')
        expect(metaPath.name).toBe('meta title')
        expect(metaPath.flavor).toBe('claude')
    })

    it('stamps agentStateVersion with the view seq it projected, not an ahead-of-view hub DTO seq', () => {
        const aheadDto = { ...dto, lastSeq: 900 }
        const session = projectSession(aheadDto, view, ctx)
        const summary = projectSessionSummary(aheadDto, view, ctx)
        expect(session.agentStateVersion).toBe(10)
        expect(summary.agentStateVersion).toBe(10)
        // No view (DTO fallback) keeps the DTO seq.
        expect(projectSession(aheadDto, null, ctx).agentStateVersion).toBe(900)
    })

    it('projects Session fields including todos, background tasks, modes and promptWait', () => {
        const session = projectSession(dto, view, ctx)
        expect(session.id).toBe('s1')
        expect(session.namespace).toBe('work')
        expect(session.seq).toBe(10)
        expect(session.createdAt).toBe(500)
        expect(session.updatedAt).toBe(1500)
        expect(session.lastUserMessageAt).toBe(1300)
        expect(session.active).toBe(true)
        expect(session.thinking).toBe(true)
        expect(session.activeAt).toBe(1200)
        expect(session.thinkingAt).toBe(1200)
        expect(session.activeTurnStartedAt).toBe(1200)
        expect(session.metadataVersion).toBe(1400)
        expect(session.agentStateVersion).toBe(10)
        expect(session.contentRevision).toBe(10)
        expect(session.readState).toEqual({ readRevision: 4, manualUnread: false, version: 4 })
        expect(session.permissionMode).toBe('plan')
        expect(session.collaborationMode).toBe('plan')
        expect(session.serviceTier).toBe('fast')
        expect(session.model).toBe('gpt-x')
        expect(session.modelReasoningEffort).toBe('high')
        expect(session.effort).toBe('high')
        expect(session.backgroundTaskCount).toBe(2)
        expect(session.backgroundTasks).toEqual([
            { id: 'b1', type: 'command', description: 'server' },
            { id: 'b2', type: 'monitor', description: 'watching' },
            { id: 'b3', type: 'command', description: 'command' }
        ])
        expect(session.derivedToolWork).toBe(true)
        expect(session.promptWait).toEqual({ reason: 'awaiting_user', since: 1400 })
        expect(session.todos).toEqual([
            { id: 't1', content: 'one', status: 'completed', priority: 'high' },
            { id: 't2', content: 'two', status: 'in_progress', priority: 'medium', activeForm: 'doing two' },
            { id: 't3', content: 'three', status: 'pending', priority: 'medium' },
            { id: 't4', content: 'four', status: 'pending', priority: 'low' }
        ])
        expect(session.agentState.controlledByUser).toBe(false)
        expect(session.agentState.startingMode).toBe('remote')
        expect(session.agentState.codexPlanProposalId).toBeNull()
    })

    it('drops unknown permissionMode/interactionMode values (legacy whitelist)', () => {
        const weird = projectSession({ ...dto, permissionMode: 'weird-mode', interactionMode: 'weird-interaction' }, { ...view, mode: null })
        expect(weird.permissionMode).toBeUndefined()
        expect(weird.collaborationMode).toBeUndefined()

        const fromViewMode = projectSession({ ...dto, permissionMode: null, interactionMode: null }, {
            ...view,
            mode: { permissionMode: 'acceptEdits', interactionMode: 'default' }
        })
        expect(fromViewMode.permissionMode).toBe('acceptEdits')
        expect(fromViewMode.collaborationMode).toBe('default')
    })

    it('handles missing metadata and empty payloads without throwing', () => {
        const session = projectSession(null, null)
        expect(session.metadata.path).toBe('')
        expect(session.metadata.host).toBe('')
        expect(session.agentState.requests).toEqual({})
        expect(session.agentState.completedRequests).toEqual({})
        expect(session.backgroundTaskCount).toBe(0)
        expect(session.backgroundTasks).toEqual([])
        expect(session.todos).toBeUndefined()
        expect(session.permissionMode).toBeUndefined()
    })

    it("reads the session's reasoning level under the name each flavor's picker reads", () => {
        // The hub stores a chosen level as `modelReasoningEffort`; Claude's picker reads `effort`.
        const storedByHub = projectSession({ ...dto, agent: 'claude', metadata: { modelReasoningEffort: 'high' } }, view, ctx)
        expect(storedByHub.modelReasoningEffort).toBe('high')
        expect(storedByHub.effort).toBe('high')
        // A session made with the other name reads the same way round.
        const madeWithEffort = projectSession({ ...dto, agent: 'claude', metadata: { effort: 'max' } }, view, ctx)
        expect(madeWithEffort.modelReasoningEffort).toBe('max')
        expect(madeWithEffort.effort).toBe('max')
        const neither = projectSession({ ...dto, agent: 'claude', metadata: { flavor: 'claude' } }, view, ctx)
        expect(neither.modelReasoningEffort).toBeNull()
        expect(neither.effort).toBeNull()
    })

    it('sets codexPlanProposalId only for an active proposed_plan', () => {
        const withPlan = projectAgentState({}, { ...view, plan: { planId: 'plan-9', kind: 'proposed_plan', status: 'proposed' } })
        expect(withPlan.codexPlanProposalId).toBe('plan-9')
        const approved = projectAgentState({}, { ...view, plan: { planId: 'plan-9', kind: 'proposed_plan', status: 'approved' } })
        expect(approved.codexPlanProposalId).toBeNull()
    })
})

describe('permissions / questions projection', () => {
    it('maps pending permissions: tool name via toolCallId, fallbacks, options and arguments', () => {
        const agentState = projectAgentState(dto, view, ctx)
        expect(Object.keys(agentState.requests)).toEqual(['p1', 'p2', 'p3', 'q1', 'q2'])
        expect(agentState.requests.p1).toEqual({
            tool: 'Bash',
            toolCallId: 'tc1',
            arguments: { tool: 'ignored' },
            createdAt: 1000,
            options: [
                { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
            ]
        })
        // p2 has input → description not used.
        expect(agentState.requests.p2).toEqual({
            tool: 'Edit file',
            arguments: { path: 'a.ts' },
            createdAt: 1150
        })
        // p3 falls back to input.tool; no pendingSeenAt → dto.updatedAt.
        expect(agentState.requests.p3).toEqual({
            tool: 'CustomTool',
            arguments: { tool: 'CustomTool' },
            createdAt: 1400
        })
        // Description used when input is absent.
        const fromDescription = projectAgentState({}, { pendingPermissions: [{ requestId: 'd1', title: 'Do it', description: 'please do' }] }, { pendingSeenAt: { d1: 5 } })
        expect(fromDescription.requests.d1).toMatchObject({ tool: 'Do it', arguments: 'please do', createdAt: 5 })
        // No tool / title / input.tool → 'Tool'.
        const fallbackTool = projectAgentState({}, { pendingPermissions: [{ requestId: 'x1', input: { other: 1 } }] })
        expect(fallbackTool.requests.x1?.tool).toBe('Tool')
    })

    it('normalizes Codex/Cursor questions[] fields and ACP JSON-schema fields', () => {
        const agentState = projectAgentState(dto, view, ctx)
        expect(agentState.requests.q1).toEqual({
            tool: 'request_user_input',
            toolCallId: 'tc2',
            arguments: {
                prompt: 'Pick',
                questions: [
                    {
                        id: 'color',
                        header: 'Color',
                        question: 'Favourite color?',
                        options: [
                            { label: 'Red', description: 'warm' },
                            { id: 'blue', label: 'Blue', description: null }
                        ],
                        multiSelect: false,
                        allowFreeText: false
                    }
                ]
            },
            createdAt: 1300
        })
        expect(agentState.requests.q2?.tool).toBe('AskUserQuestion')
        const q2Args = agentState.requests.q2?.arguments as { questions: unknown[]; prompt?: string; __rawFields?: unknown }
        expect(q2Args.prompt).toBe('Schema form')
        expect(q2Args.__rawFields).toMatchObject({ type: 'object' })
        expect(q2Args.questions).toEqual([
            { id: 'name', header: null, question: 'Name', options: [], multiSelect: false, allowFreeText: true },
            {
                id: 'mode',
                header: null,
                question: 'Mode',
                options: [
                    { label: 'a', description: null, id: 'a' },
                    { label: 'b', description: null, id: 'b' }
                ],
                multiSelect: false,
                allowFreeText: false
            }
        ])
    })

    it('normalizeQuestionFields falls back to a single free-text question for unknown fields', () => {
        expect(normalizeQuestionFields(undefined, 'Say something')).toEqual({
            questions: [{ header: null, question: 'Say something', options: [], multiSelect: false, allowFreeText: true }],
            prompt: 'Say something'
        })
        expect(normalizeQuestionFields({ unexpected: true }, null)).toEqual({
            questions: [{ header: null, question: '请填写', options: [], multiSelect: false, allowFreeText: true }],
            __rawFields: { unexpected: true }
        })
        expect(normalizeQuestionFields({ questions: [{ prompt: 'Alt prompt', options: ['A', 'B'], multi_select: true }] }).questions).toEqual([
            { header: null, question: 'Alt prompt', options: [{ label: 'A', description: null }, { label: 'B', description: null }], multiSelect: true, allowFreeText: true }
        ])
    })

    it('projects resolved permission/question logs into legacy completedRequests', () => {
        const resolved = {
            permissions: new Map<string, Record<string, unknown>>([
                [
                    'p1',
                    {
                        requestId: 'p1',
                        resolution: 'resolved',
                        optionId: 'allow_once',
                        outcome: 'selected',
                        timestamp: 500,
                        toolCallId: 'tc1',
                        title: 'Bash',
                        input: { command: 'ls' },
                        options: [
                            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                            { optionId: 'allow_always', name: 'Always', kind: 'allow_always' }
                        ]
                    }
                ],
                [
                    'p2',
                    {
                        requestId: 'p2',
                        resolution: 'resolved',
                        optionId: 'reject_once',
                        outcome: 'selected',
                        timestamp: 510,
                        toolCallId: 'tc1',
                        input: { command: 'rm' },
                        options: [{ optionId: 'reject_once', kind: 'reject_once' }]
                    }
                ],
                [
                    'p3',
                    {
                        requestId: 'p3',
                        resolution: 'cancelled',
                        reason: 'turn_ended',
                        timestamp: 520,
                        title: 'Mystery'
                    }
                ]
            ]),
            questions: new Map<string, Record<string, unknown>>([
                [
                    'q1',
                    {
                        requestId: 'q1',
                        resolution: 'resolved',
                        answers: { color: ['Red'] },
                        timestamp: 600,
                        toolCallId: 'tc2',
                        prompt: 'Pick',
                        fields: { questions: [{ question: 'Favourite color?', options: [{ label: 'Red' }] }] }
                    }
                ],
                [
                    'q2',
                    {
                        requestId: 'q2',
                        resolution: 'cancelled',
                        reason: 'declined',
                        timestamp: 610
                    }
                ]
            ])
        }
        const seen = { p1: 100, p2: 110, p3: 120, q1: 200, q2: 210 }
        const state = projectAgentState({}, { tools: view.tools }, { now: 999, pendingSeenAt: seen, resolved })
        const completed = state.completedRequests

        expect(completed.p1).toMatchObject({
            tool: 'Bash',
            toolCallId: 'tc1',
            arguments: { command: 'ls' },
            createdAt: 100,
            completedAt: 500,
            status: 'approved',
            decision: 'approved'
        })
        expect(completed.p2).toMatchObject({
            tool: 'Bash',
            status: 'denied',
            decision: 'denied',
            createdAt: 110,
            completedAt: 510
        })
        expect(completed.p3).toEqual({
            tool: 'Mystery',
            arguments: {},
            createdAt: 120,
            completedAt: 520,
            status: 'canceled',
            decision: 'abort',
            reason: 'turn_ended'
        })
        expect(completed.q1).toMatchObject({
            tool: 'request_user_input',
            toolCallId: 'tc2',
            answers: { color: ['Red'] },
            createdAt: 200,
            completedAt: 600,
            status: 'resolved'
        })
        expect((completed.q1?.arguments as { questions: unknown[] }).questions).toHaveLength(1)
        expect(completed.q2).toMatchObject({ tool: 'AskUserQuestion', status: 'canceled', reason: 'declined', createdAt: 210, completedAt: 610 })

        // No resolved log → empty completedRequests.
        expect(projectAgentState({}, {}).completedRequests).toEqual({})
        // allow_always maps to approved_for_session.
        const allowAlways = projectAgentState({}, { tools: view.tools }, {
            resolved: { permissions: { a1: { requestId: 'a1', resolution: 'resolved', optionId: 'allow_always', timestamp: 1, options: [{ optionId: 'allow_always', kind: 'allow_always' }] } } }
        })
        expect(allowAlways.completedRequests.a1).toMatchObject({ status: 'approved', decision: 'approved_for_session', tool: 'Tool' })
    })

    it('tolerates empty/malformed views', () => {
        const state = projectAgentState(null, { pendingPermissions: [{}], questions: [{}] }, { pendingSeenAt: [] as unknown as Record<string, number> })
        expect(Object.keys(state.requests)).toEqual(['permission-0', 'question-0'])
        expect(state.requests['question-0']?.tool).toBe('AskUserQuestion')
        expect(projectAgentState({}, { pendingPermissions: 'garbage', questions: null })).toEqual({
            controlledByUser: false,
            codexPlanProposalId: null,
            steeringActive: null,
            startingMode: null,
            requests: {},
            completedRequests: {}
        })
    })
})

describe('message projections (MessageItem)', () => {
    it('wraps REST user/assistant/system text rows into legacy role-wrapped envelopes', () => {
        const user = projectMessageRow(
            { id: 'm1', seq: 1, localId: 'l1', role: 'user', content: { type: 'text', text: 'hello' }, createdAt: 10, invokedAt: null, deliveryState: 'dispatched' },
            { now: 999 }
        )
        expect(user).toEqual({
            id: 'm1',
            seq: 1,
            localId: 'l1',
            content: { role: 'user', content: { type: 'text', text: 'hello' } },
            createdAt: 10,
            invokedAt: 10,
            status: 'sent',
            role: 'user',
            text: 'hello'
        })

        const assistant = projectMessageRow({
            id: 'm2',
            seq: 2,
            localId: null,
            role: 'assistant',
            content: { type: 'text', text: 'hi there' },
            createdAt: 20,
            deliveryState: 'queued'
        })
        expect(assistant.role).toBe('assistant')
        expect(assistant.status).toBe('queued')
        expect(assistant.text).toBe('hi there')
        expect(assistant.content).toEqual({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: { role: 'assistant', content: [{ type: 'text', text: 'hi there' }] }
                }
            }
        })

        const system = projectMessageRow({ id: 'm3', role: 'system', content: { type: 'text', text: 'notice' }, createdAt: 30 })
        expect(system.role).toBe('system')
        expect(system.content).toEqual({ role: 'agent', content: { type: 'event', data: { type: 'message', message: 'notice' } } })
    })

    it('projects Rust-hub dispatched user rows as settled timeline rows (id === localId, invokedAt null)', () => {
        // The Rust hub stores a prompt with id === clientMessageId (and localId
        // equal to it) and never fills invoked_at. The old window treats
        // `id === localId` as an optimistic local row and `invokedAt === null`
        // user rows as waiting for pickup; both would keep a delivered prompt
        // out of the timeline and render it as unconfirmed.
        const delivered = projectMessageRow({
            id: 'local-abc',
            seq: 303_619_744,
            localId: 'local-abc',
            role: 'user',
            content: { type: 'text', text: 'hello from live hub' },
            createdAt: 500,
            invokedAt: null,
            deliveryState: 'dispatched'
        })
        expect(delivered).toMatchObject({
            id: 'local-abc',
            seq: 303_619_744,
            localId: null,
            invokedAt: 500,
            status: 'sent',
            role: 'user',
            text: 'hello from live hub'
        })

        const queued = projectMessageRow({
            id: 'local-queued',
            localId: 'local-queued',
            role: 'user',
            content: { type: 'text', text: 'still queued' },
            createdAt: 600,
            deliveryState: 'queued'
        })
        expect(queued).toMatchObject({ id: 'local-queued', localId: 'local-queued', invokedAt: null, status: 'queued' })

        const cancelled = projectMessageRow({
            id: 'local-cancelled',
            localId: 'local-cancelled',
            role: 'user',
            content: { type: 'text', text: 'cancelled' },
            createdAt: 700,
            deliveryState: 'cancelled'
        })
        expect(cancelled.status).toBe('failed')

        // Imported history: the old hub kept when the agent took a prompt and
        // its own word for how far it got. A taken prompt is a settled row at
        // its noted time, whatever else the state says.
        const imported = projectMessageRow({
            id: 'local-old',
            localId: 'local-old',
            role: 'user',
            content: { type: 'text', text: 'a month ago' },
            createdAt: 800,
            invokedAt: 810,
            deliveryState: 'queued'
        })
        expect(imported).toMatchObject({ id: 'local-old', localId: null, invokedAt: 810, status: 'sent' })
        expect(imported.deliveryState).toBeUndefined()

        const invokedState = projectMessageRow({
            id: 'local-invoked',
            localId: 'local-invoked',
            role: 'user',
            content: { type: 'text', text: 'taken, time unknown' },
            createdAt: 820,
            invokedAt: null,
            deliveryState: 'invoked'
        })
        expect(invokedState).toMatchObject({ id: 'local-invoked', localId: null, invokedAt: 820, status: 'sent' })

        // Unresolved rows are neither waiting nor sent, and keep the verdict.
        const expectUnresolved = (deliveryState: string, verdict: 'unknown' | 'absent' | 'lost' | undefined) => {
            const row = projectMessageRow({
                id: `local-${deliveryState}`,
                localId: `local-${deliveryState}`,
                role: 'user',
                content: { type: 'text', text: 'unsent' },
                createdAt: 900,
                invokedAt: null,
                deliveryState
            })
            expect(row).toMatchObject({ invokedAt: null, deliveryState: 'indeterminate' })
            expect(row.status).toBeUndefined()
            expect(row.deliveryVerdict).toBe(verdict)
        }
        expectUnresolved('lost', 'lost')
        expectUnresolved('unverified', 'unknown')
        expectUnresolved('absent', 'absent')
        expectUnresolved('indeterminate', undefined)
    })

    it('maps user attachments from new AttachmentRef to legacy AttachmentMetadata', () => {
        const row = projectMessageRow({
            id: 'm4',
            role: 'user',
            content: {
                type: 'text',
                text: 'see file',
                attachments: [{ fileId: 'f1', filename: 'a.png', mime: 'image/png', size: 123 }]
            },
            createdAt: 40
        })
        expect(row.content).toEqual({
            role: 'user',
            content: {
                type: 'text',
                text: 'see file',
                attachments: [{ id: 'f1', filename: 'a.png', mimeType: 'image/png', size: 123, path: 'f1', hasPreview: true }]
            }
        })
    })

    it('passes legacy raw records through untouched and recognizes existing role-wrapped envelopes', () => {
        const raw = { role: 'user', content: { type: 'text', text: 'old text' }, meta: { sentFrom: 'cli' } }
        const legacy = projectMessageRow({ id: 'm5', role: 'user', content: { type: 'legacy', raw }, createdAt: 50 })
        expect(legacy.content).toBe(raw)
        expect(legacy.role).toBe('user')
        expect(legacy.text).toBe('old text')

        const wrapped = { role: 'agent', content: { type: 'output', data: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'wrapped' }] } } } }
        const passthrough = projectMessageRow({ id: 'm6', role: 'assistant', content: wrapped, createdAt: 60 })
        expect(passthrough.content).toBe(wrapped)
        expect(passthrough.text).toBe('wrapped')
    })

    it('handles missing fields, unknown roles/content and delivery states without throwing', () => {
        const empty = projectMessageRow({}, { now: 77 })
        expect(empty).toEqual({
            id: 'message:0',
            seq: null,
            localId: null,
            content: {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '' }] } }
                }
            },
            createdAt: 77,
            invokedAt: null,
            role: 'assistant',
            text: ''
        })

        const unknown = projectMessageRow({ id: 'u1', role: 'alien', content: { foo: 'bar' }, createdAt: 1 })
        expect(unknown.role).toBe('assistant')
        expect(unknown.text).toBe('{"foo":"bar"}')
        expect(unknown.content).toMatchObject({ role: 'agent', content: { type: 'output' } })

        const indeterminate = projectMessageRow({ id: 'i1', role: 'user', content: 'string content', deliveryState: 'indeterminate' })
        expect(indeterminate.deliveryState).toBe('indeterminate')
        expect(indeterminate.content).toEqual({ role: 'user', content: { type: 'text', text: 'string content' } })
        expect(indeterminate.status).toBeUndefined()

        const localIdFallback = projectMessageRow({ localId: 'lid', role: 'user', content: { type: 'text', text: 'x' } })
        expect(localIdFallback.id).toBe('lid')
    })

    it('projects Core TimelineMessage rows (text, thinking, user, streamId)', () => {
        const assistant = projectCoreMessage({ id: 'c1', role: 'assistant', kind: 'message', text: 'done', seq: 9, timestamp: 1100, streamId: 'st1', localId: 'loc1' })
        expect(assistant).toMatchObject({ id: 'c1', seq: 9, localId: 'loc1', createdAt: 1100, invokedAt: null, role: 'assistant', text: 'done' })
        expect(assistant.content).toEqual({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    streamId: 'st1',
                    message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] }
                }
            }
        })

        const thinking = projectCoreMessage({ id: 'c2', role: 'assistant', kind: 'thinking', text: 'hmm', timestamp: 1000 })
        expect(thinking.content).toEqual({
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }] } }
            }
        })

        const user = projectCoreMessage({ id: 'c3', role: 'user', text: 'ask', timestamp: 900 })
        expect(user.content).toEqual({ role: 'user', content: { type: 'text', text: 'ask' } })

        const missing = projectCoreMessage({}, { now: 42 })
        expect(missing).toMatchObject({ id: 'core-message:0', seq: null, localId: null, createdAt: 42, role: 'assistant', text: '' })

        expect(projectViewMessages(view)[0]).toMatchObject({ id: 'core-m1', role: 'assistant', text: 'hello there' })
        expect(projectViewMessages(view)).toHaveLength(3)
        expect(projectViewMessages(null)).toEqual([])
    })

    it('projectMessages filters malformed rows and tolerates non-arrays', () => {
        const list = projectMessages([{ id: 'a', role: 'user', content: { type: 'text', text: 'a' } }, null, 'x', { id: 'b', role: 'assistant', content: { type: 'text', text: 'b' } }])
        expect(list.map((m) => m.id)).toEqual(['a', 'b'])
        expect(projectMessages(null)).toEqual([])
        expect(projectMessages('nope')).toEqual([])
    })
})

describe('legacy chat normalizer contract', () => {
    // Strongest contract: rows projected by the bridge must be consumable by
    // the real old `normalizeDecryptedMessage` (no mocks).
    const asLegacy = (row: ReturnType<typeof projectMessageRow>): DecryptedMessage => row as unknown as DecryptedMessage

    it('projects user text + attachments into a normalized user message', () => {
        const row = projectMessageRow({
            id: 'u1', seq: 1, localId: 'l1', role: 'user',
            content: { type: 'text', text: 'hello', attachments: [{ fileId: 'f1', filename: 'a.png', mime: 'image/png', size: 3 }] },
            createdAt: 10
        })
        const normalized = normalizeDecryptedMessage(asLegacy(row))
        expect(normalized).not.toBeNull()
        expect(normalized!).toMatchObject({
            id: 'u1',
            localId: 'l1',
            role: 'user',
            content: { type: 'text', text: 'hello', attachments: [{ id: 'f1', filename: 'a.png', mimeType: 'image/png', size: 3, path: 'f1', hasPreview: true }] }
        })
    })

    it('projects assistant text and thinking rows into agent blocks', () => {
        const text = projectMessageRow({ id: 'a1', seq: 2, role: 'assistant', content: { type: 'text', text: 'hi there' }, createdAt: 20 })
        const textNorm = normalizeDecryptedMessage(asLegacy(text))
        expect(textNorm).not.toBeNull()
        expect(textNorm!.role).toBe('agent')
        expect(textNorm!.content).toEqual([{ type: 'text', text: 'hi there', uuid: 'a1', parentUUID: null }])

        const fromCore = projectCoreMessage({ id: 't1', role: 'assistant', kind: 'thinking', text: 'hmm', timestamp: 30 })
        const thinkingNorm = normalizeDecryptedMessage(asLegacy(fromCore))
        expect(thinkingNorm).not.toBeNull()
        expect(thinkingNorm!.role).toBe('agent')
        expect(thinkingNorm!.content).toEqual([{ type: 'reasoning', text: 'hmm', uuid: 't1', parentUUID: null }])
    })

    it('passes system event rows and imported legacy raw records through the old normalizer', () => {
        const system = projectMessageRow({ id: 's1', role: 'system', content: { type: 'text', text: 'notice' }, createdAt: 40 })
        const systemNorm = normalizeDecryptedMessage(asLegacy(system))
        expect(systemNorm).not.toBeNull()
        expect(systemNorm!).toMatchObject({ id: 's1', role: 'event', content: { type: 'message', message: 'notice' } })

        const raw = { role: 'user', content: { type: 'text', text: 'old text' }, meta: { sentFrom: 'cli' } }
        const legacy = projectMessageRow({ id: 'm5', role: 'user', content: { type: 'legacy', raw }, createdAt: 50 })
        const legacyNorm = normalizeDecryptedMessage(asLegacy(legacy))
        expect(legacyNorm).not.toBeNull()
        expect(legacyNorm!).toMatchObject({ id: 'm5', role: 'user', content: { type: 'text', text: 'old text' }, meta: { sentFrom: 'cli' } })
    })
})

describe('tools projection', () => {
    it('projects ToolCallRecord rows with tolerant defaults', () => {
        expect(projectTools(view)).toEqual([
            {
                id: 'tc1',
                callId: 'tc1',
                toolCallId: 'tc1',
                nativeCallId: 'n1',
                name: 'Bash',
                title: 'Run tests',
                kind: 'execute',
                status: 'in_progress',
                scope: 'local',
                input: { command: 'pnpm test' },
                output: null,
                error: null,
                exitCode: null
            },
            {
                id: 'tc2',
                callId: 'tc2',
                toolCallId: 'tc2',
                nativeCallId: null,
                name: 'request_user_input',
                title: 'Ask user',
                kind: 'other',
                status: 'completed',
                scope: null,
                input: {},
                output: { ok: true },
                error: null,
                exitCode: null
            }
        ])
        expect(projectTool({ callId: 'x' })).toMatchObject({ id: 'x', name: 'Tool', kind: 'other', status: 'pending', input: null, output: null, error: null, exitCode: null })
        expect(projectTool({ title: 'Only title' })).toMatchObject({ callId: '', name: 'Only title' })
        expect(projectTools(null)).toEqual([])
        expect(projectTools({ tools: 'bad' })).toEqual([])
    })
})

describe('status + composite view projection', () => {
    it('projects session status counts and resync flags', () => {
        const status = projectSessionStatus(dto, { ...view, needsResync: true, resyncReason: 'event_gap' })
        expect(status).toEqual({
            sessionId: 's1',
            active: true,
            thinking: true,
            needsResync: true,
            resyncReason: 'event_gap',
            epoch: 2,
            lastSeq: 10,
            activeTurnId: 'turn1',
            activeTurnStatus: 'running',
            pendingPermissionCount: 3,
            pendingQuestionCount: 2,
            pendingRequestsCount: 5,
            backgroundTaskCount: 2,
            derivedToolWork: true,
            streamCount: 1,
            permissionMode: 'plan',
            interactionMode: 'plan',
            state: 'running'
        })

        const idle = projectSessionStatus({ id: 's2' }, null)
        expect(idle).toMatchObject({ sessionId: 's2', active: false, thinking: false, pendingRequestsCount: 0, backgroundTaskCount: 0, streamCount: 0, activeTurnId: null, state: null })
    })

    it('keeps the authoritative epoch/lastSeq when the wasm view has not seated them yet (or live events moved ahead)', () => {
        // applySnapshotStateJson creates the session without epoch/lastSeq.
        const notSeated = projectSessionStatus({ ...dto, epoch: 3, lastSeq: 12 }, { sessionId: 's1', epoch: 0, lastSeq: 0 })
        expect(notSeated).toMatchObject({ epoch: 3, lastSeq: 12 })
        expect(projectSession({ ...dto, epoch: 3, lastSeq: 12 }, { sessionId: 's1', epoch: 0, lastSeq: 0 }).seq).toBe(12)
        expect(projectSessionSummary({ ...dto, epoch: 3, lastSeq: 12 }, { sessionId: 's1', epoch: 0, lastSeq: 0 }).contentRevision).toBe(12)

        // Conversely, live events advance the view past a stale cached DTO.
        const advanced = projectSessionStatus({ ...dto, epoch: 1, lastSeq: 2 }, { ...view, epoch: 2, lastSeq: 9 })
        expect(advanced).toMatchObject({ epoch: 2, lastSeq: 9 })
        expect(projectSession({ ...dto, epoch: 1, lastSeq: 2 }, { ...view, epoch: 2, lastSeq: 9 }).seq).toBe(9)
        expect(projectSessionSummary({ ...dto, epoch: 1, lastSeq: 2 }, { ...view, epoch: 2, lastSeq: 9 }).contentRevision).toBe(9)
    })

    it('lets whichever of the DTO and the view read further say whether a turn is open', () => {
        // A list row read just before a prompt was dispatched says no turn; the
        // view has since applied the turn's start. The spinner must come on and stay on.
        const beforeDispatch = { ...dto, thinking: false, lastSeq: 9 }
        expect(projectSessionStatus(beforeDispatch, { ...view, lastSeq: 10 })).toMatchObject({ thinking: true, activeTurnId: 'turn1' })
        expect(projectSessionSummary(beforeDispatch, { ...view, lastSeq: 10 }).thinking).toBe(true)

        // A row that still shows a turn the view has seen the end of: the spinner goes off.
        const endedInView = { ...view, lastSeq: 12, activeTurn: null, state: 'idle', streams: [] }
        expect(projectSessionStatus({ ...dto, thinking: true, activeTurnId: 'turn1', lastSeq: 11 }, endedInView)).toMatchObject({ thinking: false, activeTurnId: null })
        expect(projectSessionSummary({ ...dto, thinking: true, activeTurnId: 'turn1', lastSeq: 11 }, endedInView).thinking).toBe(false)

        // A dispatched prompt whose turn has not started is kept, whatever the view read since.
        const dispatched = { ...dto, thinking: true, activeTurnId: undefined, activeTurnStartedAt: 1300, lastSeq: 9 }
        expect(projectSessionStatus(dispatched, { ...view, lastSeq: 10, activeTurn: null })).toMatchObject({ thinking: true, activeTurnStatus: 'running' })

        // A row that is not behind the view still decides, as before: an explicit `thinking: false`
        // beats a view that shows a turn and has read no further than the row.
        expect(projectSessionStatus({ ...dto, thinking: false }, view).thinking).toBe(false)
        // And another epoch's positions are not compared.
        expect(projectSessionStatus({ ...dto, thinking: false, epoch: 1 }, { ...view, epoch: 2 }).thinking).toBe(false)
    })

    it('a row of a session that was never opened says from the hub DTO alone whether it is running', () => {
        // The old Web read a list row's spinner from a snapshot view, which it
        // only had for sessions it had opened; the hub now states the live turn
        // on the row itself.
        const running = { ...dto, thinking: true, activeTurnId: 'turn7', activeTurnStatus: 'running', activeTurnStartedAt: 1300 }
        expect(projectSessionStatus(running, null)).toMatchObject({ thinking: true, activeTurnId: 'turn7', activeTurnStatus: 'running' })
        expect(projectSessionSummary(running, null)).toMatchObject({ thinking: true, activeAt: 1300 })
        expect(projectSession(running, null)).toMatchObject({ thinking: true, activeTurnStartedAt: 1300 })

        const idle = { ...dto, thinking: false, activeTurnId: undefined, activeTurnStartedAt: undefined }
        expect(projectSessionStatus(idle, null)).toMatchObject({ thinking: false, activeTurnId: null })
        expect(projectSessionSummary(idle, null).thinking).toBe(false)
    })

    it('keeps the two pin scopes apart: a global pin lives in the metadata and never reads as a project pin', () => {
        // The old Web pins in two scopes and the page offers them as two
        // separate buttons; on the hub only `pinned` is a column, the global
        // scope is a metadata key written by the bridge.
        const globallyPinned = { ...dto, pinned: false, pinnedAt: undefined, metadata: { ...dto.metadata, globalPinned: true } }
        expect(projectSessionSummary(globallyPinned, view, ctx)).toMatchObject({ pinned: false, globalPinned: true })
        expect(projectSession(globallyPinned, view, ctx)).toMatchObject({ pinned: false, globalPinned: true })

        // A project pin is not a global one, and a truthy value that is not `true` is not either.
        expect(projectSessionSummary({ ...dto, metadata: { ...dto.metadata, globalPinned: 'yes' } }, view, ctx)).toMatchObject({ pinned: true, globalPinned: false })
        expect(projectSessionSummary({ ...dto, metadata: { ...dto.metadata, globalPinned: false } }, view, ctx)).toMatchObject({ pinned: true, globalPinned: false })
    })

    it('projectSessionView returns summary/session/messages/tools/permissions/questions/status', () => {
        const composite = projectSessionView(view, dto, ctx)
        expect(composite).not.toBeNull()
        expect(composite!.sessionId).toBe('s1')
        expect(composite!.summary.id).toBe('s1')
        expect(composite!.session.id).toBe('s1')
        expect(composite!.messages).toHaveLength(3)
        expect(composite!.tools).toHaveLength(2)
        expect(composite!.permissions.map((p) => p.id)).toEqual(['p1', 'p2', 'p3'])
        expect(composite!.questions.map((q) => q.id)).toEqual(['q1', 'q2'])
        expect(composite!.agentState).toBe(composite!.session.agentState)
        expect(composite!.status.pendingPermissionCount).toBe(3)
        expect(composite!.raw.sessionId).toBe('s1')
    })

    it('synthesizes a minimal DTO from the view when no SessionDto is cached', () => {
        const composite = projectSessionView({ sessionId: 'solo', title: 'Solo title', epoch: 3, lastSeq: 4, messages: [{ id: 'm', role: 'user', text: 'hi', timestamp: 1 }] }, null)
        expect(composite).not.toBeNull()
        expect(composite!.sessionId).toBe('solo')
        expect(composite!.summary.id).toBe('solo')
        expect(composite!.summary.metadata.name).toBe('Solo title')
        expect(composite!.status.epoch).toBe(3)
        expect(composite!.status.lastSeq).toBe(4)
        expect(composite!.messages[0]?.text).toBe('hi')
    })

    it('returns null for non-object views', () => {
        expect(projectSessionView(null, dto)).toBeNull()
        expect(projectSessionView('bad', dto)).toBeNull()
        expect(projectSessionView([], dto)).toBeNull()
    })
})
// ---------------------------------------------------------------------------
// W1.6 — legacy raw families, tool message synthesis, goal mapping, page order
// ---------------------------------------------------------------------------

import {
    projectThreadGoal,
    projectToolCallMessage,
    projectToolImages,
    projectToolMessages,
    projectToolResultMessage
} from './projections'
import {
    legacyCodexGoalFixture,
    legacyCodexToolCallFixture,
    legacyCodexToolResultFixture,
    legacyEventCompactFixture,
    legacyEventErrorFixture,
    legacyOutputToolResultFixture,
    legacyOutputToolUseFixture,
    legacyRawUnwrappedOutputFixture
} from './__fixtures__/protocol-events'

describe('W1.6 legacy three-family raw history through the old normalizer', () => {
    const asLegacy = (row: ReturnType<typeof projectMessageRow>): DecryptedMessage => row as unknown as DecryptedMessage

    it('output family: tool_use + tool_result rows become old tool-call / tool-result blocks', () => {
        const useRow = projectMessageRow(legacyOutputToolUseFixture)
        expect(useRow).toMatchObject({ id: 'legacy-output-tool', seq: 11, role: 'assistant' })
        expect(useRow.text).toBe('Let me read that file.')
        const useNorm = normalizeDecryptedMessage(asLegacy(useRow))
        expect(useNorm).not.toBeNull()
        expect(useNorm!.content).toEqual([
            { type: 'text', text: 'Let me read that file.', uuid: 'msg_legacy_1', parentUUID: null },
            { type: 'tool-call', id: 'toolu_legacy_1', name: 'Read', input: { file_path: '/tmp/a.ts' }, description: null, uuid: 'msg_legacy_1', parentUUID: null }
        ])

        const resultRow = projectMessageRow(legacyOutputToolResultFixture)
        const resultNorm = normalizeDecryptedMessage(asLegacy(resultRow))
        expect(resultNorm).not.toBeNull()
        expect(resultNorm!.role).toBe('agent')
        expect(resultNorm!.content).toEqual([
            {
                type: 'tool-result',
                tool_use_id: 'toolu_legacy_1',
                content: 'export const x = 1',
                is_error: false,
                uuid: 'msg_legacy_2',
                parentUUID: null,
                permissions: undefined
            }
        ])
    })

    it('codex family: tool-call / tool-call-result / thread-goal-updated normalize', () => {
        const callNorm = normalizeDecryptedMessage(asLegacy(projectMessageRow(legacyCodexToolCallFixture)))
        expect(callNorm).not.toBeNull()
        expect(callNorm!.content).toEqual([
            { type: 'tool-call', id: 'codex_call_1', name: 'Write', input: { path: '/tmp/b.ts', content: 'x' }, description: 'write b.ts', nativeTitle: null, nativeKind: null, uuid: 'legacy-codex-call', parentUUID: null }
        ])
        const resultNorm = normalizeDecryptedMessage(asLegacy(projectMessageRow(legacyCodexToolResultFixture)))
        expect(resultNorm).not.toBeNull()
        expect(resultNorm!.content).toEqual([
            { type: 'tool-result', tool_use_id: 'codex_call_1', content: { ok: true }, is_error: false, uuid: 'legacy-codex-result', parentUUID: null }
        ])
        const goalNorm = normalizeDecryptedMessage(asLegacy(projectMessageRow(legacyCodexGoalFixture)))
        expect(goalNorm).not.toBeNull()
        expect(goalNorm!.role).toBe('event')
        expect(goalNorm!.content).toMatchObject({ type: 'thread-goal-updated', goal: { objective: 'ship W1.6', status: 'active' } })
    })

    it('event family: error / compact-summary pass through; assistant alias normalizes', () => {
        const errorNorm = normalizeDecryptedMessage(asLegacy(projectMessageRow(legacyEventErrorFixture)))
        expect(errorNorm).toMatchObject({ role: 'event', content: { type: 'error', message: 'rate limited' } })
        const compactNorm = normalizeDecryptedMessage(asLegacy(projectMessageRow(legacyEventCompactFixture)))
        expect(compactNorm).toMatchObject({ role: 'event', content: { type: 'compact-summary', summary: 'compacted context' } })
        // The `assistant` wrapper role (produced by MessageDto rows) is rewritten
        // to `agent` so the old normalizer does not fall back to JSON text.
        const aliasRow = projectMessageRow(legacyCodexToolCallFixture)
        expect((aliasRow.content as { role: string }).role).toBe('agent')
        expect((legacyCodexToolCallFixture.content.raw as { role: string }).role).toBe('assistant')
    })

    it('raw fallback without an outer role wrapper is wrapped for the old normalizer', () => {
        const row = projectMessageRow(legacyRawUnwrappedOutputFixture)
        expect(row.text).toBe('unwrapped legacy text')
        const norm = normalizeDecryptedMessage(asLegacy(row))
        expect(norm).toMatchObject({ role: 'agent', content: [{ type: 'text', text: 'unwrapped legacy text' }] })
    })
})

describe('K1-3 contract: protocol fields are read, never approximated', () => {
    it('readState is the hub read state — watermark, manual-unread flag and version as stated', () => {
        const readDto = { ...dto, lastReadSeq: 7, manualUnread: true, readStateVersion: 42 }
        expect(projectSessionSummary(readDto, null).readState).toEqual({ readRevision: 7, manualUnread: true, version: 42 })
        expect(projectSession(readDto, null).readState).toEqual({ readRevision: 7, manualUnread: true, version: 42 })
        expect(normalizeSessionDto(readDto)).toMatchObject({ lastReadSeq: 7, manualUnread: true, readStateVersion: 42 })
    })

    it('contentRevision is the hub transcriptSeq (clamped to the head), not the event-log head', () => {
        const withTranscript = { ...dto, lastSeq: 100, transcriptSeq: 40 }
        expect(projectSessionSummary(withTranscript, { ...view, lastSeq: 100 }).contentRevision).toBe(40)
        expect(projectSession(withTranscript, null).contentRevision).toBe(40)
        // An older hub that states no transcriptSeq: the head stands.
        expect(projectSessionSummary({ ...dto, lastSeq: 100 }, null).contentRevision).toBe(100)
    })

    it('unreadCount comes from the hub row as stated', () => {
        expect(projectSessionListItem({ ...dto, unreadCount: 3, lastSeq: 99, lastReadSeq: 0 }).unreadCount).toBe(3)
        expect(projectSessionListItem({ ...dto, unreadCount: 0, lastSeq: 99, lastReadSeq: 99 }).unreadCount).toBe(0)
    })

    it('active and thinking follow the hub availability and turn fields', () => {
        const unavailable = { ...dto, thinking: true, activeTurnId: 'turn7', availability: { state: 'unavailable', reason: 'machine_offline' } }
        expect(projectSessionSummary(unavailable, null).active).toBe(false)
        const ready = { ...dto, availability: { state: 'ready' } }
        expect(projectSessionSummary(ready, null).active).toBe(true)
        const turn = { ...dto, thinking: true, activeTurnId: 'turn9', activeTurnStatus: 'running', activeTurnStartedAt: 4321 }
        expect(projectSessionSummary(turn, null)).toMatchObject({ thinking: true, activeAt: 4321 })
        expect(projectSession(turn, null)).toMatchObject({ thinking: true, activeTurnStartedAt: 4321 })
    })
})

describe('W1.6 tool message synthesis (ToolCallRecord → old tool_use/tool_result rows)', () => {
    const tool = {
        callId: 'c1', name: 'Bash', title: 'Run tests', kind: 'execute',
        status: 'in_progress', input: { command: 'pnpm test' }
    }

    it('projects a stable tool-call row and only adds a result once terminal', () => {
        const call = projectToolCallMessage(tool, 1000)
        expect(call).toMatchObject({ id: 'tool-call:c1', seq: null, localId: null, createdAt: 1000, invokedAt: null, role: 'assistant' })
        expect(call!.content).toEqual({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    uuid: 'c1',
                    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'pnpm test' } }] }
                }
            }
        })
        expect(projectToolMessages(tool, 1000).map((row) => row.id)).toEqual(['tool-call:c1'])
        expect(projectToolResultMessage(tool, 1000)).toBeNull()

        const done = projectToolMessages({ ...tool, status: 'completed', output: 'PASS' }, 1200)
        expect(done.map((row) => row.id)).toEqual(['tool-call:c1', 'tool-result:c1'])
        expect(done[1]!.content).toEqual({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'user',
                    uuid: 'c1',
                    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'PASS', is_error: false }] }
                }
            }
        })
    })

    it('maps failed/cancelled/interrupted statuses and survives the old normalizer', () => {
        const failed = projectToolResultMessage({ ...tool, status: 'failed', error: 'boom' }, 10)
        expect(failed!.content).toMatchObject({
            content: { data: { message: { content: [{ type: 'tool_result', content: 'boom', is_error: true }] } } }
        })
        const cancelled = projectToolResultMessage({ ...tool, status: 'cancelled' }, 10)
        expect(cancelled!.content).toMatchObject({
            content: { data: { message: { content: [{ type: 'tool_result', content: 'cancelled', is_error: false }] } } }
        })
        const interrupted = projectToolResultMessage({ ...tool, status: 'interrupted', output: 'partial' }, 10)
        expect(interrupted!.content).toMatchObject({
            content: { data: { message: { content: [{ type: 'tool_result', content: 'partial', is_error: false }] } } }
        })
        expect(projectToolResultMessage({ callId: '' }, 10)).toBeNull()
        expect(projectToolCallMessage(null, 10)).toBeNull()

        // Old normalizer produces tool-call + tool-result blocks consumable by the reducer.
        const asLegacy = (row: ReturnType<typeof projectMessageRow>): DecryptedMessage => row as unknown as DecryptedMessage
        const callNorm = normalizeDecryptedMessage(asLegacy(projectToolCallMessage(tool, 1)! as never))
        expect((callNorm!.content as Array<Record<string, unknown>>)[0]).toMatchObject({ type: 'tool-call', id: 'c1', name: 'Bash' })
        const resultNorm = normalizeDecryptedMessage(asLegacy(projectToolResultMessage({ ...tool, status: 'failed', error: 'boom' }, 2)! as never))
        expect((resultNorm!.content as Array<Record<string, unknown>>)[0]).toMatchObject({ type: 'tool-result', tool_use_id: 'c1', content: 'boom', is_error: true })
    })
})

describe('W1.6 goal mapping + REST page ordering', () => {
    it('maps GoalRecord status/fields onto the legacy ThreadGoal shape', () => {
        expect(projectThreadGoal({
            goalId: 'g1', threadId: 't1', objective: 'ship', status: 'budget_limited',
            tokenBudget: 100, tokensUsed: 42, timeUsedSeconds: 9, createdAt: 1, updatedAt: 2
        })).toEqual({
            threadId: 't1', objective: 'ship', status: 'budgetLimited', tokenBudget: 100,
            tokensUsed: 42, timeUsedSeconds: 9, createdAt: 1, updatedAt: 2
        })
        expect(projectThreadGoal({ goalId: 'g2', objective: 'x', status: 'usage_limited' })!.status).toBe('usageLimited')
        expect(projectThreadGoal(null)).toBeNull()
        expect(projectThreadGoal({})).toBeNull()
    })

    it('projectMessages stable-sorts rows by legacy timeline position and dedupes nothing', () => {
        const rows = [
            { id: 'm3', seq: 3, role: 'assistant', content: { type: 'text', text: 'third' }, createdAt: 300 },
            { id: 'm1', seq: 1, role: 'user', content: { type: 'text', text: 'first' }, createdAt: 100 },
            { id: 'm2', seq: 2, role: 'assistant', content: { type: 'text', text: 'second' }, createdAt: 200 }
        ]
        expect(projectMessages(rows).map((m) => m.id)).toEqual(['m1', 'm2', 'm3'])
        // Same createdAt ties break by seq then id; rows lacking both keep input order.
        const tied = [
            { id: 'b', seq: 2, role: 'assistant', content: { type: 'text', text: 'b' }, createdAt: 100 },
            { id: 'a', seq: 1, role: 'assistant', content: { type: 'text', text: 'a' }, createdAt: 100 }
        ]
        expect(projectMessages(tied).map((m) => m.id)).toEqual(['a', 'b'])
        const unkeyed = [{ id: 'z', role: 'assistant', content: { type: 'text', text: 'z' } }, { id: 'a', role: 'assistant', content: { type: 'text', text: 'a' } }]
        expect(projectMessages(unkeyed).map((m) => m.id)).toEqual(['z', 'a'])
    })
})

describe('a prompt the hub gave up on', () => {
    it('is no row of the conversation once cancelled: the old hub deleted it, so a page never brings it back', () => {
        const rows = [
            { id: 'kept-1', seq: 1, role: 'user', content: { type: 'text', text: 'a' }, createdAt: 100, invokedAt: 101, deliveryState: 'invoked' },
            { id: 'gone', seq: 2, role: 'user', content: { type: 'text', text: 'b' }, createdAt: 200, invokedAt: null, deliveryState: 'cancelled' },
            { id: 'kept-2', seq: 3, role: 'user', content: { type: 'text', text: 'c' }, createdAt: 300, invokedAt: null, deliveryState: 'queued' }
        ]
        const list = projectMessages(rows)
        expect(list.map((m) => m.id)).toEqual(['kept-1', 'kept-2'])
    })

    it('is settled when the agent took it, whatever state it was left in', () => {
        const item = projectMessageRow({ id: 'm', seq: 5, role: 'user', content: { type: 'text', text: 'ran' }, createdAt: 10, invokedAt: 11, deliveryState: 'lost' })
        expect(item.status).toBe('sent')
        expect(item.deliveryState).toBeUndefined()
        expect(item.deliveryVerdict).toBeUndefined()
    })

    it('shows an image a tool returned as the generated-image row of the file the hub keeps it as', () => {
        const tool = {
            callId: 'c9',
            name: 'Read',
            status: 'completed',
            output: [
                { type: 'text', text: 'the screenshot' },
                { type: 'image', source: { type: 'file', file_id: 'file_imgabc', media_type: 'image/png' }, image_id: 'file_imgabc', file_name: 'Read-49779094.png' },
                { type: 'image', source: { type: 'base64', data: 'iVBORw0KGgo=', media_type: 'image/png' } }
            ]
        }
        const rows = projectToolImages(tool, 1300, 'codex')
        expect(rows.map((row) => row.id)).toEqual(['image:c9:file_imgabc'])
        expect(rows[0]!.createdAt).toBe(1301)
        expect(rows[0]!.invokedAt).toBeNull()
        expect(rows[0]!.content).toEqual({
            role: 'agent',
            content: {
                type: 'codex',
                data: {
                    type: 'generated-image',
                    imageId: 'file_imgabc',
                    id: 'file_imgabc',
                    fileName: 'Read-49779094.png',
                    mimeType: 'image/png',
                    source: { ingress: 'tool_result', toolCallId: 'c9', toolName: 'Read' }
                }
            },
            meta: { sentFrom: 'cli' }
        })
        // The same picture in another call is its own row; no output, no rows.
        expect(projectToolImages({ ...tool, callId: 'c10' }, 1, 'codex').map((row) => row.id)).toEqual(['image:c10:file_imgabc'])
        expect(projectToolImages({ ...tool, output: 'text only' }, 1, 'codex')).toEqual([])
        expect(projectToolImages({ callId: 'c11' }, 1, 'codex')).toEqual([])
    })
})

describe('artifact.image projection', () => {
    it('shows an assistant image as the generated-image row of the file the hub kept it as', () => {
        const row = projectArtifactImage(
            { imageId: 'file_imgabc', fileName: 'image-49779094.png', mimeType: 'image/png', source: { type: 'file', file_id: 'file_imgabc', media_type: 'image/png' } },
            'codex'
        )
        expect(row).toEqual({
            id: 'image:file_imgabc',
            content: {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: { type: 'generated-image', imageId: 'file_imgabc', id: 'file_imgabc', fileName: 'image-49779094.png', mimeType: 'image/png' }
                },
                meta: { sentFrom: 'cli' }
            }
        })
        // A media artifact (video/audio) keeps its type: the old card picks the renderer by MIME.
        expect(projectArtifactImage({ imageId: 'file_vid1', fileName: 'clip.mp4', mimeType: 'video/mp4' }, 'codex')?.content)
            .toMatchObject({ content: { data: { type: 'generated-image', imageId: 'file_vid1', mimeType: 'video/mp4' } } })
        // No image id, nothing to show.
        expect(projectArtifactImage({ fileName: 'x.png' }, 'codex')).toBeNull()
        expect(projectArtifactImage(null, 'codex')).toBeNull()
    })
})
