/**
 * The vertical bar beside the model trigger showing how high the current
 * thinking effort sits on its ladder. At the top level it fills with the
 * blue → purple brand gradient.
 */
export function ComposerThoughtIndicator(props: {
    optionCount: number
    value: string | null | undefined
    options?: readonly { value: string | null; label: string }[]
    className?: string
}) {
    const { optionCount, value, options, className } = props
    if (optionCount < 2 || !options || options.length < 2) return null
    const index = options.findIndex((option) => (option.value ?? null) === (value ?? null))
    const clamped = index < 0 ? 0 : index
    const progress = Math.round((clamped / (options.length - 1)) * 100)
    const atMax = clamped === options.length - 1
    const background = atMax
        ? 'linear-gradient(to top, var(--z-icon-blue, var(--z-brand)), var(--z-icon-purple, var(--z-brand)))'
        : `linear-gradient(to top, var(--z-icon-blue, var(--z-brand)) 0%, var(--z-icon-blue, var(--z-brand)) ${progress}%, var(--z-border) ${progress}%, var(--z-border) 100%)`
    return (
        <span
            aria-hidden="true"
            data-testid="composer-thought-indicator"
            data-progress={String(progress)}
            className={`h-4 w-1 shrink-0 rounded-full transition-colors duration-100 motion-reduce:transition-none ${className ?? ''}`}
            style={{ background }}
        />
    )
}
