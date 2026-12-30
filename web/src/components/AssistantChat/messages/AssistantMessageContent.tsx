import { Fragment, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { MessagePrimitive, useAuiState } from '@assistant-ui/react'
import { useTranslation } from '@/lib/use-translation'
import { cn } from '@/lib/utils'
import { formatRunningWorkDuration, formatWorkDuration } from '@/lib/workDuration'
import type { TurnWorkHeader } from '@/lib/assistant-runtime'

/**
 * Assistant-ui joins consecutive assistant blocks into one rendered card, so a
 * long agent turn with hundreds of tool calls / text segments is a single
 * thread message. The thread's row window cannot bound what is inside such a
 * message; mounting every part at once is where the remaining open long task
 * lives (mounted rows = 6 while `nodes` is in the thousands).
 *
 * For a message with more parts than this, render its tail first; earlier
 * parts mount when the reader asks for them (or all at once for a search
 * target / share snapshot). Normal messages keep the stock Content path.
 */
export const ASSISTANT_MESSAGE_VISIBLE_PARTS = 16
const TURN_WORK_TICK_MS = 1000
const TURN_WORK_COLLAPSE_MS = 300

type PartComponents = NonNullable<ComponentProps<typeof MessagePrimitive.Content>['components']>

function TurnChevron({ open, className }: { open: boolean; className?: string }) {
    return (
        <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            fill="none"
            data-state={open ? 'open' : 'closed'}
            className={cn('h-4 w-4 shrink-0 transition-transform transition-opacity duration-200', open ? 'rotate-90' : 'rotate-0', className)}
        >
            <path d="M6 3l5 5-5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    )
}

export function AssistantMessageContent(props: {
    components: PartComponents
    rootRef?: RefObject<HTMLElement | null>
    expandForTarget?: boolean
    workHeader?: TurnWorkHeader | null
}) {
    const { t, locale } = useTranslation()
    const partTypesKey = useAuiState((state) => state.message.parts.map((part) => part.type).join('\u0000'))
    const types = useMemo(() => (partTypesKey ? partTypesKey.split('\u0000') : []), [partTypesKey])
    const total = types.length
    const [windowStart, setWindowStart] = useState<number | null>(null)
    const [expandAll, setExpandAll] = useState(false)
    const running = props.workHeader?.running === true
    const [workOpen, setWorkOpen] = useState(running)
    const [workMounted, setWorkMounted] = useState(running)
    const userToggledRef = useRef(false)
    const [now, setNow] = useState(() => Date.now())

    useEffect(() => {
        if (!props.workHeader) return
        if (running) {
            if (!userToggledRef.current) setWorkOpen(true)
        } else if (!userToggledRef.current) {
            setWorkOpen(false)
        }
        // The header identity changes every runtime conversion; only its
        // running transition should move an untouched panel.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [running])

    useEffect(() => {
        if (!running) return
        setNow(Date.now())
        const timer = window.setInterval(() => setNow(Date.now()), TURN_WORK_TICK_MS)
        return () => window.clearInterval(timer)
    }, [running, props.workHeader?.startedAt])

    useEffect(() => {
        if (workOpen) {
            setWorkMounted(true)
            return
        }
        if (!workMounted) return
        const timer = window.setTimeout(() => setWorkMounted(false), TURN_WORK_COLLAPSE_MS)
        return () => window.clearTimeout(timer)
    }, [workOpen, workMounted])

    useEffect(() => {
        if (!props.expandForTarget) return
        setExpandAll(true)
        if (props.workHeader) {
            userToggledRef.current = true
            setWorkOpen(true)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [props.expandForTarget])

    useEffect(() => {
        const root = props.rootRef?.current
        if (!root) return
        const onExpand = () => {
            flushSync(() => {
                setExpandAll(true)
                setWindowStart(0)
            })
        }
        root.addEventListener('berry-expand-all-parts', onExpand)
        return () => root.removeEventListener('berry-expand-all-parts', onExpand)
    }, [props.rootRef])

    const lastTextIndex = types.lastIndexOf('text')
    const workEnd = props.workHeader
        ? (lastTextIndex >= 0 ? lastTextIndex : total)
        : 0
    const hasWorkHeader = Boolean(
        props.workHeader
        && workEnd > 0
        && types.slice(0, workEnd).some((type) => type === 'reasoning' || type === 'tool-call' || type === 'text')
    )
    if (!hasWorkHeader && total <= ASSISTANT_MESSAGE_VISIBLE_PARTS) {
        return <MessagePrimitive.Content components={props.components} />
    }

    const defaultStart = Math.max(0, total - ASSISTANT_MESSAGE_VISIBLE_PARTS)
    const start = expandAll ? 0 : windowStart === null ? defaultStart : Math.min(Math.max(0, windowStart), total)

    const renderRange = (from: number, to: number): ReactNode[] => {
        const rendered: ReactNode[] = []
        let index = from
        while (index < to) {
            const type = types[index]
            if (type === 'reasoning' || type === 'tool-call') {
                let end = index
                while (end + 1 < to && types[end + 1] === type) end += 1
                const parts: ReactNode[] = []
                for (let partIndex = index; partIndex <= end; partIndex += 1) {
                    parts.push(
                        <MessagePrimitive.PartByIndex
                            key={partIndex}
                            index={partIndex}
                            components={props.components}
                        />,
                    )
                }
                const Group = (type === 'reasoning' ? props.components.ReasoningGroup : props.components.ToolGroup) as
                    | React.ComponentType<{ startIndex: number; endIndex: number; children: ReactNode }>
                    | undefined
                rendered.push(
                    Group
                        ? <Group key={`${type}-${index}`} startIndex={index} endIndex={end}>{parts}</Group>
                        : <Fragment key={`${type}-${index}`}>{parts}</Fragment>,
                )
                index = end + 1
            } else {
                rendered.push(
                    <MessagePrimitive.PartByIndex
                        key={`part-${index}`}
                        index={index}
                        components={props.components}
                    />,
                )
                index += 1
            }
        }
        return rendered
    }

    const earlierButton = start > 0 ? (
        <button
            key="earlier-parts"
            type="button"
            data-berry-show-earlier-parts="true"
            onClick={() => setWindowStart(Math.max(0, start - ASSISTANT_MESSAGE_VISIBLE_PARTS))}
            className="my-1 self-start rounded-md px-2 py-1 text-xs text-[var(--app-link)] transition-colors hover:bg-[var(--app-subtle-bg)]"
        >
            {t('message.showEarlierParts', { count: start })}
        </button>
    ) : null

    if (!hasWorkHeader) {
        return <>{earlierButton}{renderRange(start, total)}</>
    }

    const workStartedAt = props.workHeader?.startedAt ?? null
    const runningDuration = formatRunningWorkDuration(
        workStartedAt !== null ? Math.max(0, now - workStartedAt) : 0,
        t,
        locale
    )
    const completedDuration = formatWorkDuration(props.workHeader?.durationMs, t, locale)
    const workLabel = running
        ? t('chat.history.workingFor', { duration: runningDuration })
        : completedDuration
            ? t('chat.history.workedFor', { duration: completedDuration })
            : t('chat.history.worked')

    return (
        <>
            {earlierButton}
            <div
                data-testid="turn-work-header-row"
                className="flex w-full flex-wrap items-center justify-between gap-2 border-b border-[var(--app-border)]/60 pb-2"
            >
                <button
                    type="button"
                    data-testid="turn-work-header"
                    aria-expanded={workOpen}
                    onClick={() => {
                        userToggledRef.current = true
                        setWorkOpen((value) => !value)
                    }}
                    className="summary-hover-text group/history-message inline-flex max-w-full items-center gap-2 text-left text-sm text-[var(--app-hint)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                >
                    <span className={cn('truncate', running && 'animated-gradient-text animated-gradient-text-foreground')}>
                        {workLabel}
                    </span>
                    <TurnChevron
                        open={workOpen}
                        className={cn(
                            'text-[var(--app-hint)]',
                            !workOpen && 'opacity-70 group-hover/history-message:opacity-100',
                        )}
                    />
                </button>
            </div>
            {workMounted ? (
                <div
                    data-testid="turn-work-collapse"
                    data-open={workOpen ? 'true' : undefined}
                    aria-hidden={!workOpen}
                    className="zcode-collapse-panel"
                >
                    <div className="zcode-collapse-inner">
                        <div className="flex min-w-0 flex-col gap-2 pt-1">
                            {renderRange(workOpen ? 0 : start, workEnd)}
                        </div>
                    </div>
                </div>
            ) : null}
            {renderRange(Math.max(start, workEnd), total)}
        </>
    )
}
