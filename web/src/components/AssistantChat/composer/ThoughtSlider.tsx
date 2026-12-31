import { useEffect, useId, useRef, useState } from 'react'

export type ThoughtSliderOption = { value: string | null; label: string }

/**
 * ZCode's thought-strength slider: a native range input laid over a CSS track
 * with discrete dots, a 28px white thumb, green→blue fill at the top level and
 * rising bubbles; reduced motion collapses all of it to static geometry.
 *
 * The native range input fires `input` on every pointer move, and a controlled
 * value whose real source is the hub round-trip used to turn one drag into
 * hundreds of POST /model calls (206 commands in 10s on 2026-12-31). The drag
 * is now previewed locally and committed as one trailing call (or on release),
 * never sending a value identical to the last one sent.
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
    const [previewIndex, setPreviewIndex] = useState<number | null>(null)
    const lastSentRef = useRef<string | null | undefined>(props.value ?? null)
    const currentValueRef = useRef<string | null | undefined>(props.value ?? null)
    currentValueRef.current = props.value ?? null
    const desiredRef = useRef<string | null | undefined>(undefined)
    const hasDesiredRef = useRef(false)
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const clearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const lastSentAtRef = useRef(0)
    const onChangeRef = useRef(props.onChange)
    onChangeRef.current = props.onChange
    const optionsRef = useRef(props.options)
    optionsRef.current = props.options

    useEffect(() => {
        const current = props.value ?? null
        lastSentRef.current = current
        if (hasDesiredRef.current && (desiredRef.current ?? null) === current) {
            hasDesiredRef.current = false
            desiredRef.current = undefined
            if (timerRef.current !== null) {
                clearTimeout(timerRef.current)
                timerRef.current = null
            }
            if (clearTimerRef.current !== null) {
                clearTimeout(clearTimerRef.current)
                clearTimerRef.current = null
            }
            setPreviewIndex(null)
        } else if (!hasDesiredRef.current) {
            setPreviewIndex(null)
        }
    }, [props.value])

    useEffect(() => () => {
        if (timerRef.current !== null) clearTimeout(timerRef.current)
        if (clearTimerRef.current !== null) clearTimeout(clearTimerRef.current)
    }, [])

    const count = props.options.length
    if (count === 0) return null
    const found = props.options.findIndex((option) => (option.value ?? null) === (props.value ?? null))
    const index = found >= 0 ? found : 0
    const effectiveIndex = previewIndex !== null && previewIndex >= 0 && previewIndex < count
        ? previewIndex
        : index
    const percent = count > 1 ? effectiveIndex / (count - 1) : 0
    const position = `calc((100% - 28px) * ${percent})`
    const fillWidth = `calc(14px + (100% - 28px) * ${percent})`
    const atMax = count > 1 && effectiveIndex === count - 1
    const current = props.options[effectiveIndex]

    const sendDesired = () => {
        if (timerRef.current !== null) {
            clearTimeout(timerRef.current)
            timerRef.current = null
        }
        if (!hasDesiredRef.current) return
        const next = desiredRef.current ?? null
        hasDesiredRef.current = false
        desiredRef.current = undefined
        if (next === lastSentRef.current) {
            setPreviewIndex(null)
            return
        }
        lastSentRef.current = next
        lastSentAtRef.current = Date.now()
        onChangeRef.current(next)
        // If the hub never reflects the pick (refusal/rollback), let the thumb
        // fall back to the real value and allow choosing the same level again.
        if (clearTimerRef.current !== null) clearTimeout(clearTimerRef.current)
        const EFFORT_ROLLBACK_WAIT_MS = 1500
        clearTimerRef.current = setTimeout(() => {
            clearTimerRef.current = null
            lastSentRef.current = currentValueRef.current
            if (!hasDesiredRef.current) setPreviewIndex(null)
        }, EFFORT_ROLLBACK_WAIT_MS)
    }

    const schedule = (nextIndex: number) => {
        if (props.disabled) return
        const next = optionsRef.current[nextIndex]
        if (!next) return
        const val = next.value ?? null
        // A native range fires many same-value input events during one drag.
        if (val === lastSentRef.current) {
            if (timerRef.current !== null) {
                clearTimeout(timerRef.current)
                timerRef.current = null
            }
            hasDesiredRef.current = false
            desiredRef.current = undefined
            setPreviewIndex(nextIndex)
            return
        }
        const alreadyDesired = hasDesiredRef.current && desiredRef.current === val
        desiredRef.current = val
        hasDesiredRef.current = true
        setPreviewIndex(nextIndex)
        if (alreadyDesired) return
        // Leading send keeps taps/keyboard immediate; moves inside the window
        // coalesce into one trailing send of the latest level.
        if (timerRef.current === null) {
            const wait = 160 - (Date.now() - lastSentAtRef.current)
            if (wait <= 0) sendDesired()
            else timerRef.current = setTimeout(sendDesired, wait)
        }
    }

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
                        value={effectiveIndex}
                        disabled={props.disabled}
                        aria-label={props.ariaLabel}
                        aria-valuetext={current?.label}
                        onChange={(event) => {
                            const nextIndex = Number(event.currentTarget.value)
                            if (Number.isFinite(nextIndex)) schedule(nextIndex)
                        }}
                        onPointerUp={sendDesired}
                        onPointerCancel={sendDesired}
                        onKeyUp={sendDesired}
                        onBlur={sendDesired}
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
                                        className={`h-1 w-1 rounded-full ${i <= effectiveIndex && atMax ? 'bg-white/70' : 'bg-white/50'}`}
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