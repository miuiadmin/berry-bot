import type {
    SessionStatusActivityItemLike,
    SessionStatusLike,
    SessionStatusLineSegmentLike,
    SessionStatusSummaryLike
} from '@/core-bridge/projections'

const ACTIVE_BACKGROUND = new Set(['running', 'monitoring'])

function numberOr(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * Resolve the status panel model for either transport:
 * - core-bridge sessions already carry `session.status` (full derived status);
 * - legacy/old-mode sessions have no core view, so build a minimal status from
 *   the fields the old Session DTO/API already carries (thinking, todos,
 *   background tasks, pending requests, prompt wait).
 * The old shell used to lose the whole status panel when `session.status` was
 * absent; this keeps the panel visible in old mode without inventing a second
 * backend state source.
 */
export function resolveSessionStatus(session: unknown): SessionStatusLike | null {
    if (!session || typeof session !== 'object') return null
    const raw = session as Record<string, unknown>
    if (raw.status && typeof raw.status === 'object') {
        return raw.status as SessionStatusLike
    }
    if (raw.statusSummary && typeof raw.statusSummary === 'object') {
        return { summary: raw.statusSummary as SessionStatusSummaryLike }
    }
    const backgroundTasks = Array.isArray(raw.backgroundTasks) ? raw.backgroundTasks : []
    const taskItems: SessionStatusActivityItemLike[] = []
    let backgroundRunning = 0
    let backgroundWaiting = 0
    for (const [index, entry] of backgroundTasks.entries()) {
        if (!entry || typeof entry !== 'object') continue
        const task = entry as Record<string, unknown>
        const status = typeof task.status === 'string' ? task.status : ''
        const needsUserAction = task.needsUserAction === true || task.needs_user_action === true
        const waiting = needsUserAction || status === 'waiting' || status === 'blocked'
        if (waiting) backgroundWaiting += 1
        else if (ACTIVE_BACKGROUND.has(status) || !status) backgroundRunning += 1
        taskItems.push({
            id: typeof task.id === 'string' ? task.id : typeof task.taskId === 'string' ? task.taskId : `legacy-bg-${index}`,
            kind: typeof task.type === 'string' ? task.type : typeof task.kind === 'string' ? task.kind : 'background_task',
            title: typeof task.description === 'string' ? task.description : typeof task.title === 'string' ? task.title : undefined,
            command: typeof task.command === 'string' ? task.command : null,
            cwd: typeof task.cwd === 'string' ? task.cwd : null,
            status: status || 'running',
            phase: waiting ? 'waiting' : 'active',
            awaited: task.awaited === true,
            needsUserAction,
            startedAt: typeof task.startedAt === 'number' ? task.startedAt : typeof task.started_at === 'number' ? task.started_at : null,
            settledAt: typeof task.settledAt === 'number' ? task.settledAt : null,
            exitCode: typeof task.exitCode === 'number' ? task.exitCode : null
        })
    }
    const fallbackRunning = numberOr(raw.backgroundTaskCount, 0)
    if (backgroundRunning === 0 && fallbackRunning > 0 && taskItems.length === 0) {
        backgroundRunning = fallbackRunning
    }
    const todos = Array.isArray(raw.todos) ? raw.todos : []
    const planEntries = todos
        .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
        .map((entry, index) => ({
            id: typeof entry.id === 'string' ? entry.id : `legacy-todo-${index}`,
            content: typeof entry.content === 'string' ? entry.content : '',
            status: typeof entry.status === 'string' ? entry.status : 'pending'
        }))
    const tasksCompleted = planEntries.filter((entry) => entry.status === 'completed').length
    const foregroundRunning = raw.thinking === true
    const permissionsPending = numberOr(raw.pendingRequestsCount, 0)
    const promptWaitRaw = raw.promptWait && typeof raw.promptWait === 'object'
        ? raw.promptWait as Record<string, unknown>
        : null
    const promptWaiting = promptWaitRaw?.waiting === true
    const activity = foregroundRunning
        ? 'foreground'
        : (backgroundRunning > 0 || backgroundWaiting > 0)
            ? 'background'
            : permissionsPending > 0 || promptWaiting
                ? 'awaiting_human'
                : 'idle'
    const line: SessionStatusLineSegmentLike[] = [{ kind: 'activity', params: { activity } }]
    if (planEntries.length > 0) line.push({ kind: 'tasks', count: tasksCompleted, total: planEntries.length })
    if (backgroundRunning > 0) line.push({ kind: 'background', count: backgroundRunning })
    if (backgroundWaiting > 0) line.push({ kind: 'background', code: 'waiting', count: backgroundWaiting })
    if (permissionsPending > 0) line.push({ kind: 'wait', code: 'permission', count: permissionsPending })
    if (promptWaiting) line.push({ kind: 'wait', code: 'promptWait' })
    const summary: SessionStatusSummaryLike = {
        activity,
        foregroundRunning,
        backgroundRunning,
        backgroundWaiting,
        permissionsPending,
        tasksCompleted,
        tasksTotal: planEntries.length,
        line
    }
    const status: SessionStatusLike = {
        summary,
        items: taskItems
    }
    if (planEntries.length > 0) status.plan = { entries: planEntries }
    if (promptWaitRaw) {
        status.waiting = {
            permissions: [],
            questions: [],
            promptWait: {
                waiting: promptWaiting,
                reason: typeof promptWaitRaw.reason === 'string' ? promptWaitRaw.reason : null,
                since: typeof promptWaitRaw.since === 'number' ? promptWaitRaw.since : null
            }
        }
    }
    return status
}
