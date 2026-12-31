import { Fragment, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { MessagePrimitive, useAuiState } from '@assistant-ui/react'
import { useTranslation } from '@/lib/use-translation'
import { cn } from '@/lib/utils'
import { formatRunningWorkDuration, formatWorkDuration } from '@/lib/workDuration'
import type { TurnWorkHeader } from '@/lib/assistant-runtime'
import type { ToolCallBlock } from '@/chat/types'
import type { SessionMetadataSummary } from '@/types/api'
import { ChevronRightIcon, WrenchIcon } from '@/components/ToolCard/icons'
import { getToolPresentation } from '@/components/ToolCard/knownTools'
import { useToolSemantic } from '@/components/ToolCard/ToolSemanticsProvider'
import { formatZCodeToolsSummary } from '@/components/ToolCard/zcodeToolPresentation'
import { useOptionalHappyChatContext } from '@/components/AssistantChat/context'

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

function WorkSummaryIcon({ tool, metadata }: { tool?: ToolCallBlock; metadata: SessionMetadataSummary | null }) {
    const { t } = useTranslation()
    const semantic = useToolSemantic(tool?.tool)
    const displayName = semantic?.canonicalName ?? tool?.tool.name
    const presentation = useMemo(() => {
        if (!tool || !displayName) return null
        return getToolPresentation({
            toolName: displayName,
            input: tool.tool.input,
            result: tool.tool.result,
            childrenCount: tool.children.length,
            description: tool.tool.nativeTitle ?? tool.tool.description,
            metadata,
        }, t)
    }, [displayName, metadata, t, tool])
    return <>{presentation?.icon ?? <WrenchIcon />}</>
}

/**
 * ZCode-style work summary group for standalone (non-grouped) work rows:
 * one summary line ("已查阅 N 项，已执行 N 命令，已修改 N 文件") above the
 * rows, with a guide line and a collapsible body. It is open by default so
 * existing replies keep showing their work, and only folds when the reader
 * clicks the summary.
 */
function WorkSummaryGroup({
    tools,
    metadata,
    children,
}: {
    tools: readonly ToolCallBlock[]
    metadata: SessionMetadataSummary | null
    children: ReactNode
}) {
    const { t } = useTranslation()
    const [open, setOpen] = useState(true)
    const anyRunning = tools.some((tool) => tool.tool.state === 'running' || tool.tool.state === 'pending')
    const summaryText = formatZCodeToolsSummary(tools, !anyRunning, t)
    return (
        <div data-testid="work-summary-group" className="min-w-0">
            <button
                type="button"
                data-testid="work-summary-toggle"
                aria-expanded={open}
                aria-label={summaryText}
                title={summaryText}
                onClick={() => setOpen((value) => !value)}
                className="summary-hover-text group/tool-summary flex w-fit max-w-full min-w-0 cursor-pointer items-center gap-2 text-left text-ui-base transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
            >
                <span
                    data-summary-group-icon="true"
                    className="flex size-4 shrink-0 items-center justify-center text-[var(--app-fg-subtle)] group-hover/tool-summary:text-[var(--app-fg)] leading-none [&_svg]:size-4 [&_svg]:text-current"
                >
                    <WorkSummaryIcon tool={tools[0]} metadata={metadata} />
                </span>
                <span
                    data-summary-group-statistics="true"
                    className={cn(
                        'min-w-0 truncate text-[var(--app-fg-subtle)]',
                        anyRunning && 'animated-gradient-text animated-gradient-text-foreground'
                    )}
                >
                    {summaryText}
                </span>
                <ChevronRightIcon
                    open={open}
                    className="text-[var(--app-fg-subtlest)] opacity-0 group-hover/tool-summary:opacity-100 group-focus-visible/tool-summary:opacity-100"
                />
            </button>
            <div
                data-testid="work-summary-collapse"
                data-open={open ? 'true' : undefined}
                aria-hidden={!open}
                className="zcode-collapse-panel"
            >
                <div className="zcode-collapse-inner">
                    <div className="zcode-work-rows relative ml-2 mt-2 flex min-w-0 flex-col gap-2 pl-4 before:absolute before:inset-y-0 before:left-0 before:border-l before:border-[var(--app-border)]">
                        {children}
                    </div>
                </div>
            </div>
        </div>
    )
}

export function AssistantMessageContent(props: {
    components: PartComponents
    rootRef?: RefObject<HTMLElement | null>
    expandForTarget?: boolean
    workHeader?: TurnWorkHeader | null
}) {
    const { t, locale } = useTranslation()
    const chatContext = useOptionalHappyChatContext()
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

    const renderEarlierButton = (count: number, key: string) => count > 0 ? (
        <button
            key={key}
            type="button"
            data-berry-show-earlier-parts="true"
            onClick={() => {
                setExpandAll(true)
                setWindowStart(0)
            }}
            className="self-start text-ui-sm text-[var(--app-fg-subtle)] transition-colors hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
        >
            {t('message.showEarlierParts', { count })}
        </button>
    ) : null

    if (!hasWorkHeader) {
        return <>{renderEarlierButton(start, 'earlier-parts')}{renderRange(start, total)}</>
    }

    // Keep the part window when the work panel is open: only the tail of the
    // work range mounts until the reader asks for all earlier items.
    const workStart = start < workEnd ? start : 0
    const hiddenWorkCount = workStart
    const hiddenTailCount = start > workEnd ? start - workEnd : 0

    const workTools = props.workHeader?.tools ?? []
    const workSliceIsPureWork = !types.slice(0, workEnd).some((type) => type !== 'reasoning' && type !== 'tool-call')
    const showWorkSummary = workTools.length > 0
        && props.workHeader?.hasGroupedTools !== true
        && workSliceIsPureWork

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
            <div
                data-testid="turn-work-header-row"
                className="flex w-full flex-wrap items-center justify-between gap-2 border-b border-[var(--app-border)]/50 pb-2"
            >
                <button
                    type="button"
                    data-testid="turn-work-header"
                    aria-expanded={workOpen}
                    onClick={() => {
                        userToggledRef.current = true
                        setWorkOpen((value) => !value)
                    }}
                    className="inline-flex max-w-full items-center gap-2 text-left text-ui-base text-[var(--app-fg-subtle)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
                >
                    <span className={cn('truncate', running && 'animated-gradient-text animated-gradient-text-foreground')}>
                        {workLabel}
                    </span>
                    <ChevronRightIcon
                        open={workOpen}
                        className="text-[var(--app-fg-subtlest)] opacity-70"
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
                        <div className="flex min-w-0 flex-col gap-1 pt-2">
                            {renderEarlierButton(hiddenWorkCount, 'earlier-work-parts')}
                            {showWorkSummary ? (
                                <WorkSummaryGroup tools={workTools} metadata={chatContext?.metadata ?? null}>
                                    {renderRange(workStart, workEnd)}
                                </WorkSummaryGroup>
                            ) : renderRange(workStart, workEnd)}
                        </div>
                    </div>
                </div>
            ) : null}
            {workEnd < total ? (
                <div className="flex min-w-0 flex-col gap-1 pt-5">
                    {renderEarlierButton(hiddenTailCount, 'earlier-tail-parts')}
                    {renderRange(Math.max(start, workEnd), total)}
                </div>
            ) : null}
        </>
    )
}
