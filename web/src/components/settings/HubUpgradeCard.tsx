import { useState } from 'react'
import { useTranslation } from '@/lib/use-translation'
import { Button } from '@/components/ui/button'
import type { HubUpgradeStatus, UpgradeMode } from '@/types/api'
import type { useHubUpgrade } from '@/hooks/useHubUpgrade'
import { SettingsRow, SettingsSection } from '@/components/settings/SettingsPrimitives'

type HubUpgradeController = ReturnType<typeof useHubUpgrade>

/** What one phase says to the reader; unknown phases speak their own name. */
function phaseText(t: (key: string, params?: Record<string, string | number>) => string, status: HubUpgradeStatus): string {
    const key = `settings.machines.hubUpgrade.phase.${status.phase}`
    const translated = t(key)
    if (translated !== key) return translated
    return status.message || status.phase
}

/**
 * The Core's own upgrade card (2026-12-16, "two upgrade modes"): `idle`
 * waits for the first quiet window and can be taken back while it only
 * waits; `forced` stops the busy conversations and swaps at once. What the
 * card never does is decide for the operator — the forced button says what
 * it interrupts, and the confirm step says it again.
 */
export function HubUpgradeCard(props: { controller: HubUpgradeController }) {
    const { t } = useTranslation()
    const { controller } = props
    const [confirming, setConfirming] = useState(false)
    const status = controller.status
    const currentVersion = controller.check.data?.currentVersion ?? status?.currentVersion ?? ''
    const targetVersion = controller.check.data?.targetVersion ?? status?.targetVersion ?? null
    const live = status ? ['planning', 'downloading', 'verifying', 'waiting_idle', 'stopping', 'switching', 'starting', 'verifying_public'].includes(status.phase) : false
    const waiting = status?.phase === 'waiting_idle'
    const finished = status && ['done', 'failed', 'rolled_back'].includes(status.phase)

    const start = (mode: UpgradeMode) => {
        setConfirming(false)
        controller.start.mutate(mode)
    }

    return (
        <SettingsSection title={t('settings.machines.hubUpgrade.title')}>
            <SettingsRow
                label={t('settings.machines.hubUpgrade.current')}
                description={targetVersion && targetVersion !== currentVersion
                    ? t('settings.machines.hubUpgrade.available', { version: targetVersion })
                    : t('settings.machines.hubUpgrade.noTarget')}
            >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="text-sm text-[var(--app-fg)]">{currentVersion || '—'}</span>
                    {!live && !finished ? (
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={controller.start.isPending}
                            onClick={() => start('idle')}
                        >
                            {t('settings.machines.hubUpgrade.idle')}
                        </Button>
                    ) : null}
                    {waiting ? (
                        <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            disabled={controller.cancel.isPending}
                            onClick={() => controller.cancel.mutate()}
                        >
                            {t('settings.machines.hubUpgrade.cancel')}
                        </Button>
                    ) : null}
                    {!live ? (
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="text-red-600 hover:bg-red-500/10"
                            disabled={controller.start.isPending}
                            onClick={() => setConfirming(true)}
                        >
                            {t('settings.machines.hubUpgrade.forced')}
                        </Button>
                    ) : null}
                </div>
            </SettingsRow>
            {status && (live || finished) ? (
                <SettingsRow
                    label={t('settings.machines.hubUpgrade.status')}
                    description={
                        (finished && status.phase !== 'done'
                            ? `${phaseText(t, status)}${status.message ? ` · ${status.message}` : ''}`
                            : phaseText(t, status))
                    }
                >
                    <span className="text-xs text-[var(--app-hint)]">
                        {targetVersion ? `${currentVersion} → ${targetVersion}` : currentVersion}
                    </span>
                </SettingsRow>
            ) : null}
            {controller.message ? (
                <div className="px-3 py-2 text-sm text-red-600">{controller.message}</div>
            ) : null}
            {confirming ? (
                <div className="mx-3 mb-3 rounded-lg border border-red-500/30 bg-red-500/5 p-3">
                    <p className="text-sm text-[var(--app-fg)]">{t('settings.machines.hubUpgrade.confirmForced')}</p>
                    <div className="mt-2 flex gap-2">
                        <Button type="button" size="sm" variant="outline" className="text-red-600" onClick={() => start('forced')}>
                            {t('settings.machines.hubUpgrade.forcedConfirm')}
                        </Button>
                        <Button type="button" size="sm" variant="secondary" onClick={() => setConfirming(false)}>
                            {t('settings.machines.hubUpgrade.forcedCancel')}
                        </Button>
                    </div>
                </div>
            ) : null}
        </SettingsSection>
    )
}
