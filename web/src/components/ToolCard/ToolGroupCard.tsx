import { useEffect, useMemo, useRef, useState } from 'react'
import type { ToolGroupBlock } from '@/chat/toolGroups'
import type { ToolCallBlock } from '@/chat/types'
import { getCodexCommandActions, type CodexCommandAction } from '@/chat/codexCommandPresentation'
import type { SessionMetadataSummary } from '@/types/api'
import { useHappyChatContext, useHappyChatStatus } from '@/components/AssistantChat/context'
import { getToolTimingDetails, ToolDetailDialogContent, ToolStatusIcon, toolStatusColorClass } from '@/components/ToolCard/ToolCard'
import { useToolSemantic } from './ToolSemanticsProvider'
import { getToolPresentation } from '@/components/ToolCard/knownTools'
import { formatGroupedHeaderTitle, safeGroupedLabelValue } from '@/components/ToolCard/groupedPresentation'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { WrenchIcon } from '@/components/ToolCard/icons'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/lib/use-translation'
import { formatDuration } from '@/chat/presentation'
import { useExpandTruncatedMessages } from '@/hooks/useExpandTruncatedMessages'
import { formatZCodeGroupSummary, toolChangeStats, zcodeToolActionLabel } from './zcodeToolPresentation'

const TIMING_INTERVAL_MS = 1000
const COLLAPSE_PRESENCE_MS = 300

export function getToolGroupTiming(tools: ToolCallBlock[], now: number): {
    startedAt: number | null
    completedAt: number | null
    durationMs: number | null
    running: boolean
} {
    const startedValues = tools
        .filter((tool) => tool.tool.state !== 'pending')
        .map((tool) => tool.tool.startedAt ?? tool.tool.createdAt)
        .filter((value): value is number => Number.isFinite(value))
    const startedAt = !tools.some(tool => tool.tool.startUnavailable) && startedValues.length > 0
        ? Math.min(...startedValues) : null
    const running = tools.some((tool) => tool.tool.state === 'running')
    const allFinished = tools.length > 0 && tools.every((tool) => tool.tool.state === 'completed' || tool.tool.state === 'error')
    const completedValues = allFinished
        ? tools.map((tool) => tool.tool.completedAt).filter((value): value is number => value != null && Number.isFinite(value))
        : []
    const completedAt = allFinished && completedValues.length === tools.length && completedValues.length > 0
        ? Math.max(...completedValues)
        : null
    const durationEnd = running ? now : completedAt
    const durationMs = startedAt != null && durationEnd != null && durationEnd >= startedAt
        ? durationEnd - startedAt
        : null

    return { startedAt, completedAt, durationMs, running }
}

function ChevronIcon({ open, className }: { open: boolean; className?: string }) {
    return (
        <svg
            aria-hidden="true"
            className={cn('h-4 w-4 shrink-0 transition-transform transition-opacity duration-200', open ? 'rotate-90' : 'rotate-0', className)}
            viewBox="0 0 16 16"
            fill="none"
            data-state={open ? 'open' : 'closed'}
        >
            <path d="M6 3l5 5-5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    )
}

function useCollapsePresence(open: boolean): boolean {
    const [mounted, setMounted] = useState(open)
    useEffect(() => {
        if (open) {
            setMounted(true)
            return
        }
        if (!mounted) return
        const timer = window.setTimeout(() => setMounted(false), COLLAPSE_PRESENCE_MS)
        return () => window.clearTimeout(timer)
    }, [open, mounted])
    return mounted
}

function GroupSummaryIcon({ block, metadata }: { block: ToolGroupBlock; metadata: SessionMetadataSummary | null }) {
    const { t } = useTranslation()
    const first = block.tools[0]
    const semantic = useToolSemantic(first?.tool)
    const displayName = semantic?.canonicalName ?? first?.tool.name
    const presentation = useMemo(() => {
        if (!first || !displayName) return null
        return getToolPresentation({
            toolName: displayName,
            input: first.tool.input,
            result: first.tool.result,
            childrenCount: first.children.length,
            description: first.tool.nativeTitle ?? first.tool.description,
            metadata,
        }, t)
    }, [first, displayName, metadata, t])
    return (
        <span
            data-summary-group-icon="true"
            className="flex size-4 shrink-0 items-center justify-center text-[var(--app-hint)] group-hover/tool-summary:text-[var(--app-fg)]"
        >
            {presentation?.icon ?? <WrenchIcon className="h-3.5 w-3.5" />}
        </span>
    )
}

function ToolRow({
    tool,
    metadata,
    now,
    expanded,
    onToggle,
    loadingFullContent,
}: {
    tool: ToolCallBlock
    metadata: SessionMetadataSummary | null
    now: number
    expanded: boolean
    onToggle: () => void
    loadingFullContent: boolean
}) {
    const { t } = useTranslation()
    const semantic = useToolSemantic(tool.tool)
    const displayName = semantic?.canonicalName ?? tool.tool.name
    const presentation = useMemo(() => getToolPresentation({
        toolName: displayName,
        input: tool.tool.input,
        result: tool.tool.result,
        childrenCount: tool.children.length,
        description: tool.tool.nativeTitle ?? tool.tool.description,
        metadata,
    }, t), [displayName, tool, metadata, t])
    const actionLabel = zcodeToolActionLabel(tool, t)
    const headline = presentation.subtitle ?? presentation.title
    const stats = toolChangeStats(tool)
    const timing = getToolTimingDetails(tool.tool, now)
    const running = tool.tool.state === 'running'
    const stateTone = tool.tool.state === 'error'
        ? 'text-red-600'
        : tool.tool.state === 'pending'
            ? 'text-amber-600'
            : running
                ? 'text-[var(--app-fg)]'
                : 'text-[var(--app-hint)] group-hover/tool-row:text-[var(--app-fg)]'
    return (
        <div className="min-w-0" data-testid={`zcode-tool-row-${tool.id}`}>
            <button
                type="button"
                aria-expanded={expanded}
                data-testid={`tool-row-${tool.id}`}
                onClick={onToggle}
                className="summary-hover-text group/tool-row flex w-full min-w-0 items-center gap-2 rounded-md px-1 py-0.5 text-left text-sm transition-colors hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
            >
                <span className="flex h-4 w-4 shrink-0 items-center justify-center text-[var(--app-hint)] group-hover/tool-row:text-[var(--app-fg)] leading-none">
                    {presentation.icon}
                </span>
                <span
                    className={cn(
                        'shrink-0 whitespace-nowrap text-sm',
                        stateTone,
                        running && 'animated-gradient-text animated-gradient-text-foreground',
                    )}
                >
                    {actionLabel}
                </span>
                <span className="min-w-0 flex-1 truncate text-sm text-[var(--app-fg)]" title={headline}>
                    {headline}
                </span>
                {stats.added > 0 || stats.removed > 0 ? (
                    <span className="shrink-0 text-xs tabular-nums">
                        {stats.added > 0 ? <span className="text-[var(--app-diff-added-text)]">+{stats.added}</span> : null}
                        {stats.added > 0 && stats.removed > 0 ? ' ' : null}
                        {stats.removed > 0 ? <span className="text-[var(--app-diff-removed-text)]">-{stats.removed}</span> : null}
                    </span>
                ) : null}
                {timing.durationMs != null ? (
                    <span className="shrink-0 font-mono text-[11px] text-[var(--app-hint)]">
                        {formatDuration(timing.durationMs)}
                    </span>
                ) : null}
                {tool.tool.state === 'error' || tool.tool.state === 'pending' ? (
                    <span className={cn('shrink-0', toolStatusColorClass(tool.tool.state))}>
                        <ToolStatusIcon state={tool.tool.state} />
                    </span>
                ) : null}
                <ChevronIcon
                    open={expanded}
                    className="text-[var(--app-hint)] opacity-0 group-hover/tool-row:opacity-100 group-focus-visible/tool-row:opacity-100"
                />
            </button>
            {expanded ? (
                <div
                    data-testid="tool-inline-detail"
                    data-zcode-stream-animate="true"
                    className="mt-1 ml-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] px-3 pb-3 pt-2"
                >
                    <ToolDetailDialogContent
                        block={tool}
                        metadata={metadata}
                        loadingFullContent={loadingFullContent}
                        inline
                    />
                </div>
            ) : null}
        </div>
    )
}

function basename(value: string): string {
    return value.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) ?? value
}

function codexActionLabel(
    action: CodexCommandAction,
    t: (key: string, params?: Record<string, string | number>) => string
): { title: string; detail: string | null } {
    if (action.type === 'read') {
        const detail = safeGroupedLabelValue(action.name) ?? safeGroupedLabelValue(action.path)
        return { title: t('toolGroup.codex.read'), detail: detail ? basename(detail) : null }
    }
    if (action.type === 'listFiles') {
        return { title: t('toolGroup.codex.list'), detail: safeGroupedLabelValue(action.path) }
    }
    if (action.type === 'search') {
        const query = safeGroupedLabelValue(action.query)
        const path = safeGroupedLabelValue(action.path)
        return {
            title: t('toolGroup.codex.search'),
            detail: query && path
                ? t('toolGroup.codex.searchIn', { query, path })
                : query ?? path
        }
    }
    return { title: t('toolGroup.friendly.genericCommand'), detail: null }
}

function CodexExplorationRows(props: {
    tools: ToolCallBlock[]
    onSelect: (toolId: string) => void
}) {
    const { t } = useTranslation()
    return props.tools.flatMap((tool) => (
        getCodexCommandActions(tool).map((action, index) => {
            const label = codexActionLabel(action, t)
            return (
                <button
                    key={`${tool.id}:${index}`}
                    type="button"
                    className="summary-hover-text flex min-w-0 items-start gap-2 rounded-md px-1 py-0.5 text-left text-sm hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                    onClick={() => props.onSelect(tool.id)}
                >
                    <span className="shrink-0 text-[var(--app-hint)]">
                        {label.title}
                    </span>
                    {label.detail ? (
                        <span className="min-w-0 truncate text-[var(--app-fg)]">
                            {label.detail}
                        </span>
                    ) : null}
                </button>
            )
        })
    ))
}

export function ToolGroupCard(props: {
    block: ToolGroupBlock
    metadata: SessionMetadataSummary | null
}) {
    const { t } = useTranslation()
    const ctx = useHappyChatContext()
    // Sync/paging status comes from its own context: this card re-renders when it
    // flips, the message rows around it do not.
    const status = useHappyChatStatus()
    const [open, setOpen] = useState(props.block.defaultOpen)
    const [expandedToolId, setExpandedToolId] = useState<string | null>(null)
    const [selectedToolId, setSelectedToolId] = useState<string | null>(null)
    const [isHydratingHistory, setIsHydratingHistory] = useState(false)
    const [historyExhausted, setHistoryExhausted] = useState(false)
    const [now, setNow] = useState(() => Date.now())
    const hydrationRunRef = useRef(0)
    const contentMounted = useCollapsePresence(open)
    const groupTiming = getToolGroupTiming(props.block.tools, now)
    const isCodexExploration = props.block.presentationMode === 'codex-exploration'

    useEffect(() => {
        if (!groupTiming.running) return
        setNow(Date.now())
        const id = setInterval(() => setNow(Date.now()), TIMING_INTERVAL_MS)
        return () => clearInterval(id)
    }, [groupTiming.running, groupTiming.startedAt])

    useEffect(() => {
        hydrationRunRef.current += 1
        setOpen(props.block.defaultOpen)
        setSelectedToolId(null)
        setExpandedToolId(null)
        setIsHydratingHistory(false)
        setHistoryExhausted(false)
    }, [props.block.id, props.block.defaultOpen])

    useEffect(() => {
        if (!open) {
            hydrationRunRef.current += 1
            setIsHydratingHistory(false)
            setHistoryExhausted(false)
            return
        }
        if (!props.block.needsOlderHistory) {
            hydrationRunRef.current += 1
            setIsHydratingHistory(false)
            setHistoryExhausted(false)
            return
        }
        if (isHydratingHistory || historyExhausted) {
            return
        }
        if (status.isSyncingTail || status.isLoadingMoreMessages) {
            return
        }
        if (!status.hasMoreMessages) {
            hydrationRunRef.current += 1
            setIsHydratingHistory(false)
            setHistoryExhausted(true)
            return
        }

        const runId = hydrationRunRef.current + 1
        hydrationRunRef.current = runId
        setHistoryExhausted(false)
        setIsHydratingHistory(true)
        void ctx.loadOlderMessagesPreservingScroll()
            .then((result) => {
                if (hydrationRunRef.current !== runId) return
                setIsHydratingHistory(false)
                if (result === 'terminal-stop') {
                    setHistoryExhausted(true)
                }
            })
            .catch(() => {
                if (hydrationRunRef.current !== runId) return
                setIsHydratingHistory(false)
                setHistoryExhausted(true)
            })
    }, [
        open,
        props.block.needsOlderHistory,
        status.hasMoreMessages,
        status.isSyncingTail,
        status.isLoadingMoreMessages,
        ctx.loadOlderMessagesPreservingScroll,
        historyExhausted,
        isHydratingHistory,
    ])

    const selectedTool = useMemo(
        () => props.block.tools.find((tool) => tool.id === selectedToolId) ?? null,
        [props.block.tools, selectedToolId]
    )
    const expandedTool = useMemo(
        () => props.block.tools.find((tool) => tool.id === expandedToolId) ?? null,
        [props.block.tools, expandedToolId]
    )
    const detailTool = selectedTool ?? expandedTool
    const isLoadingDetail = useExpandTruncatedMessages(
        ctx.api,
        ctx.sessionId,
        detailTool !== null,
        detailTool?.truncatedMessageIds,
    )
    const selectedName = useToolSemantic(selectedTool?.tool)?.canonicalName ?? selectedTool?.tool.name
    const selectedPresentation = useMemo(() => {
        if (!selectedTool || selectedName === undefined) return null
        return getToolPresentation({
            toolName: selectedName,
            input: selectedTool.tool.input,
            result: selectedTool.tool.result,
            childrenCount: selectedTool.children.length,
            description: selectedTool.tool.nativeTitle ?? selectedTool.tool.description,
            metadata: props.metadata
        }, t)
    }, [selectedName, selectedTool, props.metadata, t])

    const groupRunning = groupTiming.running || props.block.summary.pendingCount > 0
    const primaryTitle = formatGroupedHeaderTitle(props.block, t)
    const summaryText = formatZCodeGroupSummary(props.block, !groupRunning, t)
    const headerLabel = isCodexExploration ? primaryTitle : summaryText

    return (
        <div
            data-testid="tool-group-card"
            data-berry-source-message-id={props.block.id}
            className="min-w-0 w-full max-w-full"
        >
            <div className="min-w-0">
                <button
                    type="button"
                    data-testid="tool-group-card-header"
                    onClick={() => {
                        setOpen((value) => {
                            if (value) setExpandedToolId(null)
                            return !value
                        })
                    }}
                    aria-expanded={open}
                    aria-label={headerLabel}
                    title={isCodexExploration ? primaryTitle : summaryText}
                    className="summary-hover-text group/tool-summary flex w-fit max-w-full min-w-0 cursor-pointer items-center gap-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                >
                    <GroupSummaryIcon block={props.block} metadata={props.metadata} />
                    <span
                        data-summary-group-statistics="true"
                        className={cn(
                            'min-w-0 truncate text-[var(--app-hint)] group-hover/tool-summary:text-[var(--app-fg)]',
                            groupRunning && 'animated-gradient-text animated-gradient-text-foreground',
                        )}
                    >
                        {headerLabel}
                    </span>
                    <ChevronIcon
                        open={open}
                        className="text-[var(--app-hint)] opacity-0 group-hover/tool-summary:opacity-100 group-focus-visible/tool-summary:opacity-100"
                    />
                </button>
            </div>

            {contentMounted ? (
                <div
                    data-testid="tool-group-collapse"
                    className="zcode-collapse-panel"
                    data-open={open ? 'true' : undefined}
                    aria-hidden={!open}
                >
                    <div className="zcode-collapse-inner">
                        <div className="mt-2 ml-2 flex max-h-[calc(16lh+30px)] flex-col gap-2 overflow-y-auto border-l border-[var(--app-border)] pl-4">
                            {isCodexExploration ? (
                                <CodexExplorationRows tools={props.block.tools} onSelect={setSelectedToolId} />
                            ) : props.block.tools.map((tool) => (
                                <ToolRow
                                    key={tool.id}
                                    tool={tool}
                                    metadata={props.metadata}
                                    now={now}
                                    expanded={expandedToolId === tool.id}
                                    onToggle={() => setExpandedToolId((current) => current === tool.id ? null : tool.id)}
                                    loadingFullContent={expandedToolId === tool.id && isLoadingDetail}
                                />
                            ))}

                            {isHydratingHistory ? (
                                <div className="mt-1 text-xs text-[var(--app-hint)]">
                                    {t('toolGroup.loadingOlderHistory')}
                                </div>
                            ) : null}
                            {!isHydratingHistory && historyExhausted && props.block.needsOlderHistory ? (
                                <div className="mt-1 text-xs text-[var(--app-hint)]">
                                    {t('toolGroup.historyUnavailable')}
                                </div>
                            ) : null}
                        </div>
                    </div>
                </div>
            ) : null}

            <Dialog open={selectedTool !== null} onOpenChange={(nextOpen) => {
                if (!nextOpen) setSelectedToolId(null)
            }}>
                <DialogContent className="max-w-2xl" closeButtonClassName="top-2" aria-describedby={undefined}>
                    {selectedTool && selectedPresentation ? (
                        <>
                            <DialogHeader className="text-left">
                                <DialogTitle>{selectedPresentation.title}</DialogTitle>
                            </DialogHeader>
                            <ToolDetailDialogContent
                                block={selectedTool}
                                metadata={props.metadata}
                                loadingFullContent={isLoadingDetail}
                            />
                        </>
                    ) : null}
                </DialogContent>
            </Dialog>
        </div>
    )
}
