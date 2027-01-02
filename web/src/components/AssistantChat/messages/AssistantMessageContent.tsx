import { Fragment, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react'
import { MessagePrimitive, useAuiState } from '@assistant-ui/react'
import { useTranslation } from '@/lib/use-translation'
import { cn } from '@/lib/utils'
import { formatRunningWorkDuration, formatWorkDuration } from '@/lib/workDuration'
import type { TurnWorkHeader } from '@/lib/assistant-runtime'
import type { ToolCallBlock } from '@/chat/types'
import type { ToolGroupBlock } from '@/chat/toolGroups'
import type { SessionMetadataSummary } from '@/types/api'
import { ChevronRightIcon, WrenchIcon } from '@/components/ToolCard/icons'
import { ScheduleIcon } from '@/components/icons'
import { getToolPresentation } from '@/components/ToolCard/knownTools'
import { ToolGroupCard } from '@/components/ToolCard/ToolGroupCard'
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

/** A standalone tool call part that participates in work folding. */
function standaloneToolOf(part: unknown): ToolCallBlock | null {
    if (!part || typeof part !== 'object') return null
    const candidate = part as { type?: unknown; artifact?: unknown }
    if (candidate.type !== 'tool-call') return null
    const artifact = candidate.artifact
    if (artifact && typeof artifact === 'object' && (artifact as { kind?: unknown }).kind === 'tool-call') {
        return artifact as ToolCallBlock
    }
    return null
}

function toolGroupOf(part: unknown): ToolGroupBlock | null {
    if (!part || typeof part !== 'object') return null
    const candidate = part as { type?: unknown; artifact?: unknown }
    if (candidate.type !== 'tool-call') return null
    const artifact = candidate.artifact
    if (artifact && typeof artifact === 'object' && (artifact as { kind?: unknown }).kind === 'tool-group') {
        return artifact as ToolGroupBlock
    }
    return null
}

function isDeliverablePart(part: unknown): boolean {
    if (!part || typeof part !== 'object') return false
    const candidate = part as { type?: unknown; artifact?: unknown }
    if (candidate.type !== 'tool-call') return false
    const artifact = candidate.artifact
    if (!artifact || typeof artifact !== 'object') return false
    const kind = (artifact as { kind?: unknown }).kind
    return kind === 'generated-image' || kind === 'delivered-file'
}

/**
 * Reasoning or tool work, excluding deliverables (`generated-image` /
 * `delivered-file`) which are valid parts of a final answer.
 */
function isWorkMessagePart(part: unknown): boolean {
    if (!part || typeof part !== 'object') return false
    const candidate = part as { type?: unknown; artifact?: unknown }
    if (candidate.type === 'reasoning') return true
    if (candidate.type !== 'tool-call') return false
    return !isDeliverablePart(part)
}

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
 * ZCode-style work summary group for standalone (non-grouped) tool rows:
 * one summary line ("已查阅 N 项，已执行 N 命令，已修改 N 文件") above the
 * rows, with a guide line and a collapsible body. It opens by default (this
 * workspace's earlier behaviour) and remembers a reader's toggle in
 * session-scoped memory across remounts/session switches.
 *
 * A consecutive reasoning/tool run of two or more items lives here together,
 * as ZCode's ConsecutiveSummaryGroup does: thinking rows are items of the same
 * fold and share its guide-lined body, never alternating between bare rows and
 * grouped rows within one run (2027-01-02 two-forms defect).
 */
function WorkSummaryGroup({
    tools,
    metadata,
    memoryKey,
    defaultOpen = true,
    autoCollapse = false,
    children,
}: {
    tools: readonly ToolCallBlock[]
    metadata: SessionMetadataSummary | null
    memoryKey?: string | null
    /** Initial expanded state when no reader preference is stored. */
    defaultOpen?: boolean
    /** When true (e.g. continuation run without outer TurnWorkHeader), auto-collapse once completed. */
    autoCollapse?: boolean
    children: ReactNode
}) {
    const { t } = useTranslation()
    const [open, setOpenState] = useState(() => rememberedOpen(memoryKey) ?? defaultOpen)
    const userToggledRef = useRef(rememberedOpen(memoryKey) !== undefined)
    useEffect(() => {
        const remembered = rememberedOpen(memoryKey)
        if (remembered !== undefined) {
            userToggledRef.current = true
            setOpenState(remembered)
        }
    }, [memoryKey])
    useEffect(() => {
        if (!autoCollapse || userToggledRef.current) return
        setOpenState(defaultOpen)
    }, [autoCollapse, defaultOpen])
    const setOpen = (next: boolean) => {
        userToggledRef.current = true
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
                className="zcode-work-row summary-hover-text group/tool-summary flex w-fit max-w-full min-w-0 cursor-pointer items-center gap-2 text-left text-ui-base transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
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
                        <div className="zcode-work-rows zcode-work-list relative ml-2 mt-2 flex min-w-0 flex-col gap-2 pl-4 before:absolute before:inset-y-0 before:left-0 before:border-l before:border-[var(--app-border)]">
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
    const parts = useAuiState((state) => state.message.parts)
    const messageId = useAuiState((state) => state.message.id)
    const types = useMemo(() => parts.map((part) => part.type), [parts])
    const total = types.length
    const lastTextIndex = types.lastIndexOf('text')
    // A text part is the final answer only when no reasoning/tool work
    // follows it. Intermediate progress narration ("Next I will read …")
    // must stay inside the work panel with the tool calls it introduces,
    // instead of dragging everything after it outside the fold.
    const hasWorkAfterLastText = lastTextIndex >= 0
        && parts.slice(lastTextIndex + 1).some((part) => isWorkMessagePart(part))
    const finalTextIndex = lastTextIndex >= 0 && !hasWorkAfterLastText ? lastTextIndex : -1
    const hasFinalText = finalTextIndex >= 0
    const workEnd = props.workHeader
        ? (finalTextIndex >= 0 ? finalTextIndex : total)
        : 0
    // Deliverables (`delivered-file` / `generated-image`) emitted by tools
    // during a turn (e.g. `berry-bot send demo.mp4`) arrive *before* the
    // agent's closing text, so their index is `< workEnd`. Never bury them
    // inside the collapsed "Worked for …" fold — promote them to the visible
    // answer region right outside the fold.
    const workDeliverableIndices: number[] = []
    for (let i = 0; i < workEnd; i += 1) {
        if (isDeliverablePart(parts[i])) {
            workDeliverableIndices.push(i)
        }
    }
    const hasFinalOutput = hasFinalText || workDeliverableIndices.length > 0
    const running = props.workHeader?.running === true
    const showClock = props.workHeader?.showClock !== false
    const sessionId = chatContext?.sessionId ?? null
    const workMemoryKey = sessionId ? `${sessionId}:${messageId}:work` : null
    const [workOpen, setWorkOpenState] = useState(
        () => running || !hasFinalOutput || (rememberedOpen(workMemoryKey) ?? false)
    )
    const [workMounted, setWorkMounted] = useState(workOpen)
    const userToggledRef = useRef(rememberedOpen(workMemoryKey) !== undefined)
    const [now, setNow] = useState(() => Date.now())

    useEffect(() => {
        if (!props.workHeader) return
        if (running) {
            setWorkOpenState(true)
        } else if (!userToggledRef.current && hasFinalOutput) {
            setWorkOpenState(false)
        }
        // The header identity changes every runtime conversion; only its
        // running transition and the appearance of a final reply should move
        // an untouched panel.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [running, hasFinalOutput])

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

    const hasWorkHeader = Boolean(
        props.workHeader
        && workEnd > 0
        && parts.slice(0, workEnd).some((part) => !isDeliverablePart(part) && (part.type === 'reasoning' || part.type === 'tool-call' || part.type === 'text'))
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

    /**
     * Render `[0, workEnd)` as one ZCode work grammar:
     * - consecutive work items (`reasoning` runs, standalone `tool-call` rows,
     *   and `ToolGroupBlock`s unpacked to their tool rows) merge into one
     *   `WorkSummaryGroup` whenever the run holds at least two items, and every
     *   row in it — thinking rows included — is rendered inside the group's
     *   guide-lined body;
     * - a run of a single item (one lone reasoning row, or one lone tool row)
     *   renders directly in the work list without a summary header, matching
     *   ZCode's `< 2` items no-group rule;
     * - non-work parts (`text`, deliverables) stay their own parts;
     *   deliverables are promoted outside the fold.
     *
     * Grouping on rendered items (a contiguous reasoning span counts as one
     * item, the way `renderRange` draws it) keeps one thought from appearing
     * bare on one side of a tool and grouped on the other, and removes the
     * redundant "工具 1" summary over a single tool call.
     */
    const renderWorkRegion = (from: number, to: number, continuationMode: boolean): ReactNode[] => {
        const standaloneToolAt = (partIndex: number): ToolCallBlock | null => standaloneToolOf(parts[partIndex])
        type WorkUnit =
            | { kind: 'reasoning'; start: number; end: number }
            | { kind: 'tool'; start: number; end: number; tool: ToolCallBlock }
            | { kind: 'tool-group'; start: number; end: number; group: ToolGroupBlock }
        const workUnitAt = (index: number): WorkUnit | null => {
            if (parts[index]?.type === 'reasoning') {
                let end = index + 1
                while (end < to && parts[end]?.type === 'reasoning') end += 1
                return { kind: 'reasoning', start: index, end }
            }
            const tool = standaloneToolAt(index)
            if (tool) return { kind: 'tool', start: index, end: index + 1, tool }
            const group = toolGroupOf(parts[index])
            return group ? { kind: 'tool-group', start: index, end: index + 1, group } : null
        }
        const renderWorkUnits = (units: readonly WorkUnit[]): ReactNode[] => {
            const nodes: ReactNode[] = []
            for (const unit of units) {
                if (unit.kind === 'reasoning') {
                    nodes.push(...renderRange(unit.start, unit.end))
                } else if (unit.kind === 'tool') {
                    nodes.push(
                        <MessagePrimitive.PartByIndex
                            key={`part-${unit.start}`}
                            index={unit.start}
                            components={props.components}
                        />,
                    )
                } else {
                    nodes.push(
                        <ToolGroupCard
                            key={`tool-group-${unit.start}`}
                            block={unit.group}
                            metadata={chatContext?.metadata ?? null}
                            embedded
                        />,
                    )
                }
            }
            return nodes
        }
        const rendered: ReactNode[] = []
        let cursor = from
        let groupIndex = 0
        while (cursor < to) {
            if (isDeliverablePart(parts[cursor])) {
                cursor += 1
                continue
            }
            const first = workUnitAt(cursor)
            if (!first) {
                rendered.push(
                    <MessagePrimitive.PartByIndex
                        key={`part-${cursor}`}
                        index={cursor}
                        components={props.components}
                    />,
                )
                cursor += 1
                continue
            }
            const units: WorkUnit[] = [first]
            const tools: ToolCallBlock[] = first.kind === 'tool'
                ? [first.tool]
                : first.kind === 'tool-group' ? [...first.group.tools] : []
            let segEnd = first.end
            while (segEnd < to && !isDeliverablePart(parts[segEnd])) {
                const next = workUnitAt(segEnd)
                if (!next) break
                units.push(next)
                if (next.kind === 'tool') tools.push(next.tool)
                else if (next.kind === 'tool-group') tools.push(...next.group.tools)
                segEnd = next.end
            }
            if (units.length >= 2) {
                const segMemoryKey = workMemoryKey
                    ? (groupIndex === 0 ? `${workMemoryKey}:summary` : `${workMemoryKey}:summary:${groupIndex}`)
                    : null
                const segDefaultOpen = continuationMode
                    ? (running || !hasFinalOutput || Boolean(props.expandForTarget))
                    : true
                rendered.push(
                    <WorkSummaryGroup
                        key={`work-seg-${cursor}`}
                        tools={tools}
                        metadata={chatContext?.metadata ?? null}
                        memoryKey={segMemoryKey}
                        defaultOpen={segDefaultOpen}
                        autoCollapse={continuationMode}
                    >
                        {renderWorkUnits(units)}
                    </WorkSummaryGroup>,
                )
                groupIndex += 1
            } else {
                rendered.push(...renderRange(cursor, segEnd))
            }
            cursor = segEnd
        }
        return rendered
    }

    const renderPromotedDeliverables = (): ReactNode[] =>
        workDeliverableIndices.map((partIndex) => (
            <MessagePrimitive.PartByIndex
                key={`deliverable-${partIndex}`}
                index={partIndex}
                components={props.components}
            />
        ))
    const hasVisibleAnswer = workDeliverableIndices.length > 0 || workEnd < total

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

    // Continuation run inside the same user turn (split by a system/workflow/
    // steered row): keep the single unified turn clock on the first run only,
    // while still wrapping this run's thinking & tool activity in collapsible
    // WorkSummaryGroup containers so nothing spills raw to the top-level chat.
    if (!showClock) {
        return (
            <>
                <div
                    data-testid="turn-work-continuation"
                    className="zcode-work-rows zcode-work-list flex min-w-0 flex-col gap-2"
                >
                    {renderWorkRegion(0, workEnd, true)}
                </div>
                {hasVisibleAnswer ? (
                    <div className="flex min-w-0 flex-col gap-1 pt-5">
                        {renderPromotedDeliverables()}
                        {workEnd < total ? renderRange(workEnd, total) : null}
                    </div>
                ) : null}
            </>
        )
    }

    return (
        <>
            <div data-testid="turn-work-header-row" className="flex min-w-0 items-center">
                <button
                    type="button"
                    data-testid="turn-work-header"
                    aria-expanded={workOpen}
                    onClick={toggleWorkOpen}
                    className="zcode-work-row summary-hover-text inline-flex max-w-full min-w-0 items-center gap-2 text-left text-ui-base font-normal text-[var(--app-fg-subtle)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
                >
                    <ScheduleIcon className="h-4 w-4 shrink-0 text-[var(--app-fg-subtle)]" />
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
                        <div className="zcode-work-rows zcode-work-list flex min-w-0 flex-col gap-2 pt-2">
                            {renderWorkRegion(0, workEnd, false)}
                        </div>
                    </div>
                </div>
            ) : null}
            {hasVisibleAnswer ? (
                <div className="flex min-w-0 flex-col gap-1 pt-5">
                    {renderPromotedDeliverables()}
                    {workEnd < total ? renderRange(workEnd, total) : null}
                </div>
            ) : null}
        </>
    )
}
