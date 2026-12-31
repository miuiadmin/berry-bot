import type { ReactNode } from 'react'

export type NoticeTone = 'info' | 'warning' | 'success' | 'error'

function toneAccent(tone: NoticeTone): string {
    switch (tone) {
        case 'success':
            return 'text-[var(--app-badge-success-text)]'
        case 'warning':
            return 'text-[var(--app-badge-warning-text)]'
        case 'error':
            return 'text-[var(--app-badge-error-text)]'
        default:
            return 'text-[var(--app-fg-subtle)]'
    }
}

/**
 * Shared compact card frame. Every middle-of-the-conversation surface that is
 * not an assistant/user bubble — notices, system events, workflow rows, the
 * turn work header and the working indicator — uses these same chrome tokens
 * and geometry: one bordered, secondary-bg rounded box, an icon accent and a
 * title row with an optional subtitle/body.
 *
 * `card` is the usual two-line box; `pill` is the one-line height-5 variant
 * used inside status/action rows. This is presentation only: semantic
 * wrappers (e.g. NoticeCard) add their own role/ARIA/audit attributes.
 */
export function CompactCard(props: {
    testId?: string
    role?: 'status' | 'alert'
    ariaLive?: 'polite' | 'assertive' | 'off'
    tone?: NoticeTone
    density?: 'card' | 'pill'
    icon: ReactNode
    iconClassName?: string
    title: ReactNode
    titleClassName?: string
    subtitle?: ReactNode
    subtitleClassName?: string
    dataState?: string
    className?: string
    dataAttrs?: Record<string, string | undefined>
    children?: ReactNode
}) {
    const tone = props.tone ?? 'info'
    const density = props.density ?? 'card'
    const role = props.role ?? 'status'
    const ariaLive = props.ariaLive ?? (role === 'alert' ? 'assertive' : 'polite')
    const chrome = density === 'pill'
        ? 'inline-flex h-5 w-fit shrink-0 items-center gap-2 rounded-lg border border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-2 text-ui-base text-[var(--app-fg)]'
        : 'mx-auto flex w-full max-w-content min-w-0 items-start gap-2.5 rounded-xl border border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-3 py-2.5 text-ui-base text-[var(--app-fg)]'
    const iconSize = density === 'pill' ? 'flex shrink-0 items-center justify-center' : 'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center'
    return (
        <div
            data-testid={props.testId}
            data-state={props.dataState}
            role={role}
            aria-live={ariaLive}
            className={`${chrome}${props.className ? ` ${props.className}` : ''}`}
            {...props.dataAttrs}
        >
            <span className={`${iconSize} ${toneAccent(tone)}${props.iconClassName ? ` ${props.iconClassName}` : ''}`}>
                {props.icon}
            </span>
            <div className={density === 'pill' ? 'flex min-w-0 items-center gap-1.5' : 'min-w-0 flex-1'}>
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className={`min-w-0 break-words ${props.titleClassName ?? 'font-medium'}`}>{props.title}</span>
                    {props.subtitle ? (
                        <span className={`shrink-0 text-ui-sm font-normal text-[var(--app-fg-subtle)]${props.subtitleClassName ? ` ${props.subtitleClassName}` : ''}`}>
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
    )
}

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
    /** Let a card's title block fill the content column (e.g. two-line compaction cards). */
    titleClassName?: string
    subtitle?: ReactNode
    dataState?: string
    inline?: boolean
    className?: string
    children?: ReactNode
}) {
    const tone = props.tone ?? 'info'
    const outerClass = props.inline
        ? (props.className ?? 'min-w-0')
        : `px-3 pt-3${props.className ? ` ${props.className}` : ''}`
    return (
        <div className={outerClass}>
            <CompactCard
                testId={props.testId}
                role={props.role}
                ariaLive={props.ariaLive}
                tone={tone}
                icon={props.icon}
                title={props.title}
                titleClassName={props.titleClassName}
                subtitle={props.subtitle}
                dataState={props.dataState}
                dataAttrs={{
                    'data-notice-card': 'true',
                    'data-notice-tone': tone,
                }}
            >
{props.children}
            </CompactCard>
        </div>
    )
}