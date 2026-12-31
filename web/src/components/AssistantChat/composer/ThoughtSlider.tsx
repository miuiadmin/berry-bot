import { useId } from 'react'

export type ThoughtSliderOption = { value: string | null; label: string }

/**
 * ZCode's thought-strength slider: a native range input laid over a CSS track
 * with discrete dots, a 28px white thumb, green→blue fill at the top level and
 * rising bubbles; reduced motion collapses all of it to static geometry.
 */
export function ThoughtSlider(props: {
    options: readonly ThoughtSliderOption[]
    value: string | null | undefined
    disabled?: boolean
    ariaLabel: string
    shortcutHint?: string | null
    onChange: (value: string | null) => void
}) {
    const labelId = useId()
    const count = props.options.length
    if (count === 0) return null
    const found = props.options.findIndex((option) => (option.value ?? null) === (props.value ?? null))
    const index = found >= 0 ? found : 0
    const percent = count > 1 ? index / (count - 1) : 0
    const position = `calc((100% - 28px) * ${percent})`
    const fillWidth = `calc(14px + (100% - 28px) * ${percent})`
    const atMax = count > 1 && index === count - 1
    const current = props.options[index]

    return (
        <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2 pb-2 text-ui-base">
                <span className="shrink-0 text-[var(--z-fg-subtle)]">{props.ariaLabel}</span>
                <span className="min-w-0 truncate font-medium text-[var(--z-fg)]">{current?.label}</span>
                {accompaniedShortcut(props) ? (
                    <kbd className="ml-auto shrink-0 rounded-md bg-[var(--z-secondary)] px-1.5 py-0.5 font-mono text-ui-xs text-[var(--z-fg-subtle)]">
                        {accompaniedShortcut(props)}
                    </kbd>
                ) : null}
            </div>
            {count > 1 ? (
                <div
                    className="composer-thought-slider relative h-7 select-none"
                    data-disabled={props.disabled ? 'true' : undefined}
                >
                    <input
                        type="range"
                        min={0}
                        max={count - 1}
                        step={1}
                        value={index}
                        disabled={props.disabled}
                        aria-label={props.ariaLabel}
                        aria-valuetext={current?.label}
                        onChange={(event) => {
                            if (props.disabled) return
                            const next = props.options[Number(event.currentTarget.value)]
                            if (next) props.onChange(next.value ?? null)
                        }}
                        className="absolute inset-0 z-10 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
                    />
                    <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0.5 h-6">
                        <div className="absolute inset-0 overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--z-fg)_12%,transparent)] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--z-fg)_8%,transparent)]">
                            <div
                                className="composer-thought-slider-fill absolute inset-y-0 left-0 overflow-hidden rounded-full"
                                data-max={atMax ? 'true' : undefined}
                                style={{ width: fillWidth }}
                            >
                                {atMax ? (
                                    <>
                                        {[18, 34, 52, 68, 84].map((left, i) => (
                                            <span
                                                key={left}
                                                className="composer-thought-slider-bubble"
                                                style={{
                                                    left: `${left}%`,
                                                    top: `${2 + (i % 3) * 4}px`,
                                                    width: `${2 + (i % 2)}px`,
                                                    height: `${2 + (i % 2)}px`,
                                                    animationDuration: `${2.6 + (i % 3) * 0.4}s`,
                                                    animationDelay: `${i * 0.35}s`,
                                                }}
                                            />
                                        ))}
                                    </>
                                ) : null}
                            </div>
                            <div className="absolute inset-x-3.5 inset-y-0 flex items-center justify-between">
                                {props.options.map((option, i) => (
                                    <span
                                        key={`${option.value ?? 'default'}:${i}`}
                                        className={`h-1 w-1 rounded-full ${i <= index && atMax ? 'bg-white/70' : 'bg-white/50'}`}
                                    />
                                ))}
                            </div>
                        </div>
                        <div
                            className="composer-thought-slider-thumb absolute top-0 z-0 h-7 w-7 rounded-full shadow-sm"
                            style={{ left: position }}
                        />
                    </div>
                </div>
            ) : null}
        </div>
    )
}

function accompaniedShortcut(props: { shortcutHint?: string | null }): string | null {
    return props.shortcutHint?.trim() || null
}