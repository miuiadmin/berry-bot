import type { ReactNode } from 'react'

/**
 * One part of the pending panel — the scheduled sends, the tasks — under its heading, with how
 * many rows it holds.
 */
export function PendingSection(props: {
    /** The heading's id, for the list to name itself by. */
    id: string
    icon: ReactNode
    title: string
    count: number
    children: ReactNode
}) {
    return (
        <section aria-labelledby={props.id}>
            <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-[var(--app-hint)]">
                {props.icon}
                <h3 id={props.id}>{props.title}</h3>
                {props.count > 0 ? <span className="tabular-nums opacity-70">· {props.count}</span> : null}
            </div>
            {props.children}
        </section>
    )
}
