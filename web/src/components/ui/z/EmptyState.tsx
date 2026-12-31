import type { ReactNode } from 'react'

/** Centered empty/error/loading row used by popups and tab panels. */
export function EmptyState({ icon, title, description, action, className = '' }: {
    icon?: ReactNode
    title: ReactNode
    description?: ReactNode
    action?: ReactNode
    className?: string
}) {
    return (
        <div className={`flex flex-col items-center justify-center gap-1.5 px-4 py-6 text-center ${className}`}>
            {icon ? <div className="text-[var(--z-fg-subtle)]">{icon}</div> : null}
            <div className="text-ui-base font-medium text-[var(--z-fg)]">{title}</div>
            {description ? <div className="max-w-64 text-ui-sm text-[var(--z-fg-subtle)]">{description}</div> : null}
            {action ? <div className="mt-1">{action}</div> : null}
        </div>
    )
}
