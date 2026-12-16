import { isKnownFlavor } from '@berry/protocol'
import { ApiError, apiErrorMessage, type ApiTimeoutError } from '@/api/client'
import { SESSION_LIFECYCLE_RESUMING } from '@berry/protocol/sessionLifecycle'
import type { Session } from '@/types/api'

type Translate = (key: string, params?: Record<string, string | number>) => string

/** What is said of a resume (or a reopen) that did not happen. */
export type ResumeFailure = {
    /** Of the notice. */
    title: string
    body: string
    /** What stands in place of the message that was to be sent once the session was back. */
    message: string
    /** What kept it from happening: the hub's own code when it refused. */
    code: 'resume_unavailable' | 'no_machine_online' | 'resume_failed' | 'unreachable' | 'no_answer'
}

/**
 * A session that was offline was to be resumed — by "resume and send", or by a message sent to it — and
 * was not. What is said of it is in the page's words and says what kept it from happening: the session
 * cannot be resumed as it is, its machine is offline, the server could not be reached, or the hub refused
 * for a reason of its own (its sentence then). Not the HTTP status line, and not that the session is
 * archived: an archived session is the case where nothing was asked of the hub at all.
 */
export function resumeFailure(error: unknown, t: Translate): ResumeFailure {
    if (error instanceof ApiError) {
        if (error.code === 'resume_unavailable') {
            return {
                title: t('resume.failed.unavailable'),
                body: t('resume.failed.unavailableBody'),
                message: t('chat.sendError.resumeUnavailable'),
                code: 'resume_unavailable',
            }
        }
        if (error.code === 'no_machine_online') {
            return {
                title: t('resume.failed.noMachine'),
                body: t('resume.failed.noMachineBody'),
                message: t('chat.sendError.resumeNoMachine'),
                code: 'no_machine_online',
            }
        }
        // The hub refused and said why: its own sentence, without the envelope.
        return {
            title: t('resume.failed.title'),
            body: apiErrorMessage(error, t('dialog.error.default')),
            message: t('chat.sendError.resumeFailed'),
            code: 'resume_failed',
        }
    }
    if (error instanceof Error && error.name === 'ApiTimeoutError') {
        const timeout = error as ApiTimeoutError
        return {
            title: t('resume.failed.title'),
            body: t('request.noAnswer', { seconds: Math.round(timeout.timeoutMs / 1000) }),
            message: t('chat.sendError.resumeFailed'),
            code: 'no_answer',
        }
    }
    if (error instanceof TypeError) {
        return {
            title: t('resume.failed.title'),
            body: t('request.unreachable'),
            message: t('chat.sendError.resumeUnreachable'),
            code: 'unreachable',
        }
    }
    return {
        title: t('resume.failed.title'),
        body: error instanceof Error && error.message.trim() ? error.message : t('dialog.error.default'),
        message: t('chat.sendError.resumeFailed'),
        code: 'resume_failed',
    }
}

/** Transport liveness alone cannot tell whether the agent process has stopped. */
/**
 * Whether the hub is opening this session right now (`metadata.resumingSince`, `SESSION_LIFECYCLE_RESUMING`).
 *
 * The fact used to exist only in the response of the request that started the resume, so a page that reloaded while the
 * hub was working called the session stopped. It is durable now, which is what this reads.
 */
export function isResumeInFlight(metadata: Session['metadata'] | null | undefined): boolean {
    return typeof metadata?.resumingSince === 'number'
        || metadata?.lifecycleState === SESSION_LIFECYCLE_RESUMING
}

export function inactiveSessionBannerKey(session: Pick<Session, 'active' | 'metadata'>, checking: boolean, resumable: boolean) {
    if (session.active) return null
    if (checking) return 'session.inactive.checking'
    if (isResumeInFlight(session.metadata)) return 'session.inactive.resuming'
    if (session.metadata?.lifecycleState === 'archived') {
        return resumable ? 'session.inactive.autoResume' : 'session.inactive.cannotResume'
    }
    return resumable ? 'session.inactive.disconnectedResume' : 'session.inactive.disconnected'
}

/** Agent thread id used by hub `resolveAgentResumeId`, flavor-specific.
 *  Mirrors hub: cross-flavor ids are ignored to avoid the web layer claiming a
 *  session is resumable when the hub will only honor the current flavor's id.
 */
export function resolveAgentSessionIdFromMetadata(
    metadata: Session['metadata'] | null | undefined,
): string | undefined {
    if (!metadata) {
        return undefined
    }
    const flavor = isKnownFlavor(metadata.flavor) ? metadata.flavor : 'claude'
    switch (flavor) {
        case 'agy': return metadata.agySessionId ?? undefined
        case 'codex': return metadata.codexSessionId ?? undefined
        case 'gemini': return metadata.geminiSessionId ?? undefined
        case 'opencode': return metadata.opencodeSessionId ?? undefined
        case 'grok': return metadata.grokSessionId ?? undefined
        case 'cursor': return metadata.cursorSessionId ?? undefined
        case 'kimi': return metadata.kimiSessionId ?? undefined
        case 'copilot': return metadata.copilotSessionId ?? undefined
        case 'pi': return metadata.piSessionId ?? undefined
        case 'dsh': return metadata.dshSessionId ?? undefined
        // Hermes persists gateway sessions in its daemon state store; Berry Bot
        // resumes through ACP `session/resume` keyed by hermesSessionId.
        // Mirrors hub resolveAgentResumeId: never fall through to a stale
        // cross-flavor id (the default claude branch would otherwise hide
        // the Reopen affordance for every archived Hermes session).
        case 'hermes': return metadata.hermesSessionId ?? undefined
        // Berry persists sessions in its own SQLite store; same resume shape.
        case 'berry': return metadata.berrySessionId ?? undefined
        // ZCode persists sessions in the bridge's lazy id store; same resume
        // shape (ACP `session/resume` keyed by zcodeSessionId — lazy ids are
        // stable across bridge restarts).
        case 'zcode': return metadata.zcodeSessionId ?? undefined
        default: return metadata.claudeSessionId ?? undefined
    }
}

/**
 * Whether an inactive session can be activated via resume (or fresh spawn on first send).
 * Matches hub: resume with agent id, or fresh spawn when path exists, no agent id, no user messages.
 * Claude and Codex with messages but no flavor-specific id may attempt the
 * hub-authoritative stored-message recovery path; the hub still rejects logs
 * without a safe resume id.
 *
 * Cursor: definitive `onDisk: false` still blocks. Probe failure / unknown
 * (`undefined`) must NOT be treated as missing data — allow reopen and show
 * honest messaging (#1084).
 */
export function inactiveSessionCanResume(
    session: Session,
    userMessageCount: number,
    cursorChatOnDisk?: boolean,
): boolean {
    if (session.active) {
        return true
    }
    if (!session.metadata?.path) {
        return false
    }
    if (resolveAgentSessionIdFromMetadata(session.metadata)) {
        const flavor = isKnownFlavor(session.metadata.flavor) ? session.metadata.flavor : 'claude'
        if (flavor === 'cursor') {
            return cursorChatOnDisk !== false
        }
        return true
    }
    const flavor = isKnownFlavor(session.metadata.flavor) ? session.metadata.flavor : 'claude'
    if ((flavor === 'claude' || flavor === 'codex') && userMessageCount > 0) {
        return true
    }
    return userMessageCount === 0
}

export type CursorReopenGateReason = 'missing' | 'checking'

/**
 * UI gate for Cursor reopen. Only definitive `onDisk: false` disables reopen.
 * Probe errors / unknown status allow the attempt (soft-fail) with optional
 * unverified messaging.
 */
export function resolveCursorReopenGate(args: {
    applicable: boolean
    onDisk: boolean | undefined
    error: string | null
    isLoading: boolean
}): { disabledReason: CursorReopenGateReason | null; probeUnverified: boolean } {
    if (!args.applicable) {
        return { disabledReason: null, probeUnverified: false }
    }
    if (args.onDisk === false) {
        return { disabledReason: 'missing', probeUnverified: false }
    }
    if (args.onDisk === true) {
        return { disabledReason: null, probeUnverified: false }
    }
    if (args.error) {
        return { disabledReason: null, probeUnverified: true }
    }
    if (args.isLoading) {
        return { disabledReason: 'checking', probeUnverified: false }
    }
    return { disabledReason: 'checking', probeUnverified: false }
}
