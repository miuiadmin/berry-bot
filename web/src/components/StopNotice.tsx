import type { I18nContextValue } from '@/lib/i18n-context'
export type StopPhase = 'stopping' | 'forcing' | 'stopped' | 'forced' | 'detached' | 'failed'

/** What a notice of a stop is said about. */
export type StopNoticeFacts = {
    phase: StopPhase
    /** Messages parked in the queue: sent, and the agent has not taken them. */
    parkedCount: number
    /** Scheduled tasks paused because their prompt was waiting. */
    pausedTasks: number
    /**
     * The stop failed because the line took its requests: it will be asked again on its own once the line
     * is back, which is worth saying, since the notice is to stay up meanwhile.
     */
    owed?: boolean
}

/** What the user can do from the notice. */
export type StopNoticeActions = {
    /** Ends the session's process now, without waiting. */
    force: () => void
    /** Asks for the stop again. */
    retry: () => void
    /** Sends what is parked. */
    send: () => void
}

export type StopNoticeView = {
    title: string
    body: string
    action?: { label: string; onClick: () => void }
    /** How long it stays up; null until the user closes it or it is done for. */
    durationMs: number | null
}

/** How long a notice that asks nothing of the user stays up. */
const LINGER_MS = {
    stopped: 2_000,
    forced: 8_000,
    detached: 8_000
} as const

type Translate = I18nContextValue['t']

/**
 * The floating notice of a stop, at each stage of it.
 *
 * While the stop is under way it says so and stays: the user asked for
 * something and is to see it being seen to, with the way to make it final at
 * hand. Once the session has stopped it says that, and if messages are parked
 * in the queue it says how many and offers to send them — and stays until they
 * are sent or it is closed, since that is the one thing left to decide.
 */
export function stopNoticeFor(facts: StopNoticeFacts, actions: StopNoticeActions, t: Translate): StopNoticeView {
    const { phase, parkedCount } = facts
    const withParked = (view: StopNoticeView): StopNoticeView => (parkedCount > 0
        ? {
            ...view,
            body: [view.body, t('stopNotice.stoppedParked', { count: parkedCount })].filter(Boolean).join(' '),
            action: { label: t('stopNotice.send'), onClick: actions.send },
            durationMs: null,
        }
        : view)

    switch (phase) {
        case 'stopping':
            return {
                title: t('stopNotice.stopping'),
                body: t('stopNotice.stoppingBody'),
                action: { label: t('stopNotice.force'), onClick: actions.force },
                durationMs: null,
            }
        case 'forcing':
            return { title: t('stopNotice.forcing'), body: '', durationMs: null }
        case 'stopped':
            return withParked({ title: t('stopNotice.stopped'), body: '', durationMs: LINGER_MS.stopped })
        case 'forced': {
            const paused = facts.pausedTasks > 0
                ? t('stopNotice.forcedTasks', { count: facts.pausedTasks })
                : ''
            return withParked({
                title: t('stopNotice.forced'),
                body: [t('stopNotice.forcedBody'), paused].filter(Boolean).join(' '),
                durationMs: LINGER_MS.forced,
            })
        }
        case 'detached':
            return withParked({
                title: t('stopNotice.detached'),
                body: t('stopNotice.detachedBody'),
                durationMs: LINGER_MS.detached,
            })
        case 'failed':
            return {
                title: t('stopNotice.failed'),
                body: facts.owed === true ? t('stopNotice.failedLineBody') : '',
                action: { label: t('stopNotice.retry'), onClick: actions.retry },
                durationMs: null,
            }
    }
}
