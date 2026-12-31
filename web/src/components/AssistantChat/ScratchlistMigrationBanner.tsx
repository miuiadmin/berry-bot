import { useTranslation } from '@/lib/use-translation'
import { NoticeCard } from '@/components/NoticeCard'
import { InfoIcon } from '@/components/icons'

/**
 * tiann/hapi#893 (scratchlist v2): one-time banner shown after a v2-
 * aware client migrates a session's localStorage entries to the hub.
 *
 * Visibility contract:
 *   - Renders whenever `migrationStatus === 'completed'`, which is
 *     sticky across reloads until the operator clicks dismiss (HAPI
 *     Bot, PR #896 follow-up - the previous behavior swallowed the
 *     banner if the user reloaded before clicking).
 *   - Operator-affirmative dismissal: clicking the dismiss button writes
 *     the per-session `berry.scratchlist.v2.banner-dismissed.${id}` flag
 *     so the banner does not reappear on reload.
 *   - Mirrors the dismissal pattern of `CursorMigrationBanner.tsx` so
 *     the surface is familiar to operators.
 *
 * Copy explains what was migrated and confirms nothing was lost. We
 * deliberately do not show entry counts - the banner is informational,
 * not transactional, and a count would imply the operator should
 * verify, which we don't want them to feel they need to do.
 */
export function ScratchlistMigrationBanner({
    migrationStatus,
    onDismiss
}: {
    migrationStatus:
        | 'idle'
        | 'migrating'
        | 'completed'
        | 'dismissed'
    onDismiss: () => void
}) {
    const { t } = useTranslation()
    if (migrationStatus !== 'completed') {
        return null
    }
    return (
        <NoticeCard
            testId="scratchlist-migration-banner"
            tone="info"
            icon={<InfoIcon className="h-4 w-4" />}
            title={t('scratchlist.migrationBanner.title')}
        >
            <div className="flex flex-wrap items-center justify-between gap-2">
                <span>{t('scratchlist.migrationBanner.body')}</span>
                <button
                    type="button"
                    onClick={onDismiss}
                    className="inline-flex h-7 shrink-0 items-center rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-2 text-ui-sm text-[var(--app-fg)] transition-colors hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
                    data-testid="scratchlist-migration-banner-dismiss"
                >
                    {t('scratchlist.migrationBanner.dismiss')}
                </button>
            </div>
        </NoticeCard>
    )
}
