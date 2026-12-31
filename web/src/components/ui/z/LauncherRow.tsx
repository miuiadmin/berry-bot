import type { ReactNode } from 'react'

/** New-tab launcher entry: 48px icon block + title and hint. */
export function LauncherRow({ icon, title, description, onClick, className = '' }: {
    icon: ReactNode
    title: ReactNode
    description?: ReactNode
    onClick: () => void
    className?: string
}) {
    return (
        <button
            type="button"
            onClick={onClick}
            className={`flex min-w-0 items-center gap-3 rounded-xl px-3 py-2 text-left transition-colors hover:bg-[var(--z-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--z-ring)] ${className}`}
        >
            <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-[var(--z-secondary)] text-[var(--z-fg)]">
                {icon}
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate text-ui-base font-medium text-[var(--z-fg)]">{title}</span>
                {description ? <span className="truncate text-ui-sm text-[var(--z-fg-subtle)]">{description}</span> : null}
            </span>
        </button>
    )
}
