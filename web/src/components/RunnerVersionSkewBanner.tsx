import { useCallback, useEffect, useState } from 'react'
import { isMachineCapabilitySkewed, cliBinaryUpdatedOnDisk } from '@/lib/protocolLite'
import { canUpgradeRunnerOverWire } from '@berry/protocol/runnerCapabilities'
import { safeCopyToClipboard } from '@/lib/clipboard'
import type { AttendedUpgradeNotice } from '@berry/protocol/apiTypes'
import { useAttendedUpgrades } from '@/hooks/queries/useAttendedUpgrades'
import type { Machine } from '@/types/api'
import { useAgentUpgrade } from '@/hooks/useAgentUpgrade'
import { RunnerUpgradeModeSelect, type RunnerUpgradeMode } from '@/components/RunnerUpgradeModeSelect'
import { useMachines } from '@/hooks/queries/useMachines'
import { useTranslation } from '@/lib/use-translation'
import { useAppContext } from '@/lib/app-context'
import { usePlatform } from '@/hooks/usePlatform'
import {

    clearRunnerSkewTempDismiss,
    getRunnerSkewDismissUntil,
    isRunnerSkewMinimized,
    isRunnerSkewTempDismissed,
    setRunnerSkewMinimized,
    tempDismissRunnerSkew,
} from '@/lib/runnerSkewBannerState'

const SKEW_BANNER_COPIED_FEEDBACK_MS = 2_000

export function machineDisplayHost(machine: Machine): string {
    return machine.metadata?.displayName
        ?? machine.metadata?.host
        ?? machine.id
}

export function listSkewedMachines(machines: Machine[]): Machine[] {
    return machines.filter((machine) => (
        machine.active
        && isMachineCapabilitySkewed(machine.metadata?.capabilities)
    ))
}

/**
 * Compact, minimizable skew banner (#1084 dogfood), a block of the status column.
 * Temp-dismiss (1h, sessionStorage) or minimize so sessions stay clickable.
 * Manual Restart asks hub to stop-runner (escape hatch when version handoff
 * is stuck or BERRY_DISABLE_VERSION_HANDOFF=1). Normal upgrades self-restart.
 */
export function RunnerVersionSkewBanner() {
    const { api } = useAppContext()
    const { machines } = useMachines(api, true)
    const { t } = useTranslation()
    const { haptic } = usePlatform()
    const skewed = listSkewedMachines(machines)
    // One cached read shared with the devices page: which of these hosts no OTA can reach, and the command that does.
    const attended = useAttendedUpgrades()
    const [minimized, setMinimized] = useState(() => isRunnerSkewMinimized())
    const [dismissed, setDismissed] = useState(() => isRunnerSkewTempDismissed())
    const [restartingId, setRestartingId] = useState<string | null>(null)
    const [restartError, setRestartError] = useState<string | null>(null)
    useEffect(() => {
        if (!dismissed) {
            return
        }
        const remaining = Math.max(0, getRunnerSkewDismissUntil() - Date.now())
        if (remaining === 0) {
            clearRunnerSkewTempDismiss()
            setDismissed(false)
            return
        }
        const timer = window.setTimeout(() => {
            clearRunnerSkewTempDismiss()
            setDismissed(false)
        }, remaining)
        return () => window.clearTimeout(timer)
    }, [dismissed])

    const onMinimize = useCallback(() => {
        haptic.impact('light')
        // UI first — storage may throw QuotaExceededError on full sessionStorage.
        setMinimized(true)
        setRunnerSkewMinimized(true)
    }, [haptic])

    const onExpand = useCallback(() => {
        haptic.impact('light')
        setMinimized(false)
        setRunnerSkewMinimized(false)
    }, [haptic])

    const onTempDismiss = useCallback(() => {
        haptic.impact('light')
        setDismissed(true)
        tempDismissRunnerSkew()
    }, [haptic])

    const onRestart = useCallback(async (machine: Machine) => {
        if (!api) {
            return
        }
        haptic.impact('medium')
        setRestartError(null)
        setRestartingId(machine.id)
        try {
            await api.restartMachineRunner(machine.id)
        } catch (error) {
            setRestartError(error instanceof Error ? error.message : t('runner.skew.restartFailed'))
        } finally {
            setRestartingId(null)
        }
    }, [api, haptic, t])

    if (skewed.length === 0 || dismissed) {
        return null
    }

    // A block of the top status column (`StatusStack`), never a layer over the page: this card used to be `fixed` at
    // `top-2` (or `top-10` to clear a strip it guessed might be there), which covered the header of whichever page was
    // underneath — the case the 2026-12-11 audit (W2) opened with. Nothing to report a height for, either: the column
    // reserves the block by laying it out.
    const placement = 'mx-4 mt-2 shrink-0'
    const hosts = skewed.map(machineDisplayHost).join(', ')

    if (minimized) {
        return (
            <div
                data-testid="runner-version-skew-banner"
                data-state="minimized"
                className={placement}
            >
                <button
                    type="button"
                    data-testid="runner-version-skew-expand"
                    onClick={onExpand}
                    className="w-full rounded-md border-2 border-amber-500 bg-amber-50 px-3 py-1.5 text-left text-xs font-medium text-amber-950 shadow dark:bg-amber-950/90 dark:text-amber-50"
                >
                    {t('runner.skew.banner.minimized', { count: skewed.length, hosts })}
                </button>
            </div>
        )
    }

    return (
        <div
            data-testid="runner-version-skew-banner"
            data-state="expanded"
            role="alert"
            className={`${placement} max-h-[40vh] overflow-y-auto rounded-lg border-2 border-amber-500 bg-amber-50 p-3 shadow-lg dark:bg-amber-950/90`}
        >
            <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-amber-950 dark:text-amber-50">
                        {t('runner.skew.banner.summaryTitle', { count: skewed.length })}
                    </p>
                    <p className="mt-1 text-xs leading-relaxed text-amber-900 dark:text-amber-100">
                        {t('runner.skew.banner.summaryBody')}
                    </p>
                </div>
                <div className="flex shrink-0 gap-1">
                    <button
                        type="button"
                        data-testid="runner-version-skew-minimize"
                        onClick={onMinimize}
                        className="rounded px-2 py-1 text-xs font-medium text-amber-950 hover:bg-amber-200/60 dark:text-amber-50 dark:hover:bg-amber-900"
                    >
                        {t('runner.skew.banner.minimize')}
                    </button>
                    <button
                        type="button"
                        data-testid="runner-version-skew-dismiss"
                        onClick={onTempDismiss}
                        className="rounded px-2 py-1 text-xs font-medium text-amber-950 hover:bg-amber-200/60 dark:text-amber-50 dark:hover:bg-amber-900"
                    >
                        {t('runner.skew.banner.dismissTemp')}
                    </button>
                </div>
            </div>

            <ul className="mt-2 space-y-2">
                {skewed.map(machine => (
                    <SkewRow key={machine.id} machine={machine} restartBusy={restartingId === machine.id}
                        attended={attended.byMachineId.get(machine.id)}
                        onRestart={onRestart} clearError={() => setRestartError(null)} />
                ))}
            </ul>

            {restartError ? (
                <p className="mt-2 text-xs text-red-700 dark:text-red-300" data-testid="runner-version-skew-restart-error">
                    {restartError}
                </p>
            ) : null}

            <p className="mt-2 text-[11px] leading-relaxed text-amber-800 dark:text-amber-200">
                {t('runner.skew.banner.handoffHint')}
            </p>
        </div>
    )
}

/** Copy a command the operator has to run on that host; the banner is often where they meet it first. */
function CopyAttendedCommand(props: { command: string }) {
    const { t } = useTranslation()
    const [copied, setCopied] = useState(false)
    return (
        <button
            type="button"
            onClick={() => {
                void (async () => {
                    try {
                        await safeCopyToClipboard(props.command)
                        setCopied(true)
                        window.setTimeout(() => setCopied(false),SKEW_BANNER_COPIED_FEEDBACK_MS)
                    } catch {
                        setCopied(false)
                    }
                })()
            }}
            className="shrink-0 rounded bg-amber-900 px-2 py-1 text-xs font-medium text-amber-50 dark:bg-amber-100 dark:text-amber-950"
        >
            {copied ? t('settings.machines.attended.copied') : t('settings.machines.attended.copy')}
        </button>
    )
}

function SkewRow({ machine, restartBusy, onRestart, clearError, attended }: {
    machine: Machine
    restartBusy: boolean
    onRestart: (machine: Machine) => Promise<void>
    clearError: () => void
    attended?: AttendedUpgradeNotice
}) {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const { haptic } = usePlatform()
    const upgrade = useAgentUpgrade(api, machine)
    const [upgradeMode, setUpgradeMode] = useState<RunnerUpgradeMode>('stalled')
    const host = machineDisplayHost(machine)
    const version = machine.metadata?.happyCliVersion
    const newerOnDisk = cliBinaryUpdatedOnDisk(machine.metadata)
    const supervised = machine.metadata?.supervisedRestart === true
    const canUpgradeOta = !newerOnDisk && canUpgradeRunnerOverWire(machine.metadata?.capabilities)
    const canRestart = newerOnDisk && supervised
    const restartTitle = !newerOnDisk
        ? t('runner.skew.banner.restartNeedsNewerBinary')
        : !supervised
            ? t('runner.skew.banner.restartNeedsSupervisor')
            : undefined
    return (
        <li
            className="rounded border border-amber-400/60 bg-amber-100/40 p-2 dark:bg-amber-900/40"
            data-testid={`runner-version-skew-banner-${machine.id}`}
        >
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 text-xs text-amber-950 dark:text-amber-50">
                    <span className="font-medium">{host}</span>
                    {version ? ` · CLI ${version}` : null}
                    {upgrade.text ? (
                        <span role="status" className="ml-1" data-testid="runner-version-skew-upgrade-pending">{upgrade.text}</span>
                    ) : newerOnDisk ? (
                        <span className="ml-1 text-amber-800 dark:text-amber-200">
                            {t('runner.skew.banner.binaryUpdatedHint')}
                        </span>
                    ) : (
                        <span className="ml-1 text-amber-800 dark:text-amber-200">
                            {t('runner.skew.banner.upgradeCliFirst')}
                        </span>
                    )}
                </div>
                {canUpgradeOta ? (
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                        <RunnerUpgradeModeSelect
                            value={upgradeMode}
                            onChange={setUpgradeMode}
                            disabled={upgrade.blocked || restartBusy}
                            testId={`runner-version-skew-upgrade-mode-${machine.id}`}
                        />
                        <button
                            type="button"
                            data-testid={`runner-version-skew-upgrade-${machine.id}`}
                            disabled={upgrade.blocked || restartBusy}
                            onClick={() => {
                                haptic.impact('medium')
                                clearError()
                                void upgrade.start(undefined, upgradeMode)
                            }}
                            className="shrink-0 rounded bg-amber-900 px-2 py-1 text-xs font-medium text-amber-50 disabled:opacity-50 dark:bg-amber-100 dark:text-amber-950"
                        >
                            {upgrade.blocked && !upgrade.verify
                                ? t('settings.machines.upgradingRunner')
                                : t('settings.machines.upgradeRunner')}
                        </button>
                    </div>
                ) : !canUpgradeRunnerOverWire(machine.metadata?.capabilities) && attended ? (
                    <div className="flex min-w-0 flex-wrap items-center gap-2" data-testid={`runner-version-skew-attended-${machine.id}`}>
                        <code className="break-all rounded bg-amber-950/10 px-1.5 py-0.5 font-mono text-[11px] text-amber-950 dark:bg-amber-50/10 dark:text-amber-50">
                            {attended.command}
                        </code>
                        <CopyAttendedCommand command={attended.command} />
                    </div>
                ) : (
                    <button
                        type="button"
                        data-testid={`runner-version-skew-restart-${machine.id}`}
                        disabled={!canRestart || restartBusy || upgrade.blocked}
                        title={restartTitle}
                        onClick={() => void onRestart(machine)}
                        className="shrink-0 rounded bg-amber-900 px-2 py-1 text-xs font-medium text-amber-50 disabled:opacity-50 dark:bg-amber-100 dark:text-amber-950"
                    >
                        {restartBusy
                            ? t('runner.skew.banner.restarting')
                            : canRestart
                                ? t('runner.skew.banner.restart')
                                : t('runner.skew.banner.restartUnavailable')}
                    </button>
                )}
            </div>
        </li>
    )
}
