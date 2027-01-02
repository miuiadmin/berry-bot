import { useEffect, useMemo, useRef, useState } from 'react'
import type { ToolGroupBlock } from '@/chat/toolGroups'
import type { ToolCallBlock } from '@/chat/types'
import { getCodexCommandActions, type CodexCommandAction } from '@/chat/codexCommandPresentation'
import type { SessionMetadataSummary } from '@/types/api'
import { useHappyChatContext, useHappyChatStatus } from '@/components/AssistantChat/context'
import { ToolDetailDialogContent, ToolStatusIcon, toolStatusColorClass } from '@/components/ToolCard/ToolCard'
import { useToolSemantic } from './ToolSemanticsProvider'
import { getToolPresentation } from '@/components/ToolCard/knownTools'
import { formatGroupedHeaderTitle, safeGroupedLabelValue } from '@/components/ToolCard/groupedPresentation'
import { ChevronRightIcon, WrenchIcon } from '@/components/ToolCard/icons'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/lib/use-translation'
import { useExpandTruncatedMessages } from '@/hooks/useExpandTruncatedMessages'
import { rememberedOpen, rememberOpen, rememberedSelection, rememberSelection } from '@/lib/expansionMemory'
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
            className="flex size-4 shrink-0 items-center justify-center text-[var(--app-fg-subtle)] group-hover/tool-summary:text-[var(--app-fg)] leading-none [&_svg]:size-4 [&_svg]:text-current"
        >
            {presentation?.icon ?? <WrenchIcon />}
        </span>
    )
}

function ToolRow({
    tool,
    metadata,
    expanded,
    onToggle,
    loadingFullContent,
}: {
    tool: ToolCallBlock
    metadata: SessionMetadataSummary | null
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
    const running = tool.tool.state === 'running'
    const stateTone = tool.tool.state === 'error'
        ? 'text-[var(--app-badge-error-text)]'
        : tool.tool.state === 'pending'
            ? 'text-[var(--app-badge-warning-text)]'
            : running
                ? 'text-[var(--app-fg)]'
                : 'text-[var(--app-fg-subtle)]'
    const preserveVerb = tool.tool.state === 'error' || tool.tool.state === 'pending'
    return (
        <div className="min-w-0" data-testid={`zcode-tool-row-${tool.id}`}>
            <button
                type="button"
                aria-expanded={expanded}
                data-testid={`tool-row-${tool.id}`}
                onClick={onToggle}
                className="zcode-work-row summary-hover-text group/tool-row flex w-full min-w-0 items-center gap-2 text-left text-ui-base transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
            >
                <span className="flex h-4 w-4 shrink-0 items-center justify-center text-[var(--app-fg-subtle)] group-hover/tool-row:text-[var(--app-fg)] leading-none [&_svg]:size-4 [&_svg]:text-current">
                    {presentation.icon}
                </span>
                <span
                    className={`shrink-0 whitespace-nowrap text-ui-base ${stateTone}${running ? ' animated-gradient-text animated-gradient-text-foreground' : ''}`}
                    data-summary-preserve-color={preserveVerb ? 'true' : undefined}
                >
                    {actionLabel}
                </span>
                <span className="min-w-0 flex-1 truncate text-ui-base text-[var(--app-fg-subtle)] transition-colors group-hover/tool-row:text-[var(--app-fg)]" title={headline}>
                    {headline}
                </span>
                {stats.added > 0 || stats.removed > 0 ? (
                    <span className="shrink-0 inline-flex items-center gap-2 whitespace-nowrap text-ui-base leading-none tabular-nums">
                        {stats.added > 0 ? <span className="text-[var(--app-diff-added-stat)]" data-summary-preserve-color="true">+{stats.added}</span> : null}
                        {stats.removed > 0 ? <span className="text-[var(--app-diff-removed-stat)]" data-summary-preserve-color="true">-{stats.removed}</span> : null}
                    </span>
                ) : null}
                {tool.tool.state === 'error' || tool.tool.state === 'pending' ? (
                    <span className={cn('inline-flex shrink-0 items-center', toolStatusColorClass(tool.tool.state))}>
                        <ToolStatusIcon state={tool.tool.state} />
                    </span>
                ) : null}
                <ChevronRightIcon
                    open={expanded}
                    className={cn('text-[var(--app-fg-subtlest)] opacity-0 group-hover/tool-row:opacity-100 group-focus-visible/tool-row:opacity-100', expanded && 'opacity-100')}
                />
            </button>
            {expanded ? (
                <div
                    data-testid="tool-inline-detail"
                    data-zcode-stream-animate="true"
                    className="mt-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-4 py-3"
                >
                    <ToolDetailDialogContent
                        block={tool}
                        metadata={metadata}
                        loadingFullContent={loadingFullContent}
                        inline
                        scrollable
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
                    className="zcode-work-row summary-hover-text flex min-w-0 items-start gap-2 text-left text-ui-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
                    onClick={() => props.onSelect(tool.id)}
                >
                    <span className="shrink-0 text-[var(--app-fg-subtle)]">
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
    /**
     * Render just the guide-less row list for an enclosing WorkSummaryGroup
     * (ZCode ConsecutiveSummaryGroup): the outer group owns the summary row,
     * collapse and left guide, so the card's own header/frame is omitted.
     */
    embedded?: boolean
}) {
    const embedded = props.embedded === true
    const { t } = useTranslation()
    const ctx = useHappyChatContext()
    // Sync/paging status comes from its own context: this card re-renders when it
    // flips, the message rows around it do not.
    const status = useHappyChatStatus()
    const memoryBase = ctx.sessionId ? `${ctx.sessionId}:tool-group:${props.block.id}` : null
    const openMemoryKey = memoryBase ? `${memoryBase}:open` : null
    const expandedMemoryKey = memoryBase ? `${memoryBase}:expanded-tool` : null
    const selectedMemoryKey = memoryBase ? `${memoryBase}:selected-tool` : null
    const [open, setOpenState] = useState(() => embedded || (rememberedOpen(openMemoryKey) ?? props.block.defaultOpen))
    const [expandedToolId, setExpandedToolIdState] = useState<string | null>(() => rememberedSelection(expandedMemoryKey) ?? null)
    const [selectedToolId, setSelectedToolIdState] = useState<string | null>(() => rememberedSelection(selectedMemoryKey) ?? null)
    const setOpen = (next: boolean | ((value: boolean) => boolean)) => {
        setOpenState((value) => {
            const resolved = typeof next === 'function' ? next(value) : next
            rememberOpen(openMemoryKey, resolved)
            return resolved
        })
    }
    const setExpandedToolId = (next: string | null | ((value: string | null) => string | null)) => {
        setExpandedToolIdState((value) => {
            const resolved = typeof next === 'function' ? next(value) : next
            rememberSelection(expandedMemoryKey, resolved)
            return resolved
        })
    }
    const setSelectedToolId = (next: string | null | ((value: string | null) => string | null)) => {
        setSelectedToolIdState((value) => {
            const resolved = typeof next === 'function' ? next(value) : next
            rememberSelection(selectedMemoryKey, resolved)
            return resolved
        })
    }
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
        setOpenState(rememberedOpen(openMemoryKey) ?? props.block.defaultOpen)
        setSelectedToolIdState(rememberedSelection(selectedMemoryKey) ?? null)
        setExpandedToolIdState(rememberedSelection(expandedMemoryKey) ?? null)
        setIsHydratingHistory(false)
        setHistoryExhausted(false)
        // Memory keys change with the group; restoring them is the point.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [props.block.id, props.block.defaultOpen, openMemoryKey, expandedMemoryKey, selectedMemoryKey])

    useEffect(() => {
        if (!open && !embedded) {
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
    const groupRunning = groupTiming.running || props.block.summary.pendingCount > 0
    const primaryTitle = formatGroupedHeaderTitle(props.block, t)
    const summaryText = formatZCodeGroupSummary(props.block, !groupRunning, t)
    const headerLabel = isCodexExploration ? primaryTitle : summaryText
    const rows = (
        <>
            {isCodexExploration ? (
                <CodexExplorationRows tools={props.block.tools} onSelect={setSelectedToolId} />
            ) : props.block.tools.map((tool) => (
                <ToolRow
                    key={tool.id}
                    tool={tool}
                    metadata={props.metadata}
                    expanded={expandedToolId === tool.id}
                    onToggle={() => setExpandedToolId((current) => current === tool.id ? null : tool.id)}
                    loadingFullContent={expandedToolId === tool.id && isLoadingDetail}
                />
            ))}

            {isHydratingHistory ? (
                <div className="mt-1 text-ui-sm text-[var(--app-fg-subtle)]">
                    {t('toolGroup.loadingOlderHistory')}
                </div>
            ) : null}
            {!isHydratingHistory && historyExhausted && props.block.needsOlderHistory ? (
                <div className="mt-1 text-ui-sm text-[var(--app-fg-subtle)]">
                    {t('toolGroup.historyUnavailable')}
                </div>
            ) : null}
        </>
    )
    const codexDetail = isCodexExploration && selectedTool ? (
        <div className="relative mt-2 ml-2 flex min-w-0 flex-col pl-4 before:absolute before:inset-y-0 before:left-0 before:border-l before:border-[var(--app-border)]">
            <div
                data-testid="tool-inline-detail"
                data-zcode-stream-animate="true"
                className="flex min-w-0 flex-col gap-3 rounded-xl border border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-4 py-3"
            >
                <ToolDetailDialogContent
                    block={selectedTool}
                    metadata={props.metadata}
                    loadingFullContent={isLoadingDetail}
                    inline
                    scrollable
                />
            </div>
        </div>
    ) : null

    if (embedded) {
        return (
            <div
                data-testid="tool-group-embedded"
                data-berry-source-message-id={props.block.id}
                className="min-w-0 w-full max-w-full flex flex-col gap-2"
            >
                {rows}
                {codexDetail}
            </div>
        )
    }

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
                    className="zcode-work-row summary-hover-text group/tool-summary flex w-fit max-w-full min-w-0 cursor-pointer items-center gap-2 text-left text-ui-base transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
                >
                    <GroupSummaryIcon block={props.block} metadata={props.metadata} />
                    <span
                        data-summary-group-statistics="true"
                        className={cn(
                            'min-w-0 truncate text-[var(--app-fg-subtle)]',
                            groupRunning && 'animated-gradient-text animated-gradient-text-foreground',
                        )}
                    >
                        {headerLabel}
                    </span>
                    <ChevronRightIcon
                        open={open}
                        className="text-[var(--app-fg-subtlest)] opacity-0 group-hover/tool-summary:opacity-100 group-focus-visible/tool-summary:opacity-100"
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
                        <div className="mt-2 text-ui-base">
                            <div className="zcode-work-rows zcode-work-list relative ml-2 flex flex-col gap-2 pl-4 before:absolute before:inset-y-0 before:left-0 before:border-l before:border-[var(--app-border)]">
                                {rows}
                            </div>
                        </div>
                        {codexDetail}
                    </div>
                </div>
            ) : null}
        </div>
    )
}
