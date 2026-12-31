import type { ChatBlock, ChatToolCall, ToolCallBlock } from '@/chat/types'
import type { ApiClient } from '@/api/client'
import type { SessionMetadataSummary } from '@/types/api'
import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { getClaudeModelLabel, isObject, safeStringify } from '@berry/protocol'
import { CodeBlock } from '@/components/CodeBlock'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { PermissionFooter, permissionFooterContent } from '@/components/ToolCard/PermissionFooter'
import { CodexPlanFooter } from '@/components/ToolCard/CodexPlanFooter'
import { AskUserQuestionFooter } from '@/components/ToolCard/AskUserQuestionFooter'
import { RequestUserInputFooter } from '@/components/ToolCard/RequestUserInputFooter'
import { isAskUserQuestionToolName } from '@/components/ToolCard/askUserQuestion'
import { isRequestUserInputToolName } from '@/components/ToolCard/requestUserInput'
import { ChevronRightIcon } from '@/components/ToolCard/icons'
import { useToolSemantic } from './ToolSemanticsProvider'
import { getToolPresentation } from '@/components/ToolCard/knownTools'
import { ZCodeCommandPreview } from '@/components/ToolCard/ZCodeCommandPreview'
import { toolChangeStats, zcodeToolActionLabel } from '@/components/ToolCard/zcodeToolPresentation'
import { getToolFullViewComponent, getToolViewComponent } from '@/components/ToolCard/views/_all'
import { getToolResultViewComponent } from '@/components/ToolCard/views/_results'
import { TaskChildLabel, TaskStateIcon } from '@/components/ToolCard/helpers'
import { toolDurationMs } from '@/components/ToolCard/toolDuration'
import { formatDuration, formatMessageTimestampTitle } from '@/chat/presentation'
import { getToolGroupActionKind, isTerminalToolBlock } from '@/chat/toolGroups'
import type { TerminalToolDisplayMode } from '@/hooks/useToolCardDisplayMode'
import { getInputStringAny, truncate } from '@/lib/toolInputUtils'
import { resolveToolNameAlias } from '@/components/ToolCard/toolNameAliases'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/lib/use-translation'
import { TraceSection } from '@/components/ToolCard/trace'
import { isSubagentToolName } from '@/chat/subagentTool'
import { Spinner } from '@/components/Spinner'
import { useExpandTruncatedMessages } from '@/hooks/useExpandTruncatedMessages'
import { rememberedOpen, rememberOpen } from '@/lib/expansionMemory'

const ELAPSED_INTERVAL_MS = 1000
// Canonical spellings only; flavor ids resolve through resolveToolNameAlias.
const TERMINAL_RELATED_TOOL_NAMES = new Set([
    'Bash',
    'CodexBash',
    'shell_command',
    'run_shell_command',
    'Shell',
    'run_command',
    'execute_command',
    'terminal',
])

export function shouldUseCompactTerminalToolCard(
    toolName: string,
    terminalToolDisplayMode: TerminalToolDisplayMode,
    terminalTool = TERMINAL_RELATED_TOOL_NAMES.has(resolveToolNameAlias(toolName))
): boolean {
    return terminalTool && terminalToolDisplayMode === 'compact'
}

export function shouldShowInlineToolCardBody(
    toolName: string,
    presentationMinimal: boolean,
    terminalToolDisplayMode: TerminalToolDisplayMode,
    terminalTool = TERMINAL_RELATED_TOOL_NAMES.has(resolveToolNameAlias(toolName))
): boolean {
    if (isSubagentToolName(toolName)) return false
    if (terminalTool) {
        return terminalToolDisplayMode === 'detailed'
    }
    return !presentationMinimal
}

export { isTerminalToolBlock }

/** Tools whose invocation input is a shell command rendered as a bash CodeBlock ("Command" title). */
const COMMAND_INPUT_TOOL_NAMES = new Set(['Bash', 'CodexBash', 'bash'])

export function isCommandInputToolName(toolName: string): boolean {
    return COMMAND_INPUT_TOOL_NAMES.has(toolName)
}

export function getToolTimingDetails(tool: ChatToolCall, now: number): {
    startedAt: number | null
    completedAt: number | null
    durationMs: number | null
} {
    if (tool.state === 'pending') {
        return { startedAt: null, completedAt: null, durationMs: null }
    }

    const active = tool.state === 'running'
    const hasExecPair = tool.execStartedAt != null && tool.execCompletedAt != null
    const startedAt = tool.startUnavailable ? null : active || !hasExecPair
        ? (tool.startedAt ?? tool.createdAt)
        : tool.execStartedAt
    const completedAt = active
        ? null
        : (hasExecPair ? tool.execCompletedAt : tool.completedAt)
    const liveDurationMs = active && startedAt != null ? Math.max(0, now - startedAt) : null

    return {
        startedAt,
        completedAt,
        durationMs: toolDurationMs(tool) ?? liveDurationMs,
    }
}

export function formatCompactToolTimestamp(value: number): string {
    return new Date(value).toLocaleTimeString(undefined, {
        hour: 'numeric',
        minute: '2-digit',
        second: '2-digit',
    })
}

export function ToolTimingSummary(props: {
    startedAt: number | null
    completedAt: number | null
    durationMs: number | null
}) {
    const { t } = useTranslation()
    if (props.durationMs == null) return null

    // Collapsed headers carry only the duration — a wall-clock start and
    // finish read like progress-report noise next to the tool name. They stay
    // reachable on hover (title tooltip) and in the detail dialog, which
    // renders the full timing grid.
    const tooltip = [
        props.startedAt != null ? `${t('tool.startedAt')} ${formatCompactToolTimestamp(props.startedAt)}` : null,
        props.completedAt != null ? `${t('tool.completedAt')} ${formatCompactToolTimestamp(props.completedAt)}` : null,
        `${t('tool.duration')} ${formatDuration(props.durationMs)}`,
    ].filter((item): item is string => item !== null).join(' · ')

    return (
        <span className="shrink-0 font-mono text-ui-caption tabular-nums text-[var(--app-fg-subtlest)]" title={tooltip} data-summary-preserve-color="true">
            {formatDuration(props.durationMs)}
        </span>
    )
}

function ToolCardTimingSummary(props: { tool: ChatToolCall }) {
    const tool = props.tool
    const [now, setNow] = useState(() => Date.now())
    const isPendingQuestion = tool.state === 'pending'
        && tool.permission?.status === 'pending'
        && (isAskUserQuestionToolName(tool.name) || isRequestUserInputToolName(tool.name))
    const askedAt = isPendingQuestion
        ? tool.startedAt ?? tool.permission?.createdAt ?? null
        : tool.startedAt ?? tool.createdAt
    const active = tool.state === 'running' || isPendingQuestion

    useEffect(() => {
        if (!active) return
        setNow(Date.now())
        const id = setInterval(() => setNow(Date.now()), ELAPSED_INTERVAL_MS)
        return () => clearInterval(id)
    }, [active, tool.startedAt, tool.createdAt, tool.permission?.createdAt])

    if (isPendingQuestion) {
        if (askedAt == null) return null
        return <ToolTimingSummary startedAt={askedAt} completedAt={null} durationMs={Math.max(0, now - askedAt)} />
    }

    return <ToolTimingSummary {...getToolTimingDetails(tool, now)} />
}

function ToolTimingDetails(props: { block: ToolCallBlock }) {
    const { t } = useTranslation()
    const tool = props.block.tool
    const active = tool.state === 'running'
    const [now, setNow] = useState(() => Date.now())

    useEffect(() => {
        if (!active) return
        setNow(Date.now())
        const id = setInterval(() => setNow(Date.now()), ELAPSED_INTERVAL_MS)
        return () => clearInterval(id)
    }, [active, tool.startedAt, tool.createdAt])

    const { startedAt, completedAt, durationMs } = getToolTimingDetails(tool, now)
    const rows = [
        startedAt != null ? [t('tool.startedAt'), formatMessageTimestampTitle(new Date(startedAt))] : null,
        !active && completedAt != null ? [t('tool.completedAt'), formatMessageTimestampTitle(new Date(completedAt))] : null,
        durationMs != null ? [t('tool.duration'), formatDuration(durationMs)] : null,
    ].filter((row): row is string[] => row !== null)

    if (rows.length === 0) return null

    return (
        <div className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-ui-sm">
            {rows.map(([label, value]) => (
                <div key={label} className="contents">
                    <span className="font-medium text-[var(--app-fg-subtle)]">{label}</span>
                    <span className="font-mono tabular-nums text-[var(--app-fg-subtle)]">{value}</span>
                </div>
            ))}
        </div>
    )
}

// Matches the full SDK model ids Claude Code echoes back for subagents
// (e.g. `claude-sonnet-4-5-20250929`, `claude-opus-4-8`) — a lowercase name,
// a major/minor version, and an optional 8-digit date suffix to discard.
const CLAUDE_SDK_MODEL_ID_PATTERN = /^claude-([a-z]+)-(\d+)-(\d+)(?:-\d{8})?$/

/**
 * Formats a raw model id for compact display in the subagent badge.
 *
 * Reuses this repo's existing "friendly label, else raw fallback" idiom
 * (see `getClaudeComposerModelOptions` in claudeModelOptions.ts, which does
 * `getClaudeModelLabel(model) ?? model`): `getClaudeModelLabel` only maps the
 * short preset aliases ('sonnet'/'opus'/'fable'), not the full SDK model ids
 * a subagent's own `model` field actually carries, so this adds a second,
 * narrow fallback that extracts just the name + version from the SDK id
 * shape and drops the date suffix. Anything that matches neither (Gemini,
 * Codex, OpenCode, or any future format) is returned as-is — this
 * deliberately doesn't try to parse formats it doesn't recognize.
 */
export function formatSubagentModelLabel(model: string): string {
    const presetLabel = getClaudeModelLabel(model)
    if (presetLabel) return presetLabel

    const match = model.match(CLAUDE_SDK_MODEL_ID_PATTERN)
    if (match) {
        const [, name, major, minor] = match
        return `${name.charAt(0).toUpperCase()}${name.slice(1)} ${major}.${minor}`
    }

    return model
}

/**
 * Derives the model(s) a subagent (Task/Agent tool call) actually executed
 * under, from its own child blocks — not from the parent `ToolCallBlock.model`,
 * which reflects the *calling* session's model and would misattribute the
 * subagent's model if used directly (see reducerTimeline.ts sidechain handling).
 *
 * Every child block produced by reducing the subagent's sidechain carries the
 * `model` of the assistant message it came from. A subagent run can switch
 * models mid-run (e.g. `--fallback-model` kicking in under overload), so this
 * collects the distinct non-null/non-empty raw values in first-seen order —
 * the same "seenModels" pattern `aggregateResponseGroups`
 * (web/src/lib/assistant-runtime.ts) already uses for top-level multi-turn
 * message metadata, reused here rather than inventing a new convention — then
 * formats each for display and joins them. When a backend does not expose
 * child messages, an explicit per-invocation model is still authoritative.
 * The caller/session model is deliberately never used as a fallback.
 */
export function getSubagentModel(children: ChatBlock[], explicitModel?: string | null): string | null {
    const seenModels: string[] = []
    for (const child of children) {
        if ('model' in child && child.model && !seenModels.includes(child.model)) {
            seenModels.push(child.model)
        }
    }
    if (seenModels.length > 0) return seenModels.map(formatSubagentModelLabel).join(', ')
    return explicitModel ? formatSubagentModelLabel(explicitModel) : null
}

function getTaskSummaryChildren(block: ToolCallBlock): { visible: ToolCallBlock[]; remaining: number } | null {
    if (!isSubagentToolName(block.tool.name)) return null

    const children = block.children
        .filter((child): child is ToolCallBlock => child.kind === 'tool-call')
        .filter((child) => child.tool.state === 'pending' || child.tool.state === 'running' || child.tool.state === 'completed' || child.tool.state === 'error')

    if (children.length === 0) return null

    const visible = children.slice(-3)
    return { visible, remaining: children.length - visible.length }
}

function renderTaskSummary(
    block: ToolCallBlock,
    metadata: SessionMetadataSummary | null,
    t: (key: string, params?: Record<string, string | number>) => string,
): ReactNode | null {
    const summary = getTaskSummaryChildren(block)
    if (!summary) return null

    const visible = summary.visible
    const remaining = summary.remaining

    return (
        <div className="flex flex-col gap-1">
            {visible.map((child) => (
                <div key={child.id} className="flex min-w-0 items-center gap-2">
                    <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                        <TaskStateIcon state={child.tool.state} />
                    </span>
                    <span className="min-w-0 flex-1 break-all text-ui-sm text-[var(--app-fg-subtle)]">
                        <TaskChildLabel child={child} metadata={metadata} t={t} />
                    </span>
                </div>
            ))}
            {remaining > 0 ? (
                <div className="text-ui-sm text-[var(--app-fg-subtle)]">
                    (+{remaining} more)
                </div>
            ) : null}
        </div>
    )
}

function renderToolInput(block: ToolCallBlock, surface: 'inline' | 'dialog' = 'inline'): ReactNode {
    const collapseLongContent = surface === 'inline'
    // The inline surface renders inside a role="button" preview, so the
    // wrap toggle's <button> would nest inside an interactive ancestor
    // (invalid HTML / hydration violation). Suppress it for inline; the
    // dialog surface (button-free) keeps the toggle.
    const codeBlockSurfaceProps = surface === 'dialog'
        ? { size: 'comfortable' as const, scrollY: true }
        : { showWrapToggle: false }
    const toolName = block.tool.name
    const input = block.tool.input

    // No invocation input (e.g. agy's async background-task results): show a
    // muted placeholder instead of dumping the literal "undefined"/"null".
    if (input === undefined || input === null) {
        return <div className="text-ui-sm text-[var(--app-fg-subtle)]">—</div>
    }

    if (isSubagentToolName(toolName) && isObject(input) && typeof input.prompt === 'string') {
        return <MarkdownRenderer content={input.prompt} />
    }

    const commandArray = isObject(input) && Array.isArray(input.command) ? input.command : null
    if (isTerminalToolBlock(block)) {
        const cmd = Array.isArray(commandArray)
            ? commandArray.filter((part) => typeof part === 'string').join(' ')
            : getInputStringAny(input, ['command', 'cmd'])
        if (cmd) {
            return <CodeBlock code={cmd} language="bash" title="Command" collapseLongContent={collapseLongContent} {...codeBlockSurfaceProps} />
        }
    }

    return <CodeBlock code={safeStringify(input)} language="json" title="Input" collapseLongContent={collapseLongContent} {...codeBlockSurfaceProps} />
}

export function ToolStatusIcon(props: { state: ToolCallBlock['tool']['state'] }) {
    if (props.state === 'completed') {
        return (
            <svg className="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none">
                <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
                <path d="M5.2 8.3l1.8 1.8 3.8-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
        )
    }
    if (props.state === 'error') {
        return (
            <svg className="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none">
                <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
                <path d="M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
        )
    }
    if (props.state === 'pending') {
        return (
            <svg className="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none">
                <rect x="4.5" y="7" width="7" height="6" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
                <path d="M6 7V5.8a2 2 0 0 1 4 0V7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
        )
    }
    return (
        <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none">
            <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2.5" opacity="0.25" />
            <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" opacity="0.75" />
        </svg>
    )
}

export function toolStatusColorClass(state: ToolCallBlock['tool']['state']): string {
    if (state === 'completed') return 'text-[var(--app-badge-success-text)]'
    if (state === 'error') return 'text-[var(--app-badge-error-text)]'
    if (state === 'pending') return 'text-[var(--app-badge-warning-text)]'
    return 'text-[var(--app-fg-subtle)]'
}

function DetailsIcon() {
    return (
        <svg className="h-4 w-4" viewBox="0 0 16 16" fill="none">
            <path d="M6 3l5 5-5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    )
}

const INLINE_PREVIEW_INTERACTIVE_SELECTOR = 'a, button, input, textarea, select, summary, [role="button"], [contenteditable="true"]'

function isNestedInteractiveElement(event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>): boolean {
    if (event.target === event.currentTarget) return false
    if (!(event.target instanceof Element)) return false

    const interactive = event.target.closest(INLINE_PREVIEW_INTERACTIVE_SELECTOR)
    return interactive !== null && interactive !== event.currentTarget
}

type ToolCardProps = {
    api: ApiClient
    sessionId: string
    metadata: SessionMetadataSummary | null
    terminalToolDisplayMode: TerminalToolDisplayMode
    disabled: boolean
    onDone: () => void
    block: ToolCallBlock
}

export function ToolDetailDialogContent(props: {
    block: ToolCallBlock
    metadata: SessionMetadataSummary | null
    loadingFullContent?: boolean
    /** Rendered inside a tool row instead of a modal dialog. */
    inline?: boolean
    /** Give this inline detail its own bounded scroll area (single-tool rows). */
    scrollable?: boolean
}) {
    const { t } = useTranslation()
    const toolName = props.block.tool.name
    const commandText = props.inline && getToolGroupActionKind(props.block) === 'command'
        ? (getInputStringAny(props.block.tool.input, ['command', 'cmd'])
            ?? (Array.isArray((props.block.tool.input as { command?: unknown } | null)?.command)
                ? ((props.block.tool.input as { command: unknown[] }).command.filter((part): part is string => typeof part === 'string').join(' '))
                : null))
        : null
    const FullToolView = getToolFullViewComponent(toolName)
    const ResultToolView = getToolResultViewComponent(toolName, props.block)
    const permission = props.block.tool.permission
    const isAskUserQuestion = isAskUserQuestionToolName(toolName)
    const isRequestUserInput = isRequestUserInputToolName(toolName)
    const isQuestionTool = isAskUserQuestion || isRequestUserInput
    const isQuestionToolWithAnswers = isQuestionTool
        && permission?.answers
        && Object.keys(permission.answers).length > 0
    const inlineScroll = props.inline === true && props.scrollable === true
    return (
        <div
            data-berry-nested-scroll={inlineScroll ? 'true' : undefined}
            className={props.inline
                ? `flex min-w-0 flex-col gap-3${inlineScroll ? ' berry-inner-scroll max-h-[min(60dvh,32rem)] overflow-y-auto pr-1' : ''}`
                : 'mt-3 flex max-h-[75vh] flex-col gap-4 overflow-auto'}
        >
            {props.loadingFullContent ? (
                <div
                    role="status"
                    aria-live="polite"
                    data-berry-loading-full-content="true"
                    className="flex items-center gap-2 rounded-lg bg-[var(--app-subtle-bg)] px-2.5 py-1.5 text-ui-sm text-[var(--app-fg-subtle)]"
                >
                    <Spinner size="sm" label={null} className="text-current" />
                    <span>{t('misc.loading')}</span>
                </div>
            ) : null}
            <ToolTimingDetails block={props.block} />
            <div>
                <div className="mb-1 text-ui-sm font-medium text-[var(--app-fg-subtle)]">
                    {isQuestionToolWithAnswers ? t('tool.questionsAnswers') : t('tool.input')}
                </div>
                {commandText ? (
                    <ZCodeCommandPreview command={commandText} />
                ) : FullToolView ? (
                    <FullToolView block={props.block} metadata={props.metadata} surface="dialog" />
                ) : (
                    renderToolInput(props.block, 'dialog')
                )}
            </div>
            <TraceSection block={props.block} metadata={props.metadata} />
            {!isQuestionToolWithAnswers ? (
                <div>
                    <div className="mb-1 text-ui-sm font-medium text-[var(--app-fg-subtle)]">{t('tool.result')}</div>
                    <ResultToolView block={props.block} metadata={props.metadata} surface="dialog" />
                </div>
            ) : null}
        </div>
    )
}

function ToolCardInner(props: ToolCardProps) {
    const { t } = useTranslation()
    const detailMemoryKey = props.sessionId ? `${props.sessionId}:tool:${props.block.id}:detail` : null
    const [detailsOpen, setDetailsOpenState] = useState(() => rememberedOpen(detailMemoryKey) ?? false)
    useEffect(() => {
        setDetailsOpenState(rememberedOpen(detailMemoryKey) ?? false)
    }, [detailMemoryKey])
    const setDetailsOpen = (next: boolean | ((value: boolean) => boolean)) => {
        setDetailsOpenState((value) => {
            const resolved = typeof next === 'function' ? next(value) : next
            rememberOpen(detailMemoryKey, resolved)
            return resolved
        })
    }
    const isLoadingFullContent = useExpandTruncatedMessages(
        props.api,
        props.sessionId,
        detailsOpen,
        props.block.truncatedMessageIds,
    )
    const semantic = useToolSemantic(props.block.tool)
    const displayName = semantic?.canonicalName ?? props.block.tool.name
    const presentation = useMemo(() => getToolPresentation({
        toolName: displayName,
        input: props.block.tool.input,
        result: props.block.tool.result,
        childrenCount: props.block.children.length,
        description: props.block.tool.nativeTitle ?? props.block.tool.description,
        metadata: props.metadata,
        pending: props.block.tool.permission?.status === 'pending'
    }, t), [
        displayName,
        props.block.tool.input,
        props.block.tool.result,
        props.block.children.length,
        props.block.tool.nativeTitle,
        props.block.tool.description,
        props.metadata,
        props.block.tool.permission?.status,
        t
    ])

    const toolName = props.block.tool.name
    const toolTitle = presentation.title
    const taskSummary = renderTaskSummary(props.block, props.metadata, t)
    const subagentModel = isSubagentToolName(toolName)
        ? getSubagentModel(props.block.children, getInputStringAny(props.block.tool.input, ['model']))
        : null
    const isTerminalTool = semantic?.category === 'shell' || isTerminalToolBlock(props.block)
    const useCompactTerminalCard = shouldUseCompactTerminalToolCard(toolName, props.terminalToolDisplayMode, isTerminalTool)
    const showInline = shouldShowInlineToolCardBody(toolName, presentation.minimal, props.terminalToolDisplayMode, isTerminalTool)
    const CompactToolView = showInline ? getToolViewComponent(toolName, props.block.tool) : null
    const compactViewOwnsInteractions = toolName === 'CodexDiff'
    const ResultToolView = getToolResultViewComponent(toolName, props.block)
    const permission = props.block.tool.permission
    const isAskUserQuestion = isAskUserQuestionToolName(toolName)
    const isRequestUserInput = isRequestUserInputToolName(toolName)
    const isQuestionTool = isAskUserQuestion || isRequestUserInput
    const showsPermissionFooter = permissionFooterContent(permission, toolName, props.block.tool.input) !== null
    const hasBody = showInline || taskSummary !== null || showsPermissionFooter
    const bodyVisible = hasBody || detailsOpen
    // The body wrapper already carries the one 8px offset from the row; the
    // content inside never changes its own top margin as the tool changes
    // state, so a pending → running → completed transition cannot jump.
    const inlineBodySpacing = 'mt-0'
    const stateColor = toolStatusColorClass(props.block.tool.state)
    const genericTool = getToolGroupActionKind(props.block) === 'other'
    const actionLabel = genericTool && toolTitle
        ? toolTitle
        : zcodeToolActionLabel(props.block, t)
    const stats = toolChangeStats(props.block)
    const running = props.block.tool.state === 'running'
    const stateTone = props.block.tool.state === 'error'
        ? 'text-[var(--app-badge-error-text)]'
        : props.block.tool.state === 'pending'
            ? 'text-[var(--app-badge-warning-text)]'
            : running
                ? 'text-[var(--app-fg)]'
                : 'text-[var(--app-fg-subtle)]'
    const preserveVerb = props.block.tool.state === 'error' || props.block.tool.state === 'pending'
    const headline = genericTool
        ? (presentation.subtitle && presentation.subtitle !== toolTitle ? presentation.subtitle : null)
        : (presentation.subtitle ?? presentation.title ?? toolTitle)
    const openDetailsFromInlinePreview = (event: MouseEvent<HTMLElement>) => {
        if (isNestedInteractiveElement(event)) return
        setDetailsOpen(true)
    }
    const openDetailsFromInlinePreviewKeyDown = (event: KeyboardEvent<HTMLElement>) => {
        if (isNestedInteractiveElement(event)) return
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            setDetailsOpen(true)
        }
    }

    return (
        <div
            data-berry-source-message-id={`tool-call:${props.block.id}`}
            data-testid={`zcode-single-tool-${props.block.id}`}
            className="min-w-0 w-full max-w-full"
        >
            <button
                type="button"
                data-testid={`tool-card-header-${props.block.id}`}
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen((value) => !value)}
                title={toolTitle}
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
                {headline ? (
                    <span className="min-w-0 flex-1 truncate text-ui-base text-[var(--app-fg-subtle)] transition-colors group-hover/tool-row:text-[var(--app-fg)]">
                        {headline}
                    </span>
                ) : <span className="min-w-0 flex-1" />}
                {stats.added > 0 || stats.removed > 0 ? (
                    <span className="shrink-0 inline-flex items-center gap-2 whitespace-nowrap text-ui-base leading-none tabular-nums">
                        {stats.added > 0 ? <span className="text-[var(--app-diff-added-stat)]" data-summary-preserve-color="true">+{stats.added}</span> : null}
                        {stats.removed > 0 ? <span className="text-[var(--app-diff-removed-stat)]" data-summary-preserve-color="true">-{stats.removed}</span> : null}
                    </span>
                ) : null}
                {subagentModel ? (
                    <span
                        className="inline-block max-w-28 truncate rounded bg-[var(--app-subtle-bg)] px-1.5 py-0.5 font-mono text-ui-xs leading-none text-[var(--app-fg-subtle)] max-[360px]:hidden sm:max-w-40"
                        title={subagentModel}
                        data-summary-preserve-color="true"
                    >
                        {subagentModel}
                    </span>
                ) : null}
                <span className="ml-auto inline-flex shrink-0 items-center gap-2">
                    {props.block.tool.state === 'pending'
                        || (isQuestionTool && permission?.status === 'pending') ? (
                            <ToolCardTimingSummary tool={props.block.tool} />
                        ) : null}
                    {props.block.tool.state !== 'completed' ? (
                        <span className={cn('inline-flex shrink-0 items-center', stateColor)}>
                            <ToolStatusIcon state={props.block.tool.state} />
                        </span>
                    ) : null}
                    <ChevronRightIcon
                        open={detailsOpen}
                        className={cn('text-[var(--app-fg-subtlest)] opacity-0 group-hover/tool-row:opacity-100 group-focus-visible/tool-row:opacity-100', detailsOpen && 'opacity-100')}
                    />
                </span>
            </button>

            {bodyVisible ? (
                <div className="relative mt-2 ml-2 flex min-w-0 flex-col gap-2 pl-4 before:absolute before:inset-y-0 before:left-0 before:border-l before:border-[var(--app-border)]">
                    {taskSummary ? taskSummary : null}
                    {showInline ? (
                        CompactToolView ? (
                            compactViewOwnsInteractions ? (
                                <div className={cn(inlineBodySpacing, 'rounded-xl')}>
                                    <CompactToolView block={props.block} metadata={props.metadata} surface="inline" />
                                </div>
                            ) : (
                                <div
                                    className={cn(inlineBodySpacing, 'cursor-pointer rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]')}
                                    role="button"
                                    tabIndex={0}
                                    onClick={openDetailsFromInlinePreview}
                                    onKeyDown={openDetailsFromInlinePreviewKeyDown}
                                >
                                    <CompactToolView block={props.block} metadata={props.metadata} surface="inline" />
                                </div>
                            )
                        ) : (
                            <div className={cn(inlineBodySpacing, 'flex flex-col gap-4')}>
                                <div
                                    className="cursor-pointer rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
                                    role="button"
                                    tabIndex={0}
                                    onClick={openDetailsFromInlinePreview}
                                    onKeyDown={openDetailsFromInlinePreviewKeyDown}
                                >
                                    <div className="mb-1 text-ui-sm font-medium text-[var(--app-fg-subtle)]">{t('tool.input')}</div>
                                    {renderToolInput(props.block, 'inline')}
                                </div>
                                <div
                                    className="cursor-pointer rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
                                    role="button"
                                    tabIndex={0}
                                    onClick={openDetailsFromInlinePreview}
                                    onKeyDown={openDetailsFromInlinePreviewKeyDown}
                                >
                                    <div className="mb-1 text-ui-sm font-medium text-[var(--app-fg-subtle)]">{t('tool.result')}</div>
                                    <ResultToolView block={props.block} metadata={props.metadata} surface="inline" />
                                </div>
                            </div>
                        )
                    ) : null}

                    {detailsOpen ? (
                        <div
                            data-testid="tool-inline-detail"
                            data-zcode-stream-animate="true"
                            className="rounded-xl border border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-4 py-3"
                        >
                            <ToolDetailDialogContent
                                block={props.block}
                                metadata={props.metadata}
                                loadingFullContent={isLoadingFullContent}
                                inline
                                scrollable
                            />
                        </div>
                    ) : null}

                    {(toolName === 'ExitPlanMode' || toolName === 'exit_plan_mode') && !permission ? (
                        <CodexPlanFooter planId={props.block.tool.id} />
                    ) : null}
                    {isAskUserQuestion && permission?.status === 'pending' ? (
                        <AskUserQuestionFooter
                            api={props.api}
                            sessionId={props.sessionId}
                            tool={props.block.tool}
                            disabled={props.disabled}
                            onDone={props.onDone}
                        />
                    ) : isRequestUserInput && permission?.status === 'pending' ? (
                        <RequestUserInputFooter
                            api={props.api}
                            sessionId={props.sessionId}
                            tool={props.block.tool}
                            disabled={props.disabled}
                            onDone={props.onDone}
                        />
                    ) : (
                        <PermissionFooter
                            api={props.api}
                            sessionId={props.sessionId}
                            metadata={props.metadata}
                            tool={props.block.tool}
                            disabled={props.disabled}
                            onDone={props.onDone}
                        />
                    )}
                </div>
            ) : null}
        </div>
    )
}

export const ToolCard = memo(ToolCardInner)
