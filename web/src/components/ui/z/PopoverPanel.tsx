import type { HTMLAttributes } from 'react'

/** rounded-xl bg-popover border shadow-md panel (ZCode popover recipe). */
export function PopoverPanel({ className = '', ...rest }: HTMLAttributes<HTMLDivElement>) {
    return (
        <div
            className={`rounded-xl border border-[var(--z-border)] bg-[var(--z-popover)] shadow-md ${className}`}
            {...rest}
        />
    )
}
