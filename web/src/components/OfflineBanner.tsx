import { useOnlineStatus } from '@/hooks/useOnlineStatus'
import { StatusStrip } from '@/components/StatusStrip'
import { useTranslation } from '@/lib/use-translation'

export function OfflineBanner({
    isHubConnected,
    isReconnecting
}: {
    isHubConnected: boolean
    isReconnecting: boolean
}) {
    const { t } = useTranslation()
    const isOnline = useOnlineStatus()

    if (isOnline || isHubConnected || isReconnecting) {
        return null
    }

    // `role="status"`: the strip appears on its own, so assistive tech says it
    // rather than waiting to be stumbled upon (the Android OfflineBanner is a
    // polite live region for the same reason). Amber stays reserved for being
    // offline; the reconnect strip is neutral.
    return (
        <StatusStrip testId="offline-banner" role="status" tone="warning">
            {t('offline.message')}
        </StatusStrip>
    )
}
