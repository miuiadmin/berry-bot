import { useState } from 'react'
import { useTranslation } from '@/lib/use-translation'
import { Button } from '@/components/ui/button'
import { SettingsRow, SettingsSection } from '@/components/settings/SettingsPrimitives'
import { formatFileSize } from '@/lib/file-metadata'
import type { useDbPrune } from '@/hooks/useDbPrune'

type DbPruneController = ReturnType<typeof useDbPrune>

export function DbPruneCard(props: { controller: DbPruneController }) {
    const { t } = useTranslation()
    const { controller } = props
    const [confirming, setConfirming] = useState(false)
    const status = controller.status
    const report = controller.dryRunReport

    if (controller.isUnavailable && !status) {
        return null
    }

    const running = Boolean(status?.running)
    const busy = controller.preview.isPending || controller.start.isPending || controller.cancel.isPending

    return (
        <SettingsSection title={t('settings.storage.prune.title')}>
            {status ? (
                <>
                    <SettingsRow
                        label={t('settings.storage.prune.policy')}
                        description={t('settings.storage.prune.policyDesc', {
                            active: status.policy.activeKeepMessages,
                            archived: status.policy.archivedKeepMessages,
                            hours: status.policy.eventsRetentionHours,
                        })}
                    >
                        <span className="text-xs text-[var(--app-hint)]">
                            {status.enabled
                                ? t('settings.storage.prune.scheduleOn')
                                : t('settings.storage.prune.scheduleManual')}
                        </span>
                    </SettingsRow>
                    <SettingsRow
                        label={t('settings.storage.prune.metrics')}
                        description={t('settings.storage.prune.metricsDesc', {
                            size: formatFileSize(status.dbSizeBytes) ?? '0 B',
                            freelist: status.freelistPages,
                        })}
                    >
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                            {!running ? (
                                <>
                                    <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        disabled={busy}
                                        onClick={() => controller.preview.mutate()}
                                    >
                                        {t('settings.storage.prune.dryRun')}
                                    </Button>
                                    <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        disabled={busy}
                                        onClick={() => setConfirming(true)}
                                    >
                                        {t('settings.storage.prune.runNow')}
                                    </Button>
                                </>
                            ) : (
                                <Button
                                    type="button"
                                    variant="secondary"
                                    size="sm"
                                    disabled={busy}
                                    onClick={() => controller.cancel.mutate()}
                                >
                                    {t('settings.storage.prune.cancel')}
                                </Button>
                            )}
                        </div>
                    </SettingsRow>
                    {running ? (
                        <SettingsRow label={t('settings.storage.prune.statusRunning')} />
                    ) : status.lastStats ? (
                        <SettingsRow
                            label={t('settings.storage.prune.lastRun')}
                            description={t('settings.storage.prune.lastRunDesc', {
                                messages: status.lastStats.prunedMessages,
                                sessions: status.lastStats.prunedSessions,
                                events: status.lastStats.prunedEvents,
                            })}
                        />
                    ) : null}
                </>
            ) : controller.isLoading ? (
                <SettingsRow label={t('settings.storage.loading')} />
            ) : null}

            {controller.message || status?.lastError ? (
                <div className="px-3 py-2 text-sm text-red-600">{controller.message ?? status?.lastError}</div>
            ) : null}

            {confirming && !running ? (
                <div className="mx-3 mb-3 rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)] p-3">
                    <p className="text-sm text-[var(--app-fg)]">{t('settings.storage.prune.confirmDesc')}</p>
                    <div className="mt-2 flex gap-2">
                        <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() => {
                                setConfirming(false)
                                controller.start.mutate()
                            }}
                        >
                            {t('settings.storage.prune.confirmBtn')}
                        </Button>
                        <Button type="button" size="sm" variant="secondary" onClick={() => setConfirming(false)}>
                            {t('button.cancel')}
                        </Button>
                    </div>
                </div>
            ) : null}

            {report ? (
                <div className="mx-3 mb-3 rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)] p-3 text-xs">
                    <div className="font-medium text-[var(--app-fg)]">
                        {t('settings.storage.prune.dryRunSummary', {
                            total: report.totalPrunableMessages,
                            sessions: report.sessions.filter((s) => s.pruneCount > 0).length,
                        })}
                    </div>
                    {report.sessions.length > 0 ? (
                        <ul className="mt-2 space-y-1 text-[var(--app-hint)]">
                            {report.sessions.slice(0, 12).map((item) => (
                                <li key={item.sessionId} className="flex items-center justify-between gap-2">
                                    <span className="truncate">
                                        {item.title || item.sessionId.slice(0, 8)}
                                        {item.flavor ? ` (${item.flavor})` : ''}
                                    </span>
                                    <span className="shrink-0">
                                        {item.pruneCount > 0
                                            ? t('settings.storage.prune.planCut', {
                                                count: item.pruneCount,
                                                seq: item.cutBeforeSeq ?? 0,
                                            })
                                            : item.skippedReason === 'pinned'
                                                ? t('settings.storage.prune.planPinned')
                                                : item.skippedReason === 'within_budget'
                                                    ? t('settings.storage.prune.planWithinBudget')
                                                    : t('settings.storage.prune.planIntact')}
                                    </span>
                                </li>
                            ))}
                        </ul>
                    ) : null}
                </div>
            ) : null}
        </SettingsSection>
    )
}
