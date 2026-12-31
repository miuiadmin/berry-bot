import type { ReactNode } from 'react'

export type NoticeTone = 'info' | 'warning' | 'success' | 'error'

/**
 * Shared compact notice card: one shell for model errors/fallbacks, chat
 * system/event notices, compaction/goal cards and migration/branch banners.
 * `inline` drops the outer page padding so the card sits in the message column
 * or another padded host like the change-summary card.
 */
export function NoticeCard(props: {
    testId: string
    role?: 'status' | 'alert'
    ariaLive?: 'polite' | 'assertive'
    tone?: NoticeTone
    icon: ReactNode
    title: ReactNode
    subtitle?: ReactNode
    dataState?: string
    inline?: boolean
    className?: string
    children?: ReactNode
}) {
    const tone = props.tone ?? 'info'
    const accent = tone === 'success'
        ? 'text-[var(--app-badge-success-text)]'
        : tone === 'warning'
            ? 'text-[var(--app-badge-warning-text)]'
            : tone === 'error'
                ? 'text-[var(--app-badge-error-text)]'
                : 'text-[var(--app-fg-subtle)]'
    const role = props.role ?? 'status'
    const ariaLive = props.ariaLive ?? (role === 'alert' ? 'assertive' : 'polite')
    const outerClass = props.inline
        ? (props.className ?? 'min-w-0')
        : `px-3 pt-3${props.className ? ` ${props.className}` : ''}`
    return (
        <div className={outerClass}>
            <div
                data-testid={props.testId}
                data-state={props.dataState}
                data-notice-card="true"
                data-notice-tone={tone}
                role={role}
                aria-live={ariaLive}
                className="mx-auto flex w-full max-w-content min-w-0 items-start gap-2.5 rounded-xl border border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-3 py-2.5 text-ui-base text-[var(--app-fg)]"
            >
                <span className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center ${accent}`}>
                    {props.icon}
                </span>
                <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="min-w-0 break-words font-medium">{props.title}</span>
                        {props.subtitle ? (
                            <span className="shrink-0 text-ui-sm font-normal text-[var(--app-fg-subtle)]">
                                {props.subtitle}
                            </span>
                        ) : null}
                    </div>
                    {props.children ? (
                        <div className="mt-1 text-ui-sm text-[var(--app-fg-subtle)]">
                            {props.children}
                        </div>
                    ) : null}
                </div>
            </div>
        </div>
    )
}
