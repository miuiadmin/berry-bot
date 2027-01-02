import type { Machine, MachineHealth } from '@/types/api'
import { useTranslation } from '@/lib/use-translation'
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
import { cn } from '@/lib/utils'

/** The build/health/slot pieces one machine card reads — defined once so the
 *  upcoming P12 A/B slot state does not need a second card rewrite. */
export type MachineSlotStatus = {
    slot: string | null
    generation: number | null
    role: string | null
}

export type MachineCardViewModel = {
    id: string
    title: string
    platform: string | null
    online: boolean
    cliVersion: string | null
    runnerBuild: string | null
    health: MachineHealthPresentation | null
    healthRaw: MachineHealth | null
    slot: MachineSlotStatus
}

function slotStatusOf(machine: Machine): MachineSlotStatus {
    const meta = machine.metadata as (Machine['metadata'] & {
        slot?: string | null
        generation?: number | null
        role?: string | null
    }) | null
    return {
        slot: typeof meta?.slot === 'string' && meta.slot ? meta.slot : null,
        generation: typeof meta?.generation === 'number' && Number.isFinite(meta.generation) ? meta.generation : null,
        role: typeof meta?.role === 'string' && meta.role ? meta.role : null,
    }
}

export function buildMachineCardViewModel(machine: Machine): MachineCardViewModel {
    const platform = getMachinePlatform(machine)
    return {
        id: machine.id,
        title: getMachineTitle(machine),
        platform,
        online: Boolean(machine.active),
        cliVersion: machine.metadata?.happyCliVersion ?? null,
        runnerBuild: machine.metadata?.runnerBuild ?? null,
        health: presentMachineHealth(machine.health, platform),
        healthRaw: (machine.health as MachineHealth | null | undefined) ?? null,
        slot: slotStatusOf(machine),
    }
}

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

export const MACHINE_HEALTH_STALE_AFTER_MS = 120_000

export function MachineHealthCard(props: { machine: Machine }) {
    const { t, locale } = useTranslation()
    const { machine } = props
    const vm = buildMachineCardViewModel(machine)
    const presentation = vm.health
    const health = vm.healthRaw
    const updatedAt = formatCollectedAt(health?.collectedAt ?? 0, locale)
    const cpuMetric = presentation?.metrics.find((metric) => metric.id === 'cpu')
    const ramMetric = presentation?.metrics.find((metric) => metric.id === 'ram')
    const statusKey = presentation ? `machine.health.status.${presentation.status}` as const : 'machine.health.status.unknown'
    const uptimeDetail = presentation?.uptimeDetail ?? (health?.uptimeSeconds !== undefined ? formatMachineUptimeSeconds(health.uptimeSeconds) : null)
    const hasMetrics = Boolean(cpuMetric || ramMetric || presentation?.disk)
    const isStale = vm.online && health !== null && health.collectedAt > 0
        && Date.now() - health.collectedAt > MACHINE_HEALTH_STALE_AFTER_MS

    return (
        <div className="px-3 py-3.5" data-testid={`machine-health-card-${machine.id}`}>
            <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
                <div className="min-w-0">
                    <h3 className="truncate text-sm font-semibold text-[var(--app-fg)]">{vm.title}</h3>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[var(--app-hint)]">
                        <span className="inline-flex items-center gap-1">
                            <span
                                className={cn(
                                    'inline-block h-1.5 w-1.5 rounded-full',
                                    vm.online ? 'bg-emerald-500' : 'bg-[var(--app-hint)]/50'
                                )}
                                aria-hidden="true"
                            />
                            {t(vm.online ? 'settings.health.online' : 'settings.health.offline')}
                        </span>
                        {vm.platform ? <span>{vm.platform}</span> : null}
                        {updatedAt ? <span>{t('settings.health.updatedAt', { time: updatedAt })}</span> : null}
                        {isStale ? <span data-testid="machine-health-stale">{t('settings.health.stale')}</span> : null}
                    </div>
                </div>
                <span
                    className={cn(
                        'inline-flex max-w-full shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-medium text-[var(--app-fg)]',
                        MACHINE_HEALTH_CHIP_CLASS[(presentation ?? {
                            metrics: [],
                            overallTone: 'unknown',
                            status: 'unknown',
                        }).overallTone]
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
