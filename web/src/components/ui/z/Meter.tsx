/** Thin usage meter; `size="sm"` is the 1.5px quota bar, `md` the 2px context bar. */
export function Meter({ value, max = 100, size = 'sm', tone = 'brand', className = '' }: {
    value: number
    max?: number
    size?: 'sm' | 'md'
    tone?: 'brand' | 'success' | 'warning' | 'destructive'
    className?: string
}) {
    const percent = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0
    const toneColor = tone === 'success'
        ? 'var(--z-success)'
        : tone === 'warning'
            ? 'var(--z-warning)'
            : tone === 'destructive'
                ? 'var(--z-destructive)'
                : 'var(--z-brand)'
    return (
        <div
            className={`w-full overflow-hidden rounded-full bg-[var(--z-border)] ${size === 'md' ? 'h-2' : 'h-1.5'} ${className}`}
            role="progressbar"
            aria-valuenow={Math.round(percent)}
            aria-valuemin={0}
            aria-valuemax={100}
        >
            <div
                className="h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none"
                style={{ width: `${percent}%`, background: toneColor }}
            />
        </div>
    )
}
