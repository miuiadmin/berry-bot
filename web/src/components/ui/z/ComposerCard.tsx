import type { HTMLAttributes } from 'react'

/**
 * The composer surface shell: rounded-2xl input card with the ZCode border,
 * focus-within border and --z-shadow-composer elevation.
 */
export function ComposerCard({ focused = false, error = false, className = '', children, ...rest }: HTMLAttributes<HTMLDivElement> & {
    focused?: boolean
    error?: boolean
}) {
    return (
        <div
            data-testid="composer-card"
            className={`relative flex min-w-0 w-full max-w-full flex-col overflow-hidden rounded-2xl border-[0.5px] bg-[var(--z-input)] shadow-[var(--z-shadow-composer)] transition-colors ${
                error
                    ? 'border-[var(--z-destructive)] ring-1 ring-[var(--z-destructive)]'
                    : focused
                        ? 'border-[var(--z-input-border-focused)]'
                        : 'border-[var(--z-input-border)] hover:border-[var(--z-input-border-hover)] focus-within:border-[var(--z-input-border-hover)]'
            } ${className}`}
            {...rest}
        >
            {children}
        </div>
    )
}
