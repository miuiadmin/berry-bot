import { Spinner } from '@/components/Spinner'
import { StatusStrip } from '@/components/StatusStrip'
import { useTranslation } from '@/lib/use-translation'

function getReasonLabel(reason: string, t: (key: string) => string): string {
    if (reason === 'heartbeat-timeout') {
        return t('reconnecting.reason.heartbeatTimeout')
    }
    if (reason === 'visibility-recovery') {
        return t('reconnecting.reason.visibilityRecovery')
    }
    if (reason === 'connect-timeout') {
        return t('reconnecting.reason.connectTimeout')
    }
    if (reason === 'transport-error') {
        return t('reconnecting.reason.transportError')
    }
    if (reason === 'closed') {
        return t('reconnecting.reason.closed')
    }
    if (reason === 'error') {
        return t('reconnecting.reason.error')
    }
    if (reason === 'db-overloaded') {
        return '中枢数据库繁忙 (503)'
    }
    if (reason === 'snapshot-resync-failed') {
        return '快照同步失败，正在自动重试'
    }
    // A reason this build does not know is still said in the reader's
    // language; the raw code belongs in telemetry, not in parentheses on a
    // Chinese strip.
    return t('reconnecting.reason.unknown')
}

/**
 * The connection strip: syncing, reconnecting, or the auth-refresh failure —
 * one source, one block of the status column. It no longer reports a height
 * (`onHeightChange`) because there is nothing above it to measure against: a
 * block in a column takes its space from the column (`StatusStack`).
 */
export function ReconnectingBanner({
    isReconnecting,
    reason,
    detail,
    message,
    onRetry,
}: {
    isReconnecting: boolean
    reason?: string | null
    /** A reason already worded by the caller (e.g. a localized auth failure). */
    detail?: string | null
    message?: string
    onRetry?: () => void
}) {
    const { t } = useTranslation()
    const reasonLabel = detail ?? (reason ? getReasonLabel(reason, t) : null)

    if (!isReconnecting) {
        return null
    }

    // Neutral like SyncingBanner: reconnecting is routine. Amber is reserved
    // for being offline (OfflineBanner). App delays this by 2s.
    // `role="status"`: the strip announces itself when the connection drops.
    // A reconnect with a reason is the error case for the reader (`alert`,
    // assertive) — the same split the Android banner makes.
    return (
        <StatusStrip
            testId="reconnecting-banner"
            role={reasonLabel ? 'alert' : 'status'}
        >
            <Spinner size="sm" label={null} className="text-[var(--app-banner-text)]" />
            {message ?? t('reconnecting.message')}
            {reasonLabel ? <span className="text-[var(--app-hint)]">({reasonLabel})</span> : null}
            {onRetry ? (
                <button
                    type="button"
                    onClick={onRetry}
                    className="ml-2 cursor-pointer rounded border border-current/30 px-2 py-0.5 text-xs font-medium hover:bg-current/10"
                >
                    立即重试
                </button>
            ) : null}
        </StatusStrip>
    )
}
