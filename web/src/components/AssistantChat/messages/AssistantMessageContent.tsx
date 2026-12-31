import { Fragment, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react'
import { MessagePrimitive, useAuiState } from '@assistant-ui/react'
import { useTranslation } from '@/lib/use-translation'
import { cn } from '@/lib/utils'
import { formatRunningWorkDuration, formatWorkDuration } from '@/lib/workDuration'
import type { TurnWorkHeader } from '@/lib/assistant-runtime'
import type { ToolCallBlock } from '@/chat/types'
import type { SessionMetadataSummary } from '@/types/api'
import { ChevronRightIcon, WrenchIcon } from '@/components/ToolCard/icons'
import { CompactCard } from '@/components/NoticeCard'
import { ScheduleIcon } from '@/components/icons'
import { getToolPresentation } from '@/components/ToolCard/knownTools'
import { useToolSemantic } from '@/components/ToolCard/ToolSemanticsProvider'
import { formatZCodeToolsSummary } from '@/components/ToolCard/zcodeToolPresentation'
import { useOptionalHappyChatContext } from '@/components/AssistantChat/context'
import { rememberedOpen, rememberOpen } from '@/lib/expansionMemory'

/**
 * Assistant-ui joins consecutive assistant blocks into one rendered card, so a
 * long agent turn with hundreds of tool calls / text segments is a single
 * thread message. Like ZCode, the card never hides earlier parts behind a
 * "show earlier" control: the conversation-level row window bounds mounted
 * messages, and the collapsed work panel / summary groups keep a large turn
 * cheap until the reader opens it. Expansion state the reader chose is kept in
 * session-scoped memory so it survives remounts and session switches.
 */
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
 * rows, with a guide line and a collapsible body. It opens by default (this
 * workspace's earlier behaviour) and remembers a reader's toggle in
 * session-scoped memory across remounts/session switches.
 */
function WorkSummaryGroup({
    tools,
    metadata,
    memoryKey,
    children,
}: {
    tools: readonly ToolCallBlock[]
    metadata: SessionMetadataSummary | null
    memoryKey?: string | null
    children: ReactNode
}) {
    const { t } = useTranslation()
    const [open, setOpenState] = useState(() => rememberedOpen(memoryKey) ?? true)
    useEffect(() => {
        const remembered = rememberedOpen(memoryKey)
        if (remembered !== undefined) setOpenState(remembered)
    }, [memoryKey])
    const setOpen = (next: boolean) => {
        setOpenState(next)
        rememberOpen(memoryKey, next)
    }
    const [contentMounted, setContentMounted] = useState(open)
    useEffect(() => {
        if (open) {
            setContentMounted(true)
            return
        }
        if (!contentMounted) return
        const timer = window.setTimeout(() => setContentMounted(false), 300)
        return () => window.clearTimeout(timer)
    }, [open, contentMounted])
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
                onClick={() => setOpen(!open)}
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
            {contentMounted ? (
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
            ) : null}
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
    const messageId = useAuiState((state) => state.message.id)
    const types = useMemo(() => (partTypesKey ? partTypesKey.split('\u0000') : []), [partTypesKey])
    const total = types.length
    const hasFinalText = types.includes('text')
    const running = props.workHeader?.running === true
    const sessionId = chatContext?.sessionId ?? null
    const workMemoryKey = sessionId ? `${sessionId}:${messageId}:work` : null
    const [workOpen, setWorkOpenState] = useState(
        () => running || !hasFinalText || (rememberedOpen(workMemoryKey) ?? false)
    )
    const [workMounted, setWorkMounted] = useState(workOpen)
    const userToggledRef = useRef(rememberedOpen(workMemoryKey) !== undefined)
    const [now, setNow] = useState(() => Date.now())

    useEffect(() => {
        if (!props.workHeader) return
        if (running) {
            setWorkOpenState(true)
        } else if (!userToggledRef.current && hasFinalText) {
            setWorkOpenState(false)
        }
        // The header identity changes every runtime conversion; only its
        // running transition and the appearance of a final reply should move
        // an untouched panel.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [running, hasFinalText])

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
        if (props.workHeader) {
            setWorkOpenState(true)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [props.expandForTarget])

    const toggleWorkOpen = () => {
        userToggledRef.current = true
        setWorkOpenState((value) => {
            const next = !value
            rememberOpen(workMemoryKey, next)
            return next
        })
    }

    const lastTextIndex = types.lastIndexOf('text')
    const workEnd = props.workHeader
        ? (lastTextIndex >= 0 ? lastTextIndex : total)
        : 0
    const hasWorkHeader = Boolean(
        props.workHeader
        && workEnd > 0
        && types.slice(0, workEnd).some((type) => type === 'reasoning' || type === 'tool-call' || type === 'text')
    )
    if (!hasWorkHeader) {
        return <MessagePrimitive.Content components={props.components} />
    }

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
            <CompactCard
                testId="turn-work-header-row"
                tone="info"
                icon={<ScheduleIcon className="h-4 w-4" />}
                titleClassName="font-normal text-[var(--app-fg-subtle)]"
                title={(
                    <button
                        type="button"
                        data-testid="turn-work-header"
                        aria-expanded={workOpen}
                        onClick={toggleWorkOpen}
                        className="inline-flex max-w-full items-center gap-2 text-left text-ui-base font-normal text-[var(--app-fg-subtle)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
                    >
                        <span className={cn('truncate', running && 'animated-gradient-text animated-gradient-text-foreground')}>
                            {workLabel}
                        </span>
                        <ChevronRightIcon
                            open={workOpen}
                            className="text-[var(--app-fg-subtlest)] opacity-70"
                        />
                    </button>
                )}
            />
            {workMounted ? (
                <div
                    data-testid="turn-work-collapse"
                    data-open={workOpen ? 'true' : undefined}
                    aria-hidden={!workOpen}
                    className="zcode-collapse-panel"
                >
                    <div className="zcode-collapse-inner">
                        <div className="flex min-w-0 flex-col gap-2 pt-2">
                            {showWorkSummary ? (
                                <WorkSummaryGroup
                                    tools={workTools}
                                    metadata={chatContext?.metadata ?? null}
                                    memoryKey={workMemoryKey ? `${workMemoryKey}:summary` : null}
                                >
                                    {renderRange(0, workEnd)}
                                </WorkSummaryGroup>
                            ) : renderRange(0, workEnd)}
                        </div>
                    </div>
                </div>
            ) : null}
            {workEnd < total ? (
                <div className="flex min-w-0 flex-col gap-1 pt-5">
                    {renderRange(workEnd, total)}
                </div>
            ) : null}
        </>
    )
}
