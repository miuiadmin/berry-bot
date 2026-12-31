import { forwardRef, type ButtonHTMLAttributes } from 'react'

/**
 * 28×28 rounded-lg toolbar icon button used by the composer chrome.
 * Reads only the --z-* semantic layer so every theme (light/dark/oled) and the
 * color-theme presets flow through.
 */
export const ToolbarIconButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & {
    active?: boolean
}>(function ToolbarIconButton({ active = false, className = '', type = 'button', ...rest }, ref) {
    return (
        <button
            ref={ref}
            type={type}
            data-active={active || undefined}
            className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--z-ring)] disabled:cursor-not-allowed disabled:opacity-50 ${
                active
                    ? 'bg-[var(--z-selected)] text-[var(--z-fg)]'
                    : 'text-[var(--z-fg-subtle)] hover:bg-[var(--z-hover)] hover:text-[var(--z-fg)]'
            } ${className}`}
            {...rest}
        />
    )
})
