import { useEffect, useRef, useState, type CSSProperties } from 'react'
import type { ToolCallMessagePartProps } from '@assistant-ui/react'
import type { ChatBlock } from '@/chat/types'
import type { AgentReasoningBlock, DeliveredFileBlock, GeneratedImageBlock, ToolCallBlock } from '@/chat/types'
import { DeliveredFileCard } from '@/components/AssistantChat/messages/DeliveredFileCard'
import type { ToolGroupBlock } from '@/chat/toolGroups'
import { isObject, safeStringify } from '@berry/protocol'
import { ApiError, ApiTimeoutError, apiErrorMessage } from '@/api/client'
import { isSubagentToolName } from '@/chat/subagentTool'
import { ToolGroupCard } from '@/components/ToolCard/ToolGroupCard'
import { formatMessageTimestamp } from '@/chat/presentation'
import { SystemEventNotice } from '@/components/SystemEventNotice'
import { CodeBlock } from '@/components/CodeBlock'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { MessageStatusIndicator } from '@/components/AssistantChat/messages/MessageStatusIndicator'
import { ToolCard, ToolStatusIcon, toolStatusColorClass } from '@/components/ToolCard/ToolCard'
import { ChevronRightIcon, WrenchIcon } from '@/components/ToolCard/icons'
import { useHappyChatContext } from '@/components/AssistantChat/context'
import { BrainIcon } from '@/components/assistant-ui/reasoning'
import { CliOutputBlock } from '@/components/CliOutputBlock'
import { UserBubbleContent, getUserBubbleClassName, shouldShowMessageStatus } from '@/components/AssistantChat/messages/user-bubble'
import { ImagePreview } from '@/components/ImagePreview'
import { FileIcon } from '@/components/FileIcon'
import { generatedMediaPool } from '@/lib/generatedMediaPool'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/lib/use-translation'
import { inlineMediaLabelKey, isInlineAudioMimeType, isInlineImageMimeType, isInlineVideoMimeType } from '@/lib/generatedInlineMedia'

function isToolCallBlock(value: unknown): value is ToolCallBlock {
    if (!isObject(value)) return false
    if (value.kind !== 'tool-call') return false
    if (typeof value.id !== 'string') return false
    if (value.localId !== null && typeof value.localId !== 'string') return false
    if (typeof value.createdAt !== 'number') return false
    if (!Array.isArray(value.children)) return false
    if (!isObject(value.tool)) return false
    if (typeof value.tool.name !== 'string') return false
    if (!('input' in value.tool)) return false
    if (value.tool.description !== null && typeof value.tool.description !== 'string') return false
    if (value.tool.state !== 'pending' && value.tool.state !== 'running' && value.tool.state !== 'completed' && value.tool.state !== 'error') return false
    return true
}

function isToolGroupBlock(value: unknown): value is ToolGroupBlock {
    if (!isObject(value)) return false
    if (value.kind !== 'tool-group') return false
    if (typeof value.id !== 'string') return false
    if (!Array.isArray(value.tools)) return false
    return true
}

function isGeneratedImageBlock(value: unknown): value is GeneratedImageBlock {
    if (!isObject(value)) return false
    if (value.kind !== 'generated-image') return false
    if (typeof value.id !== 'string') return false
    if (typeof value.imageId !== 'string') return false
    if (typeof value.fileName !== 'string') return false
    if (value.mimeType !== null && typeof value.mimeType !== 'string') return false
    return true
}

function isDeliveredFileBlock(value: unknown): value is DeliveredFileBlock {
    if (!isObject(value)) return false
    if (value.kind !== 'delivered-file') return false
    if (typeof value.id !== 'string') return false
    if (typeof value.fileId !== 'string') return false
    if (typeof value.fileName !== 'string') return false
    return true
}

const MIN_INLINE_IMAGE_DIMENSION = 64
const GENERATED_MEDIA_ROOT_MARGIN = '200px'

type GeneratedMediaError =
    | { kind: 'timeout' | 'gatewayTimeout' | 'offline' | 'network' | 'generic' }
    | { kind: 'message'; message: string }

function classifyGeneratedMediaError(error: unknown): GeneratedMediaError {
    if (error instanceof ApiTimeoutError) {
        return { kind: 'timeout' }
    }
    if (error instanceof ApiError) {
        if (error.status === 504) return { kind: 'gatewayTimeout' }
        if (error.status === 503) return { kind: 'offline' }
        const detail = apiErrorMessage(error, '')
        return { kind: 'message', message: detail || `HTTP ${error.status}` }
    }
    if (error instanceof TypeError) {
        return { kind: 'network' }
    }
    if (error instanceof Error && error.message.trim().length > 0) {
        return { kind: 'message', message: error.message }
    }
    return { kind: 'generic' }
}

function formatGeneratedMediaError(
    error: GeneratedMediaError,
    t: ReturnType<typeof useTranslation>['t']
): string {
    switch (error.kind) {
        case 'timeout':
            return t('media.displayed.error.timeout')
        case 'gatewayTimeout':
            return t('media.displayed.error.gatewayTimeout')
        case 'offline':
            return t('media.displayed.error.offline')
        case 'network':
            return t('media.displayed.error.network')
        case 'generic':
            return t('media.displayed.error.generic')
        case 'message':
            return error.message
    }
}

/** Scale tiny icons up for readability without exploding skinny/tall images. */
export function computeTinyImageScale(width: number, height: number): number {
    const maxDim = Math.max(width, height)
    if (width <= 0 || height <= 0 || maxDim >= MIN_INLINE_IMAGE_DIMENSION) {
        return 1
    }
    return Math.min(MIN_INLINE_IMAGE_DIMENSION / maxDim, 16)
}

/** Exported for generated-media fetch and renderer tests. */
export function GeneratedImageCard(props: { block: GeneratedImageBlock }) {
    const ctx = useHappyChatContext()
    const { t } = useTranslation()
    const cardRef = useRef<HTMLDivElement | null>(null)
    const objectUrlRef = useRef<string | null>(null)
    const loadedKeyRef = useRef<string | null>(null)
    const mediaKey = `${ctx.sessionId}\0${props.block.imageId}`
    const prevMediaKeyRef = useRef<string>(mediaKey)
    const [objectUrl, setObjectUrl] = useState<string | null>(null)
    const [fileSize, setFileSize] = useState<number | undefined>(undefined)
    const [errorState, setErrorState] = useState<GeneratedMediaError | null>(null)
    const [imageStyle, setImageStyle] = useState<CSSProperties | undefined>(undefined)
    const [loadMedia, setLoadMedia] = useState(false)
    const [inViewport, setInViewport] = useState<boolean>(() => typeof IntersectionObserver === 'undefined')
    const [retryNonce, setRetryNonce] = useState(0)
    const isVideo = isInlineVideoMimeType(props.block.mimeType)
    const isAudio = isInlineAudioMimeType(props.block.mimeType)
    const isImage = isInlineImageMimeType(props.block.mimeType)
    const isFile = !isVideo && !isAudio && !isImage
    const mediaLabel = t(inlineMediaLabelKey(props.block.mimeType))
    const mediaHeader = t('media.displayed.header', { label: mediaLabel, fileName: props.block.fileName })
    const hasLoaded = objectUrl !== null && loadedKeyRef.current === mediaKey
    // Images lazy-load when near the viewport; non-image media can be tens of MB and waits for user click.
    const shouldFetch = isImage ? inViewport : loadMedia
    const errorMessage = errorState ? formatGeneratedMediaError(errorState, t) : null

    useEffect(() => {
        return () => {
            if (objectUrlRef.current) {
                URL.revokeObjectURL(objectUrlRef.current)
                objectUrlRef.current = null
            }
            loadedKeyRef.current = null
        }
    }, [])

    useEffect(() => {
        if (prevMediaKeyRef.current === mediaKey) {
            return
        }
        prevMediaKeyRef.current = mediaKey
        if (objectUrlRef.current) {
            URL.revokeObjectURL(objectUrlRef.current)
            objectUrlRef.current = null
        }
        loadedKeyRef.current = null
        setObjectUrl(null)
        setFileSize(undefined)
        setImageStyle(undefined)
        setErrorState(null)
        setLoadMedia(false)
        setInViewport(typeof IntersectionObserver === 'undefined')
    }, [mediaKey])

    useEffect(() => {
        if (!isImage || hasLoaded) {
            return
        }
        if (typeof IntersectionObserver === 'undefined') {
            setInViewport(true)
            return
        }
        const node = cardRef.current
        if (!node) {
            return
        }
        const observer = new IntersectionObserver(
            (entries) => {
                const latest = entries[entries.length - 1]
                if (!latest) return
                setInViewport(latest.isIntersecting)
            },
            { rootMargin: GENERATED_MEDIA_ROOT_MARGIN }
        )
        observer.observe(node)
        return () => {
            observer.disconnect()
        }
    }, [isImage, hasLoaded, mediaKey])

    useEffect(() => {
        if (!shouldFetch) {
            return
        }
        if (loadedKeyRef.current === mediaKey && objectUrlRef.current) {
            return
        }

        let disposed = false
        const controller = new AbortController()
        setErrorState(null)

        void generatedMediaPool.run(
            (signal) => ctx.api.getGeneratedImageBlob(ctx.sessionId, props.block.imageId, { signal }),
            controller.signal
        )
            .then((blob) => {
                if (disposed || controller.signal.aborted) return
                const nextObjectUrl = URL.createObjectURL(blob)
                if (objectUrlRef.current) {
                    URL.revokeObjectURL(objectUrlRef.current)
                }
                objectUrlRef.current = nextObjectUrl
                loadedKeyRef.current = mediaKey
                setObjectUrl(nextObjectUrl)
                setFileSize(blob.size)
                if (isImage) {
                    setImageStyle(undefined)
                    const probe = new Image()
                    probe.onload = () => {
                        if (disposed) return
                        const scale = computeTinyImageScale(probe.naturalWidth, probe.naturalHeight)
                        setImageStyle(scale === 1 ? undefined : { transform: `scale(${scale})` })
                    }
                    probe.src = nextObjectUrl
                }
            })
            .catch((err: unknown) => {
                if (disposed || controller.signal.aborted) return
                setErrorState(classifyGeneratedMediaError(err))
            })

        return () => {
            disposed = true
            controller.abort()
        }
    }, [ctx.api, ctx.sessionId, props.block.imageId, mediaKey, isImage, shouldFetch, retryNonce])

    return (
        <div
            ref={cardRef}
            className="max-w-[92%] rounded-2xl border border-[var(--app-border)] bg-[var(--app-tool-card-bg)] p-3"
            data-berry-generated-media-id={props.block.imageId}
            data-berry-generated-media-file-name={props.block.fileName}
            data-berry-generated-media-loaded={isFile && objectUrl ? 'true' : undefined}
        >
            <div className="mb-2 min-w-0 truncate text-xs font-medium text-[var(--app-hint)]">
                {mediaHeader}
            </div>
            {objectUrl ? (
                isVideo ? (
                    <div className="flex min-h-32 min-w-[12rem] items-center justify-center rounded-xl bg-[var(--app-subtle-bg)]">
                        <video
                            src={objectUrl}
                            controls
                            playsInline
                            className="max-h-[min(28rem,60vh)] max-w-full rounded-xl"
                        />
                    </div>
                ) : isAudio ? (
                    <audio
                        src={objectUrl}
                        controls
                        preload="metadata"
                        className="w-full min-w-[12rem]"
                    />
                ) : isFile ? (
                    <a
                        href={objectUrl}
                        download={props.block.fileName}
                        data-berry-generated-media-download="true"
                        className="flex items-center gap-3 rounded-xl border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-4 py-3 text-sm font-medium text-[var(--app-fg)]"
                    >
                        <FileIcon fileName={props.block.fileName} size={24} />
                        <span className="min-w-0 truncate">Download {props.block.fileName}</span>
                    </a>
                ) : (
                    <div className="flex min-h-32 min-w-[12rem] items-center justify-center rounded-xl bg-[var(--app-subtle-bg)]">
                        <ImagePreview
                            src={objectUrl}
                            fileName={props.block.fileName}
                            label={props.block.fileName}
                            fileSize={fileSize}
                            loading="lazy"
                            buttonClassName="block max-h-[min(28rem,60vh)] max-w-full cursor-zoom-in rounded-xl text-left"
                            imageClassName="max-h-[min(28rem,60vh)] max-w-full rounded-xl object-contain"
                            imageStyle={imageStyle}
                        />
                    </div>
                )
            ) : errorMessage ? (
                <div className="flex flex-wrap items-center gap-2 text-sm text-[var(--app-hint)]">
                    <span>{t('media.displayed.unavailable', { label: mediaLabel, error: errorMessage })}</span>
                    <button
                        type="button"
                        onClick={() => {
                            setErrorState(null)
                            setRetryNonce((value) => value + 1)
                        }}
                        className="inline-flex items-center rounded-md border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-2.5 py-1 text-xs font-medium text-[var(--app-fg)] transition-colors hover:bg-[var(--app-bg)]"
                    >
                        {t('media.displayed.retry')}
                    </button>
                </div>
            ) : !isImage && !loadMedia ? (
                <button
                    type="button"
                    onClick={() => setLoadMedia(true)}
                    data-berry-generated-media-download={isFile ? 'true' : undefined}
                    className="flex h-48 w-72 max-w-full items-center justify-center rounded-xl border border-[var(--app-border)] bg-[var(--app-subtle-bg)] text-sm font-medium text-[var(--app-fg)]"
                >
                    {isVideo ? 'Load video' : isAudio ? 'Load audio' : 'Prepare download'}
                </button>
            ) : (
                <div className="h-48 w-72 max-w-full animate-pulse rounded-xl bg-[var(--app-subtle-bg)]" />
            )}
        </div>
    )
}

function isPendingPermissionBlock(block: ChatBlock): boolean {
    return block.kind === 'tool-call' && block.tool.permission?.status === 'pending'
}

function splitTaskChildren(block: ToolCallBlock): { pending: ChatBlock[]; rest: ChatBlock[] } {
    const pending: ChatBlock[] = []
    const rest: ChatBlock[] = []

    for (const child of block.children) {
        if (isPendingPermissionBlock(child)) {
            pending.push(child)
        } else {
            rest.push(child)
        }
    }

    return { pending, rest }
}

/**
 * A subagent's thinking inside a Task/Agent tool's nested children. It uses
 * the same row/body form as the main work-list `ReasoningGroup` (zcode work
 * row + left-guide body) instead of being dropped; nested blocks live outside
 * an assistant-ui message's own parts, so it owns its fold state.
 */
export function NestedReasoningRow({ block }: { block: AgentReasoningBlock }) {
    const { t } = useTranslation()
    const [open, setOpen] = useState(false)
    if (!block.text.trim()) return null
    return (
        <div data-berry-share-exclude="true" className="aui-reasoning-group my-0.5 min-w-0 flex flex-col">
            <button
                type="button"
                data-testid="nested-reasoning-trigger"
                aria-expanded={open}
                onClick={() => setOpen((value) => !value)}
                className="zcode-work-row summary-hover-text group/reasoning inline-flex max-w-full min-w-0 cursor-pointer items-center gap-2 self-start text-left text-ui-base text-[var(--app-fg-subtle)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
            >
                <BrainIcon className="text-[var(--app-fg-subtle)] group-hover/reasoning:text-[var(--app-fg)]" />
                <span className="shrink-0 whitespace-nowrap font-normal text-[var(--app-fg-subtle)]">
                    {t('chat.reasoning.thought')}
                </span>
                <ChevronRightIcon
                    open={open}
                    className={cn(
                        'shrink-0 text-[var(--app-fg-subtlest)] opacity-0 group-hover/reasoning:opacity-100 group-focus-visible/reasoning:opacity-100',
                        open && 'opacity-100'
                    )}
                />
            </button>
            <div
                data-testid="nested-reasoning-collapse"
                data-open={open ? 'true' : undefined}
                aria-hidden={!open}
                className="zcode-collapse-panel"
            >
                <div className="zcode-collapse-inner">
                    <div className="pt-2">
                        <div className="aui-reasoning-scroll ml-2 min-w-0 space-y-2 border-l border-[var(--app-border)] pl-3.5 pr-1 text-ui-base text-[var(--app-fg-subtlest)]">
                            <MarkdownRenderer content={block.text} />
                        </div>
                    </div>
                </div>
            </div>
        </div>
    )
}

export function HappyNestedBlockList(props: {
    blocks: ChatBlock[]
}) {
    const ctx = useHappyChatContext()

    return (
        <div className="flex flex-col gap-2">
            {props.blocks.map((block) => {
                if (block.kind === 'user-text') {
                    const status = block.status
                    const canRetry = status === 'failed' && typeof block.localId === 'string' && Boolean(ctx.onRetryMessage)
                    const onRetry = canRetry ? () => ctx.onRetryMessage!(block.localId!) : undefined
                    const showStatus = shouldShowMessageStatus(status)

                    return (
                        <div key={`user:${block.id}`} className={getUserBubbleClassName(status)}>
                            <div className="flex items-start gap-2">
                                <div className="min-w-0 flex-1">
                                    <UserBubbleContent text={block.text} />
                                </div>
                                {showStatus ? (
                                    <div className="happy-message-actions-first-line shrink-0">
                                        <MessageStatusIndicator status={status} onRetry={onRetry} />
                                    </div>
                                ) : null}
                            </div>
                        </div>
                    )
                }

                if (block.kind === 'agent-text') {
                    return (
                        <div key={`agent:${block.id}`} className="min-w-0">
                            <MarkdownRenderer content={block.text} />
                        </div>
                    )
                }

                if (block.kind === 'agent-reasoning') {
                    return <NestedReasoningRow key={`reasoning:${block.id}`} block={block} />
                }

                if (block.kind === 'cli-output') {
                    const alignClass = block.source === 'user' ? 'ml-auto w-full max-w-[92%]' : ''
                    return (
                        <div key={`cli:${block.id}`} className="px-1 min-w-0 max-w-full overflow-x-clip">
                            <div className={alignClass}>
                                <CliOutputBlock text={block.text} />
                            </div>
                        </div>
                    )
                }

                if (block.kind === 'generated-image') {
                    return (
                        <div key={`generated-image:${block.id}`} className="px-1">
                            <GeneratedImageCard block={block} />
                        </div>
                    )
                }

                if (block.kind === 'delivered-file') {
                    return (
                        <div key={`delivered-file:${block.id}`} className="px-1">
                            <DeliveredFileCard block={block} />
                        </div>
                    )
                }

                if (block.kind === 'agent-event') {
                    const at = new Date(block.createdAt)
                    return (
                        <div key={`event:${block.id}`} className="py-1">
                            <SystemEventNotice
                                event={block.event}
                                testId={`nested-event-${block.id}`}
                                subtitle={<time className="text-ui-sm font-normal" dateTime={at.toISOString()}>{formatMessageTimestamp(at)}</time>}
                            />
                        </div>
                    )
                }

                if (block.kind === 'tool-call') {
                    const isTask = isSubagentToolName(block.tool.name)
                    const hideChildren = block.tool.name === 'CodexAgent'
                    const taskChildren = isTask ? splitTaskChildren(block) : null

                    return (
                        <div key={`tool:${block.id}`} data-berry-share-exclude="true" className="py-1">
                            <ToolCard
                                api={ctx.api}
                                sessionId={ctx.sessionId}
                                metadata={ctx.metadata}
                                terminalToolDisplayMode={ctx.terminalToolDisplayMode}
                                disabled={ctx.disabled}
                                onDone={ctx.onRefresh}
                                block={block}
                            />
                            {!hideChildren && block.children.length > 0 ? (
                                isTask ? (
                                    <>
                                        {taskChildren && taskChildren.pending.length > 0 ? (
                                            <div className="relative mt-2 ml-2 pl-4 before:absolute before:inset-y-0 before:left-0 before:border-l before:border-[var(--app-border)]">
                                                <HappyNestedBlockList blocks={taskChildren.pending} />
                                            </div>
                                        ) : null}
                                        {taskChildren && taskChildren.rest.length > 0 ? (
                                            <details className="mt-2">
                                                <summary className="cursor-pointer text-ui-sm text-[var(--app-fg-subtle)]">
                                                    Task details ({taskChildren.rest.length})
                                                </summary>
                                                <div className="relative mt-2 ml-2 pl-4 before:absolute before:inset-y-0 before:left-0 before:border-l before:border-[var(--app-border)]">
                                                    <HappyNestedBlockList blocks={taskChildren.rest} />
                                                </div>
                                            </details>
                                        ) : null}
                                    </>
                                ) : (
                                    <div className="relative mt-2 ml-2 pl-4 before:absolute before:inset-y-0 before:left-0 before:border-l before:border-[var(--app-border)]">
                                        <HappyNestedBlockList blocks={block.children} />
                                    </div>
                                )
                            ) : null}
                        </div>
                    )
                }

                return null
            })}
        </div>
    )
}

function FlatFallbackTool(props: {
    label: string
    errorLabel: string | null
    runningLabel: string | null
    inputTitle: string
    outputTitle: string
    argsText: string | null
    result: unknown
    resultText: string
    isError: boolean
    isRunning: boolean
    hasDetails: boolean
}) {
    const [open, setOpen] = useState(false)
    const tone = props.isError
        ? 'text-[var(--app-badge-error-text)]'
        : props.isRunning
            ? 'text-[var(--app-fg)]'
            : 'text-[var(--app-fg-subtle)]'
    return (
        <div data-testid="zcode-fallback-tool" className="min-w-0 w-full max-w-full">
            <button
                type="button"
                aria-expanded={open}
                disabled={!props.hasDetails}
                onClick={() => setOpen((value) => !value)}
                className="zcode-work-row summary-hover-text group/tool-row flex w-full min-w-0 items-center gap-2 text-left text-ui-base transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)] disabled:cursor-default"
            >
                <span className="flex h-4 w-4 shrink-0 items-center justify-center text-[var(--app-fg-subtle)] group-hover/tool-row:text-[var(--app-fg)] leading-none [&_svg]:size-4 [&_svg]:text-current">
                    <WrenchIcon />
                </span>
                <span
                    className={`min-w-0 flex-1 truncate text-ui-base ${tone}${props.isRunning ? ' animated-gradient-text animated-gradient-text-foreground' : ''}`}
                    data-summary-preserve-color={props.isError ? 'true' : undefined}
                >
                    {props.label}
                </span>
                {props.errorLabel ? (
                    <span className="shrink-0 text-ui-sm text-[var(--app-badge-error-text)]" data-summary-preserve-color="true">{props.errorLabel}</span>
                ) : null}
                {props.runningLabel ? (
                    <span className="shrink-0 text-ui-sm text-[var(--app-fg-subtlest)]" data-summary-preserve-color="true">{props.runningLabel}</span>
                ) : null}
                {props.isError || props.isRunning ? (
                    <span className={cn('inline-flex shrink-0 items-center', toolStatusColorClass(props.isError ? 'error' : 'running'))}>
                        <ToolStatusIcon state={props.isError ? 'error' : 'running'} />
                    </span>
                ) : null}
                {props.hasDetails ? (
                    <ChevronRightIcon
                        open={open}
                        className={cn('text-[var(--app-fg-subtlest)] opacity-0 group-hover/tool-row:opacity-100 group-focus-visible/tool-row:opacity-100', open && 'opacity-100')}
                    />
                ) : null}
            </button>
            {open && props.hasDetails ? (
                <div
                    data-testid="tool-inline-detail"
                    data-zcode-stream-animate="true"
                    className="relative mt-2 ml-2 flex min-w-0 flex-col pl-4 before:absolute before:inset-y-0 before:left-0 before:border-l before:border-[var(--app-border)]"
                >
                    <div
                        data-berry-nested-scroll="true"
                        className="berry-inner-scroll flex max-h-[min(60dvh,32rem)] min-w-0 flex-col gap-3 overflow-y-auto rounded-xl border border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-4 py-3"
                    >
                        {props.argsText ? (
                            <CodeBlock code={props.argsText} language="json" title={props.inputTitle} />
                        ) : null}
                        {props.result !== undefined ? (
                            <CodeBlock
                                code={props.resultText}
                                language={typeof props.result === 'string' ? 'text' : 'json'}
                                title={props.outputTitle}
                            />
                        ) : null}
                    </div>
                </div>
            ) : null}
        </div>
    )
}

export function HappyToolMessage(props: ToolCallMessagePartProps) {
    const ctx = useHappyChatContext()
    const { t } = useTranslation()
    const artifact = props.artifact

    if (isToolGroupBlock(artifact)) {
        return (
            <div data-berry-share-exclude="true" className="py-1 min-w-0 max-w-full overflow-x-clip">
                <ToolGroupCard
                    block={artifact}
                    metadata={ctx.metadata}
                />
            </div>
        )
    }

    if (isGeneratedImageBlock(artifact)) {
        return (
            <div className="py-1 min-w-0 max-w-full overflow-x-clip">
                <GeneratedImageCard block={artifact} />
            </div>
        )
    }

    if (isDeliveredFileBlock(artifact)) {
        return (
            <div className="py-1 min-w-0 max-w-full overflow-x-clip">
                <DeliveredFileCard block={artifact} />
            </div>
        )
    }

    if (!isToolCallBlock(artifact)) {
        const argsText = typeof props.argsText === 'string' ? props.argsText.trim() : ''
        const hasArgsText = argsText.length > 0
        const hasResult = props.result !== undefined
        const resultText = hasResult ? safeStringify(props.result) : ''
        const isRunning = props.status.type === 'running' && !hasResult
        const hasDetails = hasArgsText || hasResult

        return (
            <div data-berry-share-exclude="true" className="py-1 min-w-0 max-w-full overflow-x-clip">
                <FlatFallbackTool
                    label={t('tool.label', { name: props.toolName ?? '' })}
                    errorLabel={props.isError ? t('tool.errorLabel') : null}
                    runningLabel={isRunning ? t('tool.placeholder.running') : null}
                    inputTitle={t('tool.input')}
                    outputTitle={t('tool.output')}
                    argsText={hasArgsText ? argsText : null}
                    result={hasResult ? props.result : undefined}
                    resultText={hasResult ? resultText : ''}
                    isError={props.isError === true}
                    isRunning={isRunning}
                    hasDetails={hasDetails}
                />
            </div>
        )
    }

    const block = artifact
    const isTask = isSubagentToolName(block.tool.name)
    const hideChildren = block.tool.name === 'CodexAgent'
    const taskChildren = isTask ? splitTaskChildren(block) : null

    return (
        <div data-berry-share-exclude="true" className="py-1 min-w-0 max-w-full overflow-x-clip">
            <ToolCard
                api={ctx.api}
                sessionId={ctx.sessionId}
                metadata={ctx.metadata}
                terminalToolDisplayMode={ctx.terminalToolDisplayMode}
                disabled={ctx.disabled}
                onDone={ctx.onRefresh}
                block={block}
            />
            {!hideChildren && block.children.length > 0 ? (
                isTask ? (
                    <>
                        {taskChildren && taskChildren.pending.length > 0 ? (
                            <div className="relative mt-2 ml-2 pl-4 before:absolute before:inset-y-0 before:left-0 before:border-l before:border-[var(--app-border)]">
                                <HappyNestedBlockList blocks={taskChildren.pending} />
                            </div>
                        ) : null}
                        {taskChildren && taskChildren.rest.length > 0 ? (
                            <details className="mt-2">
                                <summary className="cursor-pointer text-ui-sm text-[var(--app-fg-subtle)]">
                                    Task details ({taskChildren.rest.length})
                                </summary>
                                <div className="relative mt-2 ml-2 pl-4 before:absolute before:inset-y-0 before:left-0 before:border-l before:border-[var(--app-border)]">
                                    <HappyNestedBlockList blocks={taskChildren.rest} />
                                </div>
                            </details>
                        ) : null}
                    </>
                ) : (
                    <div className="relative mt-2 ml-2 pl-4 before:absolute before:inset-y-0 before:left-0 before:border-l before:border-[var(--app-border)]">
                        <HappyNestedBlockList blocks={block.children} />
                    </div>
                )
            ) : null}
        </div>
    )
}
