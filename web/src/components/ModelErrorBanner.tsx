import { useState } from 'react'
import { useTranslation } from '@/lib/use-translation'
import { NoticeCard } from '@/components/NoticeCard'

// Minimal shape that both Metadata and SessionSummaryMetadata satisfy
export type ModelErrorHolder = {
    lastModelError?: {
        eventId: string
        kind: string
        transient: boolean
        rawSnippet: string
        atTs: number
        priorAssistantClaimsDone: boolean
        bridgedForEventId?: string
        retriedAndFailed?: boolean
        supersededByUserTurn?: boolean
        bridgeable?: boolean
        acknowledgedAt?: number
    }
    [key: string]: unknown
}

export type ModelErrorUiState = 'unrecovered' | 'recovered' | 'bridge_failed'

export function getModelErrorUiState(metadata: ModelErrorHolder | null | undefined): ModelErrorUiState | null {
    const err = metadata?.lastModelError
    if (!err || err.acknowledgedAt) {
        return null
    }
    if (err.retriedAndFailed) {
        return 'bridge_failed'
    }
    if (err.bridgedForEventId === err.eventId) {
        return 'recovered'
    }
    return 'unrecovered'
}

export function canShowModelErrorBridge(metadata: ModelErrorHolder | null | undefined): boolean {
    return getModelErrorUiState(metadata) === 'unrecovered'
        && Boolean(metadata?.lastModelError?.transient)
        && !metadata?.lastModelError?.supersededByUserTurn
        && metadata?.lastModelError?.bridgeable !== false
}

/**
 * True after the CLI accepted a Bridge enqueue for `pendingEventId` and before
 * metadata records recovered / failed / superseded / acknowledged / a new error.
 */
export function isBridgeSettling(
    metadata: ModelErrorHolder | null | undefined,
    pendingEventId: string | null
): boolean {
    const err = metadata?.lastModelError
    if (!pendingEventId || !err || err.eventId !== pendingEventId) {
        return false
    }
    if (err.acknowledgedAt || err.retriedAndFailed || err.supersededByUserTurn) {
        return false
    }
    if (err.bridgedForEventId === pendingEventId) {
        return false
    }
    return true
}

export function shouldKeepPendingBridge(
    sessionActive: boolean,
    settling: boolean,
    aborted = false
): boolean {
    return sessionActive && settling && !aborted
}

export function visibleBridgeFailureReason(
    failure: { eventId: string; reason: string } | null,
    currentEventId: string | undefined
): string | null {
    if (!failure || !currentEventId || failure.eventId !== currentEventId) {
        return null
    }
    return failure.reason
}

/** Any unacknowledged model-error surface (error, recovered, or bridge failed). */
export function hasActiveModelError(metadata: ModelErrorHolder | null | undefined): boolean {
    return getModelErrorUiState(metadata) !== null
}

/** Amber pulse: unrecovered or bridge-failed. Not recovered. */
export function hasUrgentModelError(metadata: ModelErrorHolder | null | undefined): boolean {
    const state = getModelErrorUiState(metadata)
    return state === 'unrecovered' || state === 'bridge_failed'
}

export function ModelErrorBanner({
    metadata,
    onDismiss,
    onBridge,
    isBridging = false,
    bridgeErrorReason = null
}: {
    metadata: ModelErrorHolder | null | undefined
    onDismiss: () => void
    onBridge?: () => void
    isBridging?: boolean
    bridgeErrorReason?: string | null
}) {
    const { t } = useTranslation()
    const [showRaw, setShowRaw] = useState(false)

    const err = metadata?.lastModelError
    const uiState = getModelErrorUiState(metadata)
    if (!err || !uiState) {
        return null
    }

    const transientLabel = err.transient
        ? t('session.modelError.banner.subtitle.transient')
        : t('session.modelError.banner.subtitle.nonTransient')

    const isRecovered = uiState === 'recovered'
    const isBridgeFailed = uiState === 'bridge_failed'

    const title = isRecovered
        ? t('session.modelError.banner.recoveredTitle', { kind: err.kind })
        : isBridgeFailed
            ? t('session.modelError.banner.bridgeFailedTitle', { kind: err.kind })
            : t('session.modelError.banner.title', { kind: err.kind })

    const bodyText = isRecovered
        ? t('session.modelError.banner.recoveredBody')
        : isBridgeFailed
            ? t('session.modelError.banner.bridgeFailedBody')
            : err.priorAssistantClaimsDone
                ? t('session.modelError.banner.claimedDone')
                : t('session.modelError.banner.midExecution')

    const showBridge = canShowModelErrorBridge(metadata) && onBridge
    const actionClass = 'inline-flex h-7 items-center rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-2 text-ui-sm text-[var(--app-fg)] transition-colors hover:bg-[var(--app-subtle-bg)] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]'

    return (
        <NoticeCard
            testId="model-error-banner"
            role="alert"
            tone={isRecovered ? 'success' : 'warning'}
            dataState={uiState}
            icon={<span aria-hidden="true">{isRecovered ? '✓' : '⚠'}</span>}
            title={title}
            subtitle={!isRecovered ? `(${transientLabel})` : undefined}
        >
            <div>{bodyText}</div>
            {showRaw ? (
                <pre className="mt-2 whitespace-pre-wrap break-all rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-2.5 py-2 font-mono text-ui-sm text-[var(--app-fg-subtle)]">
                    {err.rawSnippet}
                </pre>
            ) : null}
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {showBridge ? (
                    <button type="button" onClick={onBridge} disabled={isBridging} className={actionClass}>
                        {isBridging
                            ? t('session.modelError.banner.bridging')
                            : t('session.modelError.banner.bridgeRetry')}
                    </button>
                ) : null}
                {bridgeErrorReason ? (
                    <span className="text-ui-sm text-[var(--app-badge-warning-text)]">
                        {t('session.modelError.banner.bridgeFailed')}
                    </span>
                ) : null}
                <button type="button" onClick={onDismiss} className={actionClass}>
                    {t('session.modelError.banner.dismiss')}
                </button>
                <button
                    type="button"
                    onClick={() => setShowRaw((v) => !v)}
                    className="inline-flex h-7 items-center px-2 text-ui-sm text-[var(--app-fg-subtle)] transition-colors hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
                >
                    {t('session.modelError.banner.viewRaw')}
                </button>
            </div>
        </NoticeCard>
    )
}
