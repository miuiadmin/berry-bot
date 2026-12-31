import type { ReactNode } from 'react'

export type NoticeTone = 'warning' | 'success'

/** Shared compact notice card used for model errors/fallbacks (same card shell as change summaries). */
export function NoticeCard(props: {
    testId: string
    role?: 'status' | 'alert'
    tone?: NoticeTone
    icon: ReactNode
    title: ReactNode
    subtitle?: ReactNode
    dataState?: string
    children?: ReactNode
}) {
    const accent = props.tone === 'success'
        ? 'text-[var(--app-badge-success-text)]'
        : 'text-[var(--app-badge-warning-text)]'
    const role = props.role ?? 'status'
    return (
        <div data-testid={props.testId} data-state={props.dataState} className="px-3 pt-3">
            <div
                role={role}
                aria-live={role === 'alert' ? 'assertive' : 'polite'}
                className="mx-auto flex w-full max-w-content min-w-0 items-start gap-2.5 rounded-xl border border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-3 py-2.5 text-ui-base text-[var(--app-fg)]"
            >
                <span className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center ${accent}`}>
                    {props.icon}
                </span>
                <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="min-w-0 truncate font-medium">{props.title}</span>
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
