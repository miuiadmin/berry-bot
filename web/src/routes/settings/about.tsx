import { useState, type ChangeEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { API_VERSION, PROTOCOL_VERSION } from '@berry/protocol'
import { useTranslation } from '@/lib/use-translation'
import { useAppContext } from '@/lib/app-context'
import { usePwaUpdateContext } from '@/lib/pwa-update-context'
import { downloadBlob } from '@/lib/file-download'
import { exportSettings, importSettings } from '@/lib/settingsTransfer'
import { recordReloadDiagnostic } from '@/lib/webDiagnostics'
import { SettingsPageContent, SettingsRow, SettingsSection } from '@/components/settings/SettingsPrimitives'

const buttonClassName = 'cursor-pointer rounded-lg bg-[var(--app-button)] px-3 py-2 text-sm font-medium text-[var(--app-button-text)]'

export default function SettingsAboutPage() {
    const { t } = useTranslation()
    const { api } = useAppContext()
    const [importError, setImportError] = useState(false)
    // The build the hub says it is: the authoritative answer to "which version is live", where `__APP_VERSION__` is
    // the version of the page's own package (2026-12-11 audit, W3/D4: About reported 0.36.7 for a hub running
    // v29.245-stack, which is the version judgement done backwards in a ticket).
    const health = useQuery({
        queryKey: ['hub-health', 'about'],
        queryFn: async () => await api.getHealth(),
        staleTime: 60_000,
    })
    // The one PWA update path there is: the same hook the banner reads, so a new build reaches the page the same way
    // whether it is found by the hourly check, by a tab coming back to the front, or by the button below (W1/W4).
    const { needRefresh, reload, checkForUpdate, clearCachesAndReload } = usePwaUpdateContext()
    const [checking, setChecking] = useState(false)
    const [checkedUpToDate, setCheckedUpToDate] = useState(false)
    const [clearing, setClearing] = useState(false)

    const hubBuild = health.data?.version ?? null
    const apiVersion = health.data?.api?.apiVersion ?? health.data?.apiVersion ?? API_VERSION
    const formatStampMeta = (stamp?: { buildNumber?: number; gitSha?: string; builtAt?: string } | null, fallbackSha?: string) => {
        const parts: string[] = []
        if (typeof stamp?.buildNumber === 'number') parts.push(`#${stamp.buildNumber}`)
        const sha = stamp?.gitSha || fallbackSha
        if (sha) parts.push(sha)
        if (stamp?.builtAt) parts.push(stamp.builtAt.replace('T', ' ').replace('Z', ' UTC'))
        return parts.length > 0 ? parts.join(' · ') : null
    }
    const webStampMeta = formatStampMeta(typeof __WEB_BUILD__ !== 'undefined' ? __WEB_BUILD__ : null)
    const hubStampMeta = formatStampMeta(health.data?.hub, health.data?.build)

    const handleCheckForUpdate = async () => {
        setChecking(true)
        setCheckedUpToDate(false)
        try {
            const found = await checkForUpdate()
            setCheckedUpToDate(!found)
        } finally {
            setChecking(false)
        }
    }

    // Escape hatch for a shell a service worker keeps serving from an old cache:
    // unregister the worker, drop the cached pages/assets and reload from the
    // network. Sign-in and settings live in localStorage / IndexedDB and stay.
    const handleClearCaches = async () => {
        setClearing(true)
        try {
            await clearCachesAndReload()
        } finally {
            setClearing(false)
        }
    }

    const handleExport = () => {
        const file = exportSettings()
        const blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' })
        downloadBlob(`berry-settings-${file.exportedAt.slice(0, 10)}.json`, blob)
    }

    const handleImport = async (event: ChangeEvent<HTMLInputElement>) => {
        const selected = event.target.files?.[0]
        event.target.value = ''
        if (!selected) return
        try {
            importSettings(await selected.text())
        } catch {
            setImportError(true)
            return
        }
        // Hooks cache their values on mount; reload so every setting is re-read.
        recordReloadDiagnostic('settings-import')
        window.location.reload()
    }

    return (
        <SettingsPageContent description={t('settings.about.description')}>
            <SettingsSection>
                <SettingsRow label={t('settings.about.website')} trailing={
                    <a href="https://github.com/miuiadmin/berry-bot" target="_blank" rel="noopener noreferrer" className="text-[var(--app-link)] hover:underline">miuiadmin/berry-bot</a>
                } />
                <SettingsRow
                    label={t('settings.about.appVersion')}
                    description={webStampMeta ?? undefined}
                    trailing={<span className="text-[var(--app-hint)]">{__APP_VERSION__}</span>}
                />
                <SettingsRow
                    label={t('settings.about.hubBuild')}
                    description={hubStampMeta ?? undefined}
                    trailing={
                    <span data-testid="hub-build" className="text-[var(--app-hint)]">{hubBuild ?? '—'}</span>
                }
                />
                <SettingsRow label={t('settings.about.apiVersion')} trailing={
                    <span data-testid="api-version" className="text-[var(--app-hint)]">{`v${apiVersion}`}</span>
                } />
                <SettingsRow label={t('settings.about.protocolVersion')} trailing={<span className="text-[var(--app-hint)]">{PROTOCOL_VERSION}</span>} />
            </SettingsSection>
            <SettingsSection>
                <SettingsRow label={t('settings.about.update.title')} description={t('settings.about.update.description')} trailing={
                    <div className="flex items-center gap-2">
                        {checkedUpToDate && !needRefresh ? (
                            <span data-testid="pwa-up-to-date" className="text-xs text-[var(--app-hint)]">{t('settings.about.update.upToDate')}</span>
                        ) : null}
                        <button
                            type="button"
                            className={buttonClassName}
                            disabled={checking}
                            onClick={() => {
                                if (needRefresh) {
                                    reload()
                                    return
                                }
                                void handleCheckForUpdate()
                            }}
                        >
                            {needRefresh
                                ? t('pwa.update.reload')
                                : checking
                                    ? t('settings.about.update.checking')
                                    : t('settings.about.update.check')}
                        </button>
                    </div>
                } />
                <SettingsRow label={t('settings.about.update.clearCacheTitle')} description={t('settings.about.update.clearCacheDescription')} trailing={
                    <button
                        type="button"
                        data-testid="pwa-clear-cache"
                        className={buttonClassName}
                        disabled={clearing}
                        onClick={() => void handleClearCaches()}
                    >
                        {clearing ? t('settings.about.update.clearing') : t('settings.about.update.clearCache')}
                    </button>
                } />
            </SettingsSection>
            <SettingsSection>
                <SettingsRow label={t('settings.about.backup.title')} description={t('settings.about.backup.description')} trailing={
                    <div className="flex gap-2">
                        <button type="button" onClick={handleExport} className={buttonClassName}>
                            {t('settings.about.backup.exportButton')}
                        </button>
                        <label className={`${buttonClassName} focus-within:ring-2 focus-within:ring-[var(--app-link)]`}>
                            {t('settings.about.backup.importButton')}
                            <input type="file" accept="application/json,.json" className="sr-only" onChange={(event) => void handleImport(event)} />
                        </label>
                    </div>
                }>
                    {importError ? <div role="alert" className="mt-0.5 text-xs text-red-600 dark:text-red-400">{t('settings.about.backup.importError')}</div> : null}
                </SettingsRow>
            </SettingsSection>
        </SettingsPageContent>
    )
}
