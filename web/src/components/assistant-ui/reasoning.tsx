import { useState, useContext, useEffect, useMemo, useRef, type FC, type PropsWithChildren } from 'react'
import {
    useAuiState,
    type ReasoningGroupProps,
    type ReasoningMessagePartComponent,
} from '@assistant-ui/react'
import { MarkdownTextPrimitive } from '@assistant-ui/react-markdown'
import { cn } from '@/lib/utils'
import { useReasoningCollapse } from '@/hooks/useReasoningCollapse'
import { useExpandTruncatedMessages } from '@/hooks/useExpandTruncatedMessages'
import { useOptionalHappyChatContext } from '@/components/AssistantChat/context'
import { useHubClock } from '@/lib/app-context'
import { rememberedOpen, rememberOpen } from '@/lib/expansionMemory'
import { I18nContext } from '@/lib/i18n-context'
import {
    MARKDOWN_CLASSNAME,
    MARKDOWN_COMPONENTS_BY_LANGUAGE,
    MARKDOWN_PLUGINS,
    MARKDOWN_REHYPE_PLUGINS,
    defaultComponents,
    denyOnlyTransform,
    UriConfirmProvider,
} from '@/components/assistant-ui/markdown-text'

const REASONING_TICK_MS = 1000

const FALLBACK_LABELS: Record<string, string> = {
    'chat.reasoning.thinking': 'Thinking',
    'chat.reasoning.thought': 'Thought',
    'chat.reasoning.durationFewSeconds': 'a few seconds',
    'chat.reasoning.durationSeconds': '{seconds} seconds',
}

function fallbackTranslate(key: string, params?: Record<string, string | number>): string {
    let text = FALLBACK_LABELS[key] ?? key
    if (params) {
        for (const [name, value] of Object.entries(params)) text = text.replace(`{${name}}`, String(value))
    }
    return text
}

function ChevronIcon(props: { className?: string; open?: boolean }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            className={cn('transition-transform transition-opacity duration-200', props.open ? 'rotate-90' : '', props.className)}
        >
            <polyline points="9 18 15 12 9 6" />
        </svg>
    )
}

export function BrainIcon({ className }: { className?: string }) {
    return (
        <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={cn('h-4 w-4 shrink-0', className)}
        >
            <path d="M9.5 4.5A2.5 2.5 0 0 0 7 7v.5a2.5 2.5 0 0 0-1 4.8V14a3 3 0 0 0 3 3h.5a2.5 2.5 0 0 0 2.5-2.5V7a2.5 2.5 0 0 0-2.5-2.5Z" />
            <path d="M14.5 4.5A2.5 2.5 0 0 1 17 7v.5a2.5 2.5 0 0 1 1 4.8V14a3 3 0 0 1-3 3h-.5a2.5 2.5 0 0 1-2.5-2.5V7a2.5 2.5 0 0 1 2.5-2.5Z" />
            <path d="M9.5 9h1M13.5 9h1M10 13h1M13 13h1" />
        </svg>
    )
}

export function resolveReasoningStreamingSummary(streamingText: string): { key: string; text: string } | null {
    const lines = streamingText.replace(/\r\n?/gu, '\n').split('\n')
    for (let index = lines.length - 1; index >= 0; index -= 1) {
        const text = lines[index]?.trim() ?? ''
        if (text.length > 0) return { key: String(index), text }
    }
    return null
}

export const Reasoning: ReasoningMessagePartComponent = ({ text, status }) => {
    const previousTextRef = useRef(text)
    const runStartedWithRunningRef = useRef(status.type === 'running')
    const hasTextChangedDuringRunRef = useRef(false)

    // The runtime keeps resumed reasoning history complete until a new output
    // block exists. Once this part is actually running, preserve assistant-ui's
    // typewriter from its first paint. A complete -> running transition with
    // unchanged text is still treated as hydration, not new reasoning output.
    if (status.type !== 'running') {
        runStartedWithRunningRef.current = false
        hasTextChangedDuringRunRef.current = false
    } else if (text !== previousTextRef.current) {
        hasTextChangedDuringRunRef.current = true
    }
    const isNarrowMobile = typeof window !== 'undefined' && window.innerWidth > 0 && window.innerWidth < 768
    const smooth = status.type === 'running'
        && (runStartedWithRunningRef.current || hasTextChangedDuringRunRef.current)
        && text.length <= 2_048
        && !isNarrowMobile

    previousTextRef.current = text

    return (
        <UriConfirmProvider>
            <MarkdownTextPrimitive
                smooth={smooth}
                remarkPlugins={MARKDOWN_PLUGINS}
                rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
                components={defaultComponents}
                componentsByLanguage={MARKDOWN_COMPONENTS_BY_LANGUAGE}
                urlTransform={denyOnlyTransform}
                className={cn(MARKDOWN_CLASSNAME, 'aui-reasoning-content')}
            />
        </UriConfirmProvider>
    )
}

type HappyReasoningGroupProps = PropsWithChildren<
    Partial<Pick<ReasoningGroupProps, 'startIndex' | 'endIndex'>>
>

export const ReasoningGroup: FC<HappyReasoningGroupProps> = ({
    children,
    startIndex = 0,
    endIndex,
}) => {
    const { t } = (() => {
        const context = useContext(I18nContext)
        return context ?? { t: fallbackTranslate }
    })()
    const chatContext = useOptionalHappyChatContext()
    const hubClock = useHubClock()
    const messageId = useAuiState((state) => state.message.id)
    const reasoningMemoryKey = chatContext?.sessionId
        ? `${chatContext.sessionId}:reasoning:${messageId}:${startIndex}`
        : null
    const [isOpen, setIsOpenState] = useState(() => rememberedOpen(reasoningMemoryKey) ?? false)
    const [durationSec, setDurationSec] = useState<number | null>(null)
    const startTimeRef = useRef<number | null>(null)
    const wasStreamingRef = useRef(false)
    const userInteractedRef = useRef(rememberedOpen(reasoningMemoryKey) !== undefined)
    const summaryViewportRef = useRef<HTMLSpanElement | null>(null)
    const [summaryOverflowing, setSummaryOverflowing] = useState(false)
    const openByUser = (next: boolean) => {
        userInteractedRef.current = true
        rememberOpen(reasoningMemoryKey, next)
        setIsOpenState(next)
    }

    const isStreaming = useAuiState((state) => {
        const end = endIndex === undefined ? state.message.parts.length - 1 : endIndex
        return state.message.parts.slice(startIndex, end + 1)
            .some((part) => part.type === 'reasoning' && part.status.type === 'running')
    })
    const reasoningText = useAuiState((state) => {
        const end = endIndex === undefined ? state.message.parts.length - 1 : endIndex
        return state.message.parts.slice(startIndex, end + 1)
            .filter((part) => part.type === 'reasoning')
            .map((part) => {
                const text = (part as { text?: unknown }).text
                return typeof text === 'string' ? text : ''
            })
            .join('\n')
    })
    const streamingSummary = isStreaming && !isOpen
        ? resolveReasoningStreamingSummary(reasoningText)
        : null
    const truncatedMessageIdsKey = useAuiState((state) => {
        const end = endIndex === undefined ? state.message.parts.length - 1 : endIndex
        const parts = state.message.parts.slice(startIndex, end + 1)
        const ids: string[] = []
        for (const part of parts) {
            if (part.type !== 'reasoning') continue
            const partIds = (part as { truncatedMessageIds?: readonly string[] }).truncatedMessageIds
            if (!Array.isArray(partIds)) continue
            for (const id of partIds) {
                if (id && !ids.includes(id)) ids.push(id)
            }
        }
        return ids.join('\u0000')
    })
    const truncatedMessageIds = useMemo(
        () => (truncatedMessageIdsKey ? truncatedMessageIdsKey.split('\u0000') : undefined),
        [truncatedMessageIdsKey]
    )
    const { reasoningCollapsed } = useReasoningCollapse()
    const isLoadingFullContent = useExpandTruncatedMessages(
        chatContext?.api,
        chatContext?.sessionId,
        isOpen,
        truncatedMessageIds
    )

    useEffect(() => {
        if (!isStreaming) {
            if (wasStreamingRef.current) {
                if (startTimeRef.current !== null) {
                    const now = hubClock?.now() ?? Date.now()
                    setDurationSec(Math.max(1, Math.ceil((now - startTimeRef.current) / 1000)))
                }
                startTimeRef.current = null
                if (!userInteractedRef.current) setIsOpenState(false)
            }
            wasStreamingRef.current = false
            return
        }
        const hubStart = chatContext?.activeTurnStartedAt ?? null
        if (!wasStreamingRef.current) {
            wasStreamingRef.current = true
            if (rememberedOpen(reasoningMemoryKey) === undefined) userInteractedRef.current = false
            // Anchor the live clock to the turn's hub timestamp when there is
            // one, so a page refresh does not restart it at zero.
            startTimeRef.current = hubStart !== null && hubStart > 0 ? hubStart : (hubClock?.now() ?? Date.now())
            setDurationSec(null)
        } else if (hubStart !== null && hubStart > 0 && startTimeRef.current !== hubStart) {
            // The hub's start arrived after the stream began: adopt it.
            startTimeRef.current = hubStart
        }
        if (!userInteractedRef.current) {
            setIsOpenState(!reasoningCollapsed)
        }
        if (!isOpen) return
        const update = () => {
            if (startTimeRef.current === null) return
            const now = hubClock?.now() ?? Date.now()
            setDurationSec(Math.max(1, Math.ceil((now - startTimeRef.current) / 1000)))
        }
        update()
        const timer = window.setInterval(update, REASONING_TICK_MS)
        return () => window.clearInterval(timer)
    }, [isStreaming, isOpen, reasoningCollapsed, chatContext?.activeTurnStartedAt, hubClock])

    useEffect(() => {
        const viewport = summaryViewportRef.current
        if (!viewport || !streamingSummary) {
            setSummaryOverflowing(false)
            return
        }
        const measure = () => setSummaryOverflowing(viewport.scrollWidth > viewport.clientWidth + 1)
        measure()
        if (typeof ResizeObserver === 'undefined') return
        const observer = new ResizeObserver(measure)
        observer.observe(viewport)
        const content = viewport.firstElementChild
        if (content) observer.observe(content)
        return () => observer.disconnect()
    }, [streamingSummary?.key, streamingSummary?.text])

    useEffect(() => {
        const viewport = summaryViewportRef.current
        if (!viewport || !streamingSummary || !summaryOverflowing) return
        viewport.scrollLeft = viewport.scrollWidth
    }, [streamingSummary?.key, streamingSummary?.text, summaryOverflowing])

    const handleToggle = () => {
        openByUser(!isOpen)
    }

    const durationText = durationSec === null
        ? t('chat.reasoning.durationFewSeconds')
        : t('chat.reasoning.durationSeconds', { seconds: durationSec })
    const showStreamingThinking = isStreaming && !isOpen

    return (
        <div data-berry-share-exclude="true" className="aui-reasoning-group my-0.5 min-w-0 flex flex-col">
            <button
                type="button"
                data-testid="reasoning-trigger"
                aria-expanded={isOpen}
                onClick={handleToggle}
                className="zcode-work-row summary-hover-text group/reasoning inline-flex max-w-full min-w-0 cursor-pointer items-center gap-2 self-start text-left text-ui-base text-[var(--app-fg-subtle)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
            >
                <BrainIcon className="text-[var(--app-fg-subtle)] group-hover/reasoning:text-[var(--app-fg)]" />
                {showStreamingThinking ? (
                    <span className="shrink-0 whitespace-nowrap font-normal animated-gradient-text animated-gradient-text-foreground">
                        {t('chat.reasoning.thinking')}
                    </span>
                ) : (
                    <span className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap">
                        <span className={cn(
                            'font-normal',
                            isStreaming
                                ? 'animated-gradient-text animated-gradient-text-foreground'
                                : 'text-[var(--app-fg-subtle)]'
                        )}>
                            {t('chat.reasoning.thought')}
                        </span>
                        <span className="font-normal text-[var(--app-fg-subtlest)]" data-summary-preserve-color="true">
                            {durationText}
                        </span>
                    </span>
                )}
                {streamingSummary ? (
                    <span
                        ref={summaryViewportRef}
                        data-testid="reasoning-streaming-summary"
                        data-summary-preserve-color="true"
                        className="min-w-0 flex-1 overflow-hidden whitespace-nowrap text-ui-base text-[var(--app-fg-subtlest)]"
                        style={summaryOverflowing ? {
                            WebkitMaskImage: 'linear-gradient(to right, transparent 0, black 16px, black calc(100% - 16px), transparent 100%)',
                            maskImage: 'linear-gradient(to right, transparent 0, black 16px, black calc(100% - 16px), transparent 100%)',
                            WebkitMaskRepeat: 'no-repeat',
                            maskRepeat: 'no-repeat',
                            WebkitMaskSize: '100% 100%',
                            maskSize: '100% 100%',
                        } : undefined}
                    >
                        <span className="inline-block min-w-max">{streamingSummary.text}</span>
                    </span>
                ) : null}
                <ChevronIcon
                    open={isOpen}
                    className={cn(
                        'shrink-0 text-[var(--app-fg-subtlest)] opacity-0 group-hover/reasoning:opacity-100 group-focus-visible/reasoning:opacity-100',
                        isOpen && 'opacity-100'
                    )}
                />
            </button>

            <div
                data-testid="reasoning-collapse"
                data-open={isOpen ? 'true' : undefined}
                aria-hidden={!isOpen}
                className="zcode-collapse-panel"
            >
                <div className="zcode-collapse-inner">
                    <div className="pt-2">
                        <div
                            className="aui-reasoning-scroll ml-2 min-w-0 space-y-2 border-l border-[var(--app-border)] pl-3.5 pr-1 text-ui-base text-[var(--app-fg-subtlest)]"
                        >
                            {isLoadingFullContent ? (
                                <div
                                    role="status"
                                    aria-live="polite"
                                    data-berry-loading-full-content="true"
                                    className="mb-2 flex items-center gap-1.5 text-ui-sm text-[var(--app-fg-subtlest)]"
                                >
                                    <span className="inline-block h-1.5 w-1.5 rounded-full bg-current animate-pulse" />
                                    <span>Loading…</span>
                                </div>
                            ) : null}
                            {children}
                        </div>
                    </div>
                </div>
            </div>
        </div>
    )
}
