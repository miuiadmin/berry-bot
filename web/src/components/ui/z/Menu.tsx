import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from 'react'

/** rounded-lg bg-menu p-1 container for popup menus. */
export function MenuPanel({ className = '', ...rest }: HTMLAttributes<HTMLDivElement>) {
    return (
        <div
            role="menu"
            className={`flex flex-col gap-0.5 rounded-lg border border-[var(--z-border)] bg-[var(--z-menu)] p-1 ${className}`}
            {...rest}
        />
    )
}

/** min-h-8 rounded-md px-2 menu row, optional right-side check and two-line layout. */
export function MenuRow({ checked, twoLine = false, className = '', children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & {
    checked?: boolean
    twoLine?: boolean
    children: ReactNode
}) {
    return (
        <button
            type="button"
            role={checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
            aria-checked={checked}
            className={`flex w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-ui-base transition-colors hover:bg-[var(--z-menu-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--z-ring)] disabled:cursor-not-allowed disabled:opacity-50 ${
                twoLine ? 'min-h-13 py-2' : 'min-h-8 py-1.5'
            } ${checked ? 'bg-[var(--z-selected)]' : ''} ${className}`}
            {...rest}
        >
            {children}
        </button>
    )
}
