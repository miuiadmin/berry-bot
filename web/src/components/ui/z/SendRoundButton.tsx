import type { ButtonHTMLAttributes, ReactNode } from 'react'

/** 28px round send/stop control at the right edge of the composer bar. */
export function SendRoundButton({ stop = false, className = '', children, type = 'button', ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & {
    stop?: boolean
    children: ReactNode
}) {
    return (
        <button
            type={type}
            data-stop={stop || undefined}
            className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--z-ring)] disabled:cursor-not-allowed disabled:opacity-40 ${
                stop
                    ? 'bg-[var(--z-secondary)] text-[var(--z-fg)] hover:bg-[var(--z-selected)]'
                    : 'bg-[var(--z-brand)] text-[var(--z-fg-inverse)] hover:opacity-90'
            } ${className}`}
            {...rest}
        >
            {children}
        </button>
    )
}
