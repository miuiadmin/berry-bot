import { useMemo, useState } from 'react'
import type { Machine, MachineHealth } from '@/types/api'
import { useAppContext } from '@/lib/app-context'
import { useTranslation } from '@/lib/use-translation'
import { useMachines } from '@/hooks/queries/useMachines'
import { getMachineTitle } from '@/hooks/useMachineLabels'
import {
    MACHINE_HEALTH_BAR_FILL_CLASS,
    MACHINE_HEALTH_CHIP_CLASS,
    formatMachineUptimeSeconds,
    formatStorageBytes,
    getMachinePlatform,
    presentMachineHealth,
    type MachineHealthPresentation,
    type MachineHealthTone,
} from '@/lib/machineHealth'
import { SettingsPageContent, SettingsSection } from '@/components/settings/SettingsPrimitives'
import { Button } from '@/components/ui/button'
import { RefreshIcon } from '@/components/icons'
import { cn } from '@/lib/utils'

function formatCollectedAt(collectedAt: number, locale: string): string | null {
    if (!Number.isFinite(collectedAt) || collectedAt <= 0) return null
    try {
        return new Intl.DateTimeFormat(locale, {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
        }).format(collectedAt)
    } catch {
        return new Date(collectedAt).toISOString()
    }
}

function HealthBar(props: { percent: number; tone: MachineHealthTone }) {
    return (
        <span
            className="relative block h-1.5 w-full overflow-hidden rounded-full bg-[var(--app-border)]/80"
            aria-hidden="true"
        >
            <span
                className={cn('block h-full rounded-full', MACHINE_HEALTH_BAR_FILL_CLASS[props.tone])}
                style={{ width: `${Math.max(2, Math.min(100, props.percent))}%` }}
            />
        </span>
    )
}

function MetricCard(props: {
    label: string
    value: string
    percent: number
    tone: MachineHealthTone
    detail?: string
    testId?: string
}) {
    return (
        <div
            data-testid={props.testId}
            className="min-w-0 rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)]/40 p-2.5"
        >
            <div className="flex items-baseline justify-between gap-2">
                <span className="text-xs font-medium text-[var(--app-hint)]">{props.label}</span>
                <span className="text-sm font-semibold tabular-nums text-[var(--app-fg)]">{props.value}</span>
            </div>
            <div className="mt-2">
                <HealthBar percent={props.percent} tone={props.tone} />
            </div>
            {props.detail ? (
                <div className="mt-1.5 truncate text-[11px] tabular-nums text-[var(--app-hint)]">{props.detail}</div>
            ) : null}
        </div>
    )
}

function statusToneClass(presentation: MachineHealthPresentation): string {
    return MACHINE_HEALTH_CHIP_CLASS[presentation.overallTone]
}

function MachineHealthCard(props: { machine: Machine }) {
    const { t, locale } = useTranslation()
    const { machine } = props
    const platform = getMachinePlatform(machine)
    const title = getMachineTitle(machine)
    const presentation = presentMachineHealth(machine.health, platform)
    const health = machine.health as MachineHealth | null | undefined
    const updatedAt = formatCollectedAt(health?.collectedAt ?? 0, locale)
    const cpuMetric = presentation?.metrics.find((metric) => metric.id === 'cpu')
    const ramMetric = presentation?.metrics.find((metric) => metric.id === 'ram')
    const statusKey = presentation ? `machine.health.status.${presentation.status}` as const : 'machine.health.status.unknown'
    const uptimeDetail = presentation?.uptimeDetail ?? (health?.uptimeSeconds !== undefined ? formatMachineUptimeSeconds(health.uptimeSeconds) : null)
    const hasMetrics = Boolean(cpuMetric || ramMetric || presentation?.disk)

    return (
        <div className="px-3 py-3.5" data-testid={`machine-health-card-${machine.id}`}>
            <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
                <div className="min-w-0">
                    <h3 className="truncate text-sm font-semibold text-[var(--app-fg)]">{title}</h3>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[var(--app-hint)]">
                        <span className="inline-flex items-center gap-1">
                            <span
                                className={cn(
                                    'inline-block h-1.5 w-1.5 rounded-full',
                                    machine.active ? 'bg-emerald-500' : 'bg-[var(--app-hint)]/50'
                                )}
                                aria-hidden="true"
                            />
                            {t(machine.active ? 'settings.health.online' : 'settings.health.offline')}
                        </span>
                        {platform ? <span>{platform}</span> : null}
                        {updatedAt ? <span>{t('settings.health.updatedAt', { time: updatedAt })}</span> : null}
                    </div>
                </div>
                <span
                    className={cn(
                        'inline-flex max-w-full shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-medium text-[var(--app-fg)]',
                        statusToneClass(presentation ?? {
                            metrics: [],
                            overallTone: 'unknown',
                            status: 'unknown',
                        })
                    )}
                >
                    {t(statusKey)}
                </span>
            </div>

            {presentation && hasMetrics ? (
                <>
                    <div className="mt-3 grid gap-2 sm:grid-cols-3">
                        {cpuMetric ? (
                            <MetricCard
                                label={t('settings.health.cpu')}
                                value={`${cpuMetric.percent}%`}
                                percent={cpuMetric.percent}
                                tone={cpuMetric.tone}
                                detail={presentation.loadDetail
                                    ? t('settings.health.loadDetail', { value: presentation.loadDetail })
                                    : undefined}
                                testId="machine-health-cpu"
                            />
                        ) : null}
                        {ramMetric ? (
                            <MetricCard
                                label={t('settings.health.ram')}
                                value={`${ramMetric.percent}%`}
                                percent={ramMetric.percent}
                                tone={ramMetric.tone}
                                testId="machine-health-ram"
                            />
                        ) : null}
                        {presentation.disk ? (
                            <MetricCard
                                label={t('settings.health.disk')}
                                value={`${presentation.disk.percent}%`}
                                percent={presentation.disk.percent}
                                tone={presentation.disk.tone}
                                detail={t('settings.health.diskDetail', {
                                    used: formatStorageBytes(presentation.disk.usedBytes),
                                    total: formatStorageBytes(presentation.disk.totalBytes),
                                    available: formatStorageBytes(presentation.disk.availableBytes),
                                })}
                                testId="machine-health-disk"
                            />
                        ) : null}
                    </div>
                    {uptimeDetail ? (
                        <div className="mt-2 text-xs tabular-nums text-[var(--app-hint)]">
                            {t('machine.health.uptimeCompact', { value: uptimeDetail })}
                        </div>
                    ) : null}
                </>
            ) : (
                <div className="mt-3 rounded-lg border border-dashed border-[var(--app-border)] px-3 py-2.5 text-xs leading-relaxed text-[var(--app-hint)]">
                    {t('settings.health.noData')}
                </div>
            )}
        </div>
    )
}

export default function SettingsHealthPage() {
    const { t } = useTranslation()
    const { api } = useAppContext()
    const { machines, isLoading, error, refetch } = useMachines(api, true)
    const [refreshing, setRefreshing] = useState(false)

    const sortedMachines = useMemo(() => {
        return machines.slice().sort((a, b) => {
            if (a.active !== b.active) return a.active ? -1 : 1
            return getMachineTitle(a).localeCompare(getMachineTitle(b))
        })
    }, [machines])

    async function refresh() {
        setRefreshing(true)
        try {
            await refetch()
        } finally {
            setRefreshing(false)
        }
    }

    return (
        <SettingsPageContent description={t('settings.health.description')}>
            <SettingsSection
                title={t('settings.health.section')}
            >
                <div className="flex items-center justify-between gap-2 border-b border-[var(--app-divider)] px-3 py-2">
                    <span className="text-xs text-[var(--app-hint)]">{t('settings.health.refreshHint')}</span>
                    <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={refreshing}
                        onClick={() => void refresh()}
                    >
                        <RefreshIcon className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')} />
                        {t('settings.health.refresh')}
                    </Button>
                </div>
                {error ? (
                    <div role="alert" className="px-3 py-3 text-sm text-red-600 dark:text-red-400">
                        {error}
                    </div>
                ) : null}
                {isLoading && sortedMachines.length === 0 ? (
                    <div className="px-3 py-4 text-sm text-[var(--app-hint)]">{t('loading.machines')}</div>
                ) : sortedMachines.length === 0 ? (
                    <div className="px-3 py-4 text-sm text-[var(--app-hint)]">{t('settings.health.empty')}</div>
                ) : (
                    <div className="divide-y divide-[var(--app-divider)]">
                        {sortedMachines.map((machine) => (
                            <MachineHealthCard key={machine.id} machine={machine} />
                        ))}
                    </div>
                )}
            </SettingsSection>
        </SettingsPageContent>
    )
}
