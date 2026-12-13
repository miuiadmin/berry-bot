import type { Ref } from 'react'
import { CheckIcon } from '@/components/icons'
import { useTranslation } from '@/lib/use-translation'
import { cn } from '@/lib/utils'

export function CalendarIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={props.className}>
            <rect x="3" y="5" width="18" height="16" rx="2" />
            <path d="M16 3v4M8 3v4M3 10h18" />
        </svg>
    )
}

export function parseLocalDate(value: string): Date | null {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
    if (!match) return null
    const year = Number(match[1])
    const month = Number(match[2])
    const day = Number(match[3])
    const date = new Date(year, month - 1, day)
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null
    return date
}

export function formatDateValue(date: Date): string {
    const year = date.getFullYear()
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    return [year, month, day].join('-')
}

export function SessionDateFilterMenuRow(props: {
    start: string
    end: string
    expanded: boolean
    buttonRef?: Ref<HTMLButtonElement>
    onSelect: () => void
}) {
    const { t } = useTranslation()
    const hasDateRange = Boolean(props.start && props.end)
    const label = hasDateRange
        ? t('sessions.filter.date') + ': ' + props.start + ' – ' + props.end
        : t('sessions.filter.date')

    return (
        <button
            ref={props.buttonRef}
            type="button"
            role="menuitem"
            aria-label={label}
            title={label}
            aria-haspopup="dialog"
            aria-expanded={props.expanded}
            onClick={props.onSelect}
            className={cn(
                'flex w-full items-center gap-2 rounded-lg py-2 pl-2.5 pr-2 text-left text-sm transition-colors hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]',
                hasDateRange && 'text-[var(--app-link)]'
            )}
        >
            <span className="flex h-5 w-4 shrink-0 items-center justify-center text-[var(--app-link)]">
                {hasDateRange ? <CheckIcon className="h-4 w-4" /> : null}
            </span>
            <span className="inline-flex min-w-0 items-center gap-1">
                <span className="truncate whitespace-nowrap">{t('sessions.filter.date')}</span>
                <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                    strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"
                    className="h-3 w-3 shrink-0 text-[var(--app-hint)]">
                    <path d="m9 6 6 6-6 6" />
                </svg>
            </span>
        </button>
    )
}

export type SessionDatePickerPosition = {
    top: number
    left: number
    width: number
    maxHeight: number
}

export function measureSessionDatePickerSize(picker: HTMLElement): { width: number; height: number } {
    const previousWidth = picker.style.width
    const previousMaxHeight = picker.style.maxHeight
    picker.style.width = ''
    picker.style.maxHeight = 'none'
    try {
        const rect = picker.getBoundingClientRect()
        return { width: rect.width, height: rect.height }
    } finally {
        picker.style.width = previousWidth
        picker.style.maxHeight = previousMaxHeight
    }
}

export function getSessionDatePickerPosition(
    anchor: { top: number; bottom: number; right: number; center?: number },
    picker: { width: number; height: number },
    viewport: { width: number; height: number },
    margin = 8,
    gap = 8
): SessionDatePickerPosition {
    const width = Math.min(picker.width, Math.max(0, viewport.width - margin * 2))
    const maxLeft = Math.max(margin, viewport.width - margin - width)
    const desiredLeft = anchor.center === undefined
        ? anchor.right - width
        : anchor.center - width / 2
    const left = Math.min(maxLeft, Math.max(margin, desiredLeft))
    const maxHeight = Math.min(picker.height, Math.max(0, viewport.height - margin * 2))

    let top = anchor.bottom + gap
    if (top + maxHeight > viewport.height - margin) {
        const above = anchor.top - maxHeight - gap
        top = above >= margin
            ? above
            : Math.max(margin, viewport.height - margin - maxHeight)
    }

    return { top, left, width, maxHeight }
}
