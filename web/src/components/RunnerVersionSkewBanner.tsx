import { useCallback, useEffect, useState } from 'react'
import { isMachineCapabilitySkewed, cliBinaryUpdatedOnDisk } from '@/lib/protocolLite'
import type { Machine } from '@/types/api'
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
    const [minimized, setMinimized] = useState(() => isRunnerSkewMinimized())
    const [dismissed, setDismissed] = useState(() => isRunnerSkewTempDismissed())
    const [restartingId, setRestartingId] = useState<string | null>(null)
    const [upgradingId, setUpgradingId] = useState<string | null>(null)
    const [restartError, setRestartError] = useState<string | null>(null)
    // The runner answered an upgrade with `phase: 'pending'` / `'installed'`: the build is in
    // place but the sessions on it are not verified, and neither is a completed upgrade
    // (RFC 002 §5). A notice, amber like the banner — not an error, not a success line.
    const [upgradePending, setUpgradePending] = useState<string | null>(null)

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

    const onUpgrade = useCallback(async (machine: Machine) => {
        if (!api) {
            return
        }
        haptic.impact('medium')
        setRestartError(null)
        setUpgradePending(null)
        setUpgradingId(machine.id)
        try {
            const res = await api.upgradeMachineRunner(machine.id)
            if (res.status === 'error') {
                setRestartError(res.message)
            } else if (res.phase === 'pending' || res.phase === 'installed') {
                // "Installed, verification pending": said as that, so the banner does not read as
                // an upgrade that is done (不误报升级完成). An older runner answers no `phase`.
                setUpgradePending(t('settings.machines.upgradeRunnerPending', { message: res.message }))
            }
        } catch (error) {
            setRestartError(error instanceof Error ? error.message : t('settings.machines.upgradeRunnerFailed'))
        } finally {
            setUpgradingId(null)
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
                {skewed.map((machine) => {
                    const host = machineDisplayHost(machine)
                    const version = machine.metadata?.happyCliVersion
                    const newerOnDisk = cliBinaryUpdatedOnDisk(machine.metadata)
                    const supervised = machine.metadata?.supervisedRestart === true
                    const canUpgradeOta = !newerOnDisk && machine.metadata?.capabilities?.includes('upgrade-runner') === true
                    const canRestart = newerOnDisk && supervised
                    const restartBusy = restartingId === machine.id
                    const upgradeBusy = upgradingId === machine.id
                    const restartTitle = !newerOnDisk
                        ? t('runner.skew.banner.restartNeedsNewerBinary')
                        : !supervised
                            ? t('runner.skew.banner.restartNeedsSupervisor')
                            : undefined
                    return (
                        <li
                            key={machine.id}
                            className="rounded border border-amber-400/60 bg-amber-100/40 p-2 dark:bg-amber-900/40"
                            data-testid={`runner-version-skew-banner-${machine.id}`}
                        >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="min-w-0 text-xs text-amber-950 dark:text-amber-50">
                                    <span className="font-medium">{host}</span>
                                    {version ? ` · CLI ${version}` : null}
                                    {newerOnDisk ? (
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
                                    <button
                                        type="button"
                                        data-testid={`runner-version-skew-upgrade-${machine.id}`}
                                        disabled={upgradeBusy || restartBusy}
                                        onClick={() => void onUpgrade(machine)}
                                        className="shrink-0 rounded bg-amber-900 px-2 py-1 text-xs font-medium text-amber-50 disabled:opacity-50 dark:bg-amber-100 dark:text-amber-950"
                                    >
                                        {upgradeBusy
                                            ? t('settings.machines.upgradingRunner')
                                            : t('settings.machines.upgradeRunner')}
                                    </button>
                                ) : (
                                    <button
                                        type="button"
                                        data-testid={`runner-version-skew-restart-${machine.id}`}
                                        disabled={!canRestart || restartBusy}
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
                })}
            </ul>

            {upgradePending ? (
                <p
                    className="mt-2 text-xs font-medium text-amber-900 dark:text-amber-100"
                    data-testid="runner-version-skew-upgrade-pending"
                >
                    {upgradePending}
                </p>
            ) : null}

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
