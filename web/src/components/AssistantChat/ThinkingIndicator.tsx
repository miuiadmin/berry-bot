import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { I18nContext } from '@/lib/i18n-context'
import { useHubClock } from '@/lib/app-context'
import { formatRunningWorkDuration } from '@/lib/workDuration'
import { BerryOrbs } from './BerryOrbs'
import { useOptionalHappyChatContext } from './context'

// The outgoing row owns the light until its prompt enters the runtime. A busy
// heartbeat can arrive first; never put the same light on the preceding reply.
export const SuppressReplyLightContext = createContext(false)
export const replyCaption = 'font-sans text-xs font-normal leading-none tabular-nums'

const WORKING_TICK_MS = 1000

const FALLBACK_LABELS: Record<string, string> = {
    'chat.loading.working': 'Working',
    'chat.history.duration.day': 'd',
    'chat.history.duration.hour': 'h',
    'chat.history.duration.minute': 'm',
    'chat.history.duration.second': 's',
}

function fallbackTranslate(key: string, params?: Record<string, string | number>): string {
    let text = FALLBACK_LABELS[key] ?? key
    if (params) {
        for (const [name, value] of Object.entries(params)) {
            text = text.replace(`{${name}}`, String(value))
        }
    }
    return text
}

/**
 * ZCode-style working indicator: an orb dot-matrix (rotating sphere that
 * gathers into a dotted letter B), a gradient-sweep "Working" label and an
 * up-to-the-second elapsed clock. Shown at the bottom-left of the reply being
 * written (and pending row before the turn starts).
 */
export function ThinkingIndicator({
    className,
    startedAt,
}: {
    className?: string
    /** Epoch ms the turn started. Falls back to the chat context / mount time. */
    startedAt?: number | null
} = {}) {
    const i18n = useContext(I18nContext)
    const chatContext = useOptionalHappyChatContext()
    const hubClock = useHubClock()
    const locale = i18n?.locale ?? 'en'
    const t = i18n?.t ?? fallbackTranslate
    const startMs = startedAt ?? chatContext?.activeTurnStartedAt ?? null
    const maxElapsedRef = useRef(0)

    const readElapsed = (): number | null => {
        // A turn with no known start (e.g. the brief hand-off before
        // `turn.started`) gets no made-up timer. The timer starts from the
        // hub's start timestamp, so remounting/refreshing never resets it.
        if (startMs === null || !Number.isFinite(startMs) || startMs <= 0) return null
        const raw = Math.max(0, (hubClock?.now() ?? Date.now()) - startMs)
        // Calibration can only move the clock forward for the same turn.
        const next = Math.max(maxElapsedRef.current, raw)
        maxElapsedRef.current = next
        return next
    }
    const [elapsedMs, setElapsedMs] = useState<number | null>(() => readElapsed())

    useEffect(() => {
        const tick = () => setElapsedMs(readElapsed())
        tick()
        if (startMs === null) return
        const timer = window.setInterval(tick, WORKING_TICK_MS)
        return () => window.clearInterval(timer)
        // `startMs` is intentionally captured by this effect: a calibrated start
        // restarts the interval with the same elapsed baseline.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [startMs, hubClock])

    // A bare inline working row: the orbs logo and its clock are not a notice
    // and must not be boxed into a bordered card.
    return (
        <div
            data-testid="thinking-indicator"
            role="status"
            aria-live="polite"
            data-berry-working-indicator="true"
            data-berry-share-action="true"
            data-zcode-stream-animate="true"
            className={`inline-flex min-h-6 min-w-0 items-center gap-1.5 text-ui-base text-[var(--app-fg)]${className ? ` ${className}` : ''}`}
        >
            <span data-working-orbs-slot="true" className="flex size-4 shrink-0 items-center justify-center">
                <BerryOrbs />
            </span>
            <span className="animated-gradient-text animated-gradient-text-foreground min-w-0 truncate font-sans text-ui-base font-normal text-[var(--app-fg-subtle)]">
                {t('chat.loading.working')}
            </span>
            {elapsedMs !== null ? (
                <span
                    aria-hidden="true"
                    data-testid="working-elapsed"
                    className="shrink-0 font-mono text-ui-caption tabular-nums text-[var(--app-fg-subtlest)]"
                >
                    {formatRunningWorkDuration(elapsedMs, t, locale)}
                </span>
            ) : null}
        </div>
    )
}
