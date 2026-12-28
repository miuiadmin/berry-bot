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
}: {
    isReconnecting: boolean
    reason?: string | null
    /** A reason already worded by the caller (e.g. a localized auth failure). */
    detail?: string | null
    message?: string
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
        </StatusStrip>
    )
}
