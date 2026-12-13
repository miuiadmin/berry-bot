import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from '@/lib/use-translation'
import { cn } from '@/lib/utils'
import {
    formatDateValue,
    getSessionDatePickerPosition,
    measureSessionDatePickerSize,
    parseLocalDate,
    type SessionDatePickerPosition
} from '@/components/SessionDateFilter'

export function SessionDateRangePicker(props: {
    start: string
    end: string
    sessionActivityDates: ReadonlySet<string>
    onChange: (start: string, end: string) => void
    onClear: () => void
    onClose: () => void
    align: 'left' | 'right'
    anchorRef?: RefObject<HTMLElement | null>
    horizontalCenterRef?: RefObject<HTMLElement | null>
}) {
    const { t, locale } = useTranslation()
    const initialDate = parseLocalDate(props.start) ?? new Date()
    const [visibleMonth, setVisibleMonth] = useState(() => new Date(initialDate.getFullYear(), initialDate.getMonth(), 1))
    const pickerRef = useRef<HTMLDivElement>(null)
    const [position, setPosition] = useState<SessionDatePickerPosition | null>(null)
    const today = formatDateValue(new Date())
    const firstWeekday = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth(), 1).getDay()
    const daysInMonth = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth() + 1, 0).getDate()
    // Format with the language the app is showing, not the browser's locale:
    // an English UI must not print Japanese weekday glyphs (and vice versa).
    const weekdays = Array.from({ length: 7 }, (_, day) => (
        new Intl.DateTimeFormat(locale, { weekday: 'narrow' }).format(new Date(2026, 5, 7 + day))
    ))

    const selectDate = (value: string) => {
        if (!props.start || props.end) {
            props.onChange(value, '')
            return
        }
        props.onChange(value < props.start ? value : props.start, value < props.start ? props.start : value)
        props.onClose()
    }

    const updatePosition = useCallback(() => {
        const anchor = props.anchorRef?.current
        const picker = pickerRef.current
        if (!anchor || !picker) return

        const anchorRect = anchor.getBoundingClientRect()
        const horizontalCenterRect = props.horizontalCenterRef?.current?.getBoundingClientRect()
        const pickerSize = measureSessionDatePickerSize(picker)
        setPosition(getSessionDatePickerPosition(
            {
                top: anchorRect.top,
                bottom: anchorRect.bottom,
                right: anchorRect.right,
                center: horizontalCenterRect
                    ? horizontalCenterRect.left + horizontalCenterRect.width / 2
                    : undefined
            },
            pickerSize,
            {
                width: window.innerWidth,
                height: window.innerHeight
            }
        ))
    }, [props.anchorRef, props.horizontalCenterRef])

    useLayoutEffect(() => {
        if (!props.anchorRef) return

        updatePosition()
        const frame = window.requestAnimationFrame(updatePosition)
        const anchor = props.anchorRef.current
        const horizontalCenter = props.horizontalCenterRef?.current
        const resizeObserver = typeof ResizeObserver === 'undefined'
            ? null
            : new ResizeObserver(updatePosition)
        if (anchor) resizeObserver?.observe(anchor)
        if (horizontalCenter && horizontalCenter !== anchor) resizeObserver?.observe(horizontalCenter)
        window.addEventListener('resize', updatePosition)
        window.addEventListener('scroll', updatePosition, true)
        return () => {
            window.cancelAnimationFrame(frame)
            resizeObserver?.disconnect()
            window.removeEventListener('resize', updatePosition)
            window.removeEventListener('scroll', updatePosition, true)
        }
    }, [props.anchorRef, updatePosition, visibleMonth])

    useEffect(() => {
        const frame = window.requestAnimationFrame(() => {
            pickerRef.current?.querySelector<HTMLButtonElement>('button')?.focus()
        })
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                props.onClose()
            }
            if (event.key === 'Tab') {
                const buttons = Array.from(pickerRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])
                const first = buttons[0]
                const last = buttons[buttons.length - 1]
                if (event.shiftKey && document.activeElement === first) {
                    event.preventDefault()
                    last?.focus()
                } else if (!event.shiftKey && document.activeElement === last) {
                    event.preventDefault()
                    first?.focus()
                }
            }
        }
        document.addEventListener('keydown', handleKeyDown)
        return () => {
            window.cancelAnimationFrame(frame)
            document.removeEventListener('keydown', handleKeyDown)
        }
    }, [props.onClose])

    const isFloating = props.anchorRef !== undefined

    const picker = (
        <div
            role="dialog"
            aria-label={t('sessions.timeFilter.label')}
            ref={pickerRef}
            style={isFloating ? {
                top: position?.top ?? 0,
                left: position?.left ?? 0,
                width: position?.width,
                maxHeight: position?.maxHeight ?? 'calc(100dvh - 1rem)',
                visibility: position ? 'visible' : 'hidden'
            } : undefined}
            className={cn(
                isFloating
                    ? 'fixed z-[60] w-72 max-w-[calc(100vw-1rem)] overflow-y-auto'
                    : 'absolute top-full z-30 mt-2 w-72',
                'rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] p-3 shadow-xl',
                !isFloating && (props.align === 'left' ? 'left-0' : 'right-0')
            )}
        >
            <div className="mb-2 flex items-center justify-between">
                <button
                    type="button"
                    onClick={() => setVisibleMonth(new Date(visibleMonth.getFullYear(), visibleMonth.getMonth() - 1, 1))}
                    className="rounded-lg p-1.5 text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                    aria-label={t('sessions.timeFilter.previousMonth')}
                >
                    <span aria-hidden="true">‹</span>
                </button>
                <div className="text-sm font-medium">
                    {new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long' }).format(visibleMonth)}
                </div>
                <button
                    type="button"
                    onClick={() => setVisibleMonth(new Date(visibleMonth.getFullYear(), visibleMonth.getMonth() + 1, 1))}
                    className="rounded-lg p-1.5 text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                    aria-label={t('sessions.timeFilter.nextMonth')}
                >
                    <span aria-hidden="true">›</span>
                </button>
            </div>
            <div className="mb-1 grid grid-cols-7 text-center text-[10px] text-[var(--app-hint)]">
                {weekdays.map((weekday, index) => <div key={weekday + '-' + index} className="py-1">{weekday}</div>)}
            </div>
            <div className="grid grid-cols-7 gap-0.5">
                {Array.from({ length: firstWeekday }, (_, index) => <div key={'blank-' + index} />)}
                {Array.from({ length: daysInMonth }, (_, index) => {
                    const date = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth(), index + 1)
                    const value = formatDateValue(date)
                    const isToday = value === today
                    const isEndpoint = value === props.start || value === props.end
                    const isInRange = Boolean(props.start && props.end && value > props.start && value < props.end)
                    const hasSessionActivity = props.sessionActivityDates.has(value)
                    const dateLabel = new Intl.DateTimeFormat(locale).format(date)
                    const activityLabel = hasSessionActivity
                        ? t('sessions.timeFilter.dayWithActivity', { date: dateLabel })
                        : dateLabel
                    return (
                        <button
                            key={value}
                            type="button"
                            onClick={() => selectDate(value)}
                            aria-label={activityLabel}
                            aria-current={isToday ? 'date' : undefined}
                            title={hasSessionActivity ? activityLabel : undefined}
                            className={cn(
                                'h-8 rounded-lg text-xs transition-colors',
                                isEndpoint && 'bg-[var(--app-button)] text-[var(--app-button-text)]',
                                isInRange && 'bg-[var(--app-link)]/15 text-[var(--app-link)]',
                                !isEndpoint && !isInRange && isToday && 'bg-[var(--app-subtle-bg)]',
                                !isEndpoint && !isInRange && hasSessionActivity && 'text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)]',
                                !isEndpoint && !isInRange && !hasSessionActivity && 'text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)]'
                            )}
                        >
                            {index + 1}
                        </button>
                    )
                })}
            </div>
            <div className="mt-2 flex items-center justify-between border-t border-[var(--app-divider)] pt-2 text-xs">
                <span className="text-[var(--app-hint)]">
                    {!props.start
                        ? t('sessions.timeFilter.pickStart')
                        : !props.end
                            ? t('sessions.timeFilter.pickEnd')
                            : props.start + ' – ' + props.end}
                </span>
                {props.start ? (
                    <button type="button" onClick={props.onClear} className="text-[var(--app-link)]">
                        {t('sessions.timeFilter.clear')}
                    </button>
                ) : null}
            </div>
        </div>
    )

    return isFloating && typeof document !== 'undefined'
        ? createPortal(picker, document.body)
        : picker
}
