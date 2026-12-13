import type { ReactNode } from 'react'

/**
 * One strip of the top status column: full width, one line of text, in flow.
 *
 * It used to be six copies of `fixed top-0 left-0 right-0 … pt-[calc(env(safe-area-inset-top)+0.5rem)]`, written out
 * per banner, so every new banner was another chance to get the inset and the layering wrong. The safe-area inset is
 * taken once by `StatusStack`, not by the strips: a strip's own padding is only its text's breathing room.
 *
 * No `z-*`: a block in a column is not above anything. Nothing here may be positioned out of the column — if a status
 * ever has to float, it cannot be a strip of this stack, and the stack's test locks that down.
 */
const TONE: Record<StatusTone, string> = {
    // Routine: the line is catching up or re-establishing. The app's own banner colours.
    neutral: 'bg-[var(--app-banner-bg)] text-[var(--app-banner-text)] border-[var(--app-divider)]',
    // Alert-worthy but not an error: no network.
    warning: 'bg-amber-500 text-white border-amber-600',
    // Something failed.
    error: 'bg-red-500 text-white border-red-600',
}

export type StatusTone = 'neutral' | 'warning' | 'error'

export function StatusStrip({
    tone = 'neutral',
    role,
    testId,
    className = '',
    children,
}: {
    tone?: StatusTone
    /** `status` for something that simply is the case; `alert` for a failure the reader should not miss. */
    role?: 'status' | 'alert'
    testId: string
    className?: string
    children: ReactNode
}) {
    return (
        <div
            data-testid={testId}
            role={role}
            aria-live={role === 'alert' ? 'assertive' : role === 'status' ? 'polite' : undefined}
            className={`shrink-0 border-b text-center text-sm font-medium px-3 py-2 flex items-center justify-center gap-2 ${TONE[tone]} ${className}`}
        >
            {children}
        </div>
    )
}
