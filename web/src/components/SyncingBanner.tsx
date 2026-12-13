import { useOnlineStatus } from '@/hooks/useOnlineStatus'
import { Spinner } from '@/components/Spinner'
import { StatusStrip } from '@/components/StatusStrip'
import { useTranslation } from '@/lib/use-translation'

export function SyncingBanner({ isSyncing }: { isSyncing: boolean }) {
    const { t } = useTranslation()
    const isOnline = useOnlineStatus()

    // Don't show syncing banner when offline (OfflineBanner takes precedence)
    if (!isSyncing || !isOnline) {
        return null
    }

    // `role="status"`: a sync start/stop is announced, like the offline and
    // reconnecting strips beside it. A block of the status column, not a layer
    // over the page: nothing to report a height for (see `StatusStack`).
    return (
        <StatusStrip testId="syncing-banner" role="status">
            <Spinner size="sm" label={null} className="text-[var(--app-banner-text)]" />
            {t('syncing.title')}
        </StatusStrip>
    )
}
