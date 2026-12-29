import { SelectControl } from '@/components/ui/select-control'
import { useTranslation } from '@/lib/use-translation'

export type RunnerUpgradeMode = 'idle' | 'forced' | 'resume' | 'stalled'

/**
 * How an upgrade takes a busy machine over:
 * - `stalled` (default): stop only the turns nobody is driving — silent for
 *   minutes, not waiting on the person — and send their prompts again once
 *   the runner is on the new build; a turn that is answering keeps running;
 * - `resume`: stop everything that is running, update, and send the cut
 *   turns' prompts again once the runner is on the new build;
 * - `idle`: wait until nothing is running;
 * - `forced`: stop what is running and update without replaying those turns.
 */
export function RunnerUpgradeModeSelect(props: {
    value: RunnerUpgradeMode
    onChange: (mode: RunnerUpgradeMode) => void
    disabled?: boolean
    testId?: string
}) {
    const { t } = useTranslation()
    return (
        <SelectControl
            aria-label={t('settings.machines.upgradeMode.label')}
            data-testid={props.testId}
            value={props.value}
            disabled={props.disabled}
            containerClassName="inline-block w-auto shrink-0"
            className="w-auto rounded border border-[var(--app-divider)] bg-[var(--app-bg)] py-1 pl-2 pr-7 text-xs text-[var(--app-fg)] disabled:opacity-50"
            onChange={event => props.onChange(event.target.value as RunnerUpgradeMode)}
        >
            <option value="resume">{t('settings.machines.upgradeMode.resume')}</option>
            <option value="stalled">{t('settings.machines.upgradeMode.stalled')}</option>
            <option value="idle">{t('settings.machines.upgradeMode.idle')}</option>
            <option value="forced">{t('settings.machines.upgradeMode.forced')}</option>
        </SelectControl>
    )
}
