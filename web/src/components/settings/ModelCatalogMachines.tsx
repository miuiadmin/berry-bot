import type { ModelCatalogMachineStatus } from '@berry/protocol/modelCatalog'
import { formatCallTime } from '@/components/settings/ModelCatalogCalls'
import { HOLDER_OFFLINE_CLASS, HOLDER_ONLINE_CLASS } from '@/components/settings/ModelCatalogGatewayCard'
import { useTranslation } from '@/lib/use-translation'

type Translate = (key: string, params?: Record<string, string | number>) => string

/** A line under a machine's name, in the muted color of what it does with each agent. */
const AGENT_LINE_CLASS = 'text-[var(--app-hint)]'

type MachineAgent = 'claude' | 'dsh'
const AGENTS: readonly MachineAgent[] = ['claude', 'dsh']

/** Why a read of a machine failed, as the hub codes it. A code that is not here is shown as it is. */
const READ_ERROR_CODES = ['timeout', 'runner-not-connected', 'bad-answer', 'runner-error', 'busy', 'not-capable'] as const

/** The hub's code of a failed read in words; a code the page has no words for is shown as the code. */
export function readErrorWords(t: Translate, code: string): string {
    return (READ_ERROR_CODES as readonly string[]).includes(code) ? t(`modelCatalog.machine.readError.${code}`) : code
}

/** What a machine does with an agent, in words; the hub's own note follows when it gave one. */
export function agentStatusLine(t: Translate, agent: MachineAgent, status: ModelCatalogMachineStatus[MachineAgent]): string {
    const note = status.note ? ` — ${status.note}` : ''
    return `${t(`settings.models.flavor.${agent}`)} · ${t(`modelCatalog.machine.agentStatus.${status.status}`)}${note}`
}

/** Every machine that is not simply up to date, by name; empty when they all are. One the hub no longer knows waits for nothing. */
export function machinesNotReady(machines: readonly ModelCatalogMachineStatus[]): string[] {
    return machines
        .filter((machine) => !machine.gone && (!machine.online || !machine.capable || machine.collectedAt === null))
        .map((machine) => machine.name)
}

export type MachineAction = { machineId: string; kind: 'recollect' | 'probe' }

/**
 * One row per machine: whether it is online, whether it can relay (two
 * things: the list is read from the machine, its sessions call through the
 * hub's entry on its runner's relay line), what it does with each agent, when
 * its last read failed and why, and the two ways to ask it again. A machine
 * the hub no longer knows is set apart and cannot be asked; it, or one that is
 * away, can be forgotten — until it is back.
 */
export function ModelCatalogMachines(props: {
    machines: readonly ModelCatalogMachineStatus[]
    busy: MachineAction | null
    error: { machineId: string; message: string } | null
    /** Something said under the row that is not a failure (the machine's runner is not back yet). */
    note?: { machineId: string; message: string } | null
    onRecollect: (machineId: string) => void
    onProbe: (machineId: string) => void
    /** Forgets a machine the hub no longer knows, or one that is away; absent hides the action. */
    onForget?: (machineId: string) => void
}) {
    const { t } = useTranslation()

    return (
        <section>
            <h2 className="mb-2 text-base font-semibold text-[var(--app-fg)]">{t('modelCatalog.machine.section')}</h2>
            <div className="divide-y divide-[var(--app-divider)] overflow-hidden rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] shadow-sm">
                {props.machines.length === 0 ? (
                    <div className="px-3 py-3 text-sm text-[var(--app-hint)]">{t('modelCatalog.machine.none')}</div>
                ) : props.machines.map((machine) => {
                    const busy = props.busy?.machineId === machine.machineId ? props.busy.kind : null
                    const canAsk = machine.online && machine.capable && !machine.gone
                    const BUTTON_CLASS = 'rounded-lg border border-[var(--app-border)] px-3 py-1.5 text-sm font-medium text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] disabled:opacity-50'
                    return (
                        <div key={machine.machineId} className="px-3 py-3">
                            <div className="flex items-start justify-between gap-3">
                                <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                        <span className="text-sm font-medium text-[var(--app-fg)]">{machine.name}</span>
                                        {/* The dot says online the way the machine list does; grey when away. */}
                                        <span
                                            aria-hidden="true"
                                            className={`inline-block h-2 w-2 shrink-0 rounded-full ${machine.online ? 'bg-emerald-500' : 'bg-[var(--app-border)]'}`}
                                        />
                                        <span className={`text-xs ${machine.online ? 'text-emerald-700 dark:text-emerald-400' : 'text-[var(--app-hint)]'}`}>
                                            {t(machine.online ? 'modelCatalog.machineStatus.online' : 'modelCatalog.machineStatus.offline')}
                                        </span>
                                        {machine.gone ? (
                                            <span className={HOLDER_OFFLINE_CLASS}>{t('modelCatalog.machine.gone')}</span>
                                        ) : (
                                            // The chip reads like the key holders' chips: green when its relay line is up, grey otherwise.
                                            <span className={machine.relayConnected ? HOLDER_ONLINE_CLASS : HOLDER_OFFLINE_CLASS}>
                                                {t(machine.relayConnected ? 'modelCatalog.machine.relayConnected' : 'modelCatalog.machine.relayDisconnected')}
                                            </span>
                                        )}
                                    </div>
                                    {machine.lastReadError ? (
                                        <div role="status" className={`mt-1 text-xs leading-snug ${machine.online ? 'text-red-700 dark:text-red-400' : 'text-[var(--app-hint)]'}`}>
                                            {t('modelCatalog.machine.lastReadFailed', { at: formatCallTime(machine.lastReadError.at), reason: readErrorWords(t, machine.lastReadError.code) })}
                                        </div>
                                    ) : null}
                                    {AGENTS.map((agent) => (
                                        <div key={agent} className="mt-1 text-xs leading-snug text-[var(--app-hint)]">
                                            {agentStatusLine(t, agent, machine[agent])}
                                        </div>
                                    ))}
                                </div>
                                <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                                    {/* A machine the hub no longer knows cannot be asked; the two ways stay, disabled, and saying so is the third. */}
                                    <button
                                        type="button"
                                        disabled={!canAsk || busy !== null}
                                        onClick={() => props.onRecollect(machine.machineId)}
                                        className={BUTTON_CLASS}
                                    >
                                        {busy === 'recollect' ? t('modelCatalog.machine.recollecting') : t('modelCatalog.machine.recollect')}
                                    </button>
                                    <button
                                        type="button"
                                        disabled={!canAsk || busy !== null}
                                        onClick={() => props.onProbe(machine.machineId)}
                                        className={BUTTON_CLASS}
                                    >
                                        {busy === 'probe' ? t('modelCatalog.machine.probing') : t('modelCatalog.machine.probe')}
                                    </button>
                                    {/* A machine the hub no longer knows, or one that is away and not wanted in the list: forgotten until it is back. */}
                                    {(machine.gone || !machine.online) && props.onForget ? (
                                        <button
                                            type="button"
                                            disabled={busy !== null}
                                            onClick={() => props.onForget?.(machine.machineId)}
                                            className={BUTTON_CLASS}
                                        >
                                            {t('modelCatalog.machine.forget')}
                                        </button>
                                    ) : null}
                                </div>
                            </div>
                            {props.error?.machineId === machine.machineId ? (
                                <div role="alert" className="mt-2 text-xs leading-snug text-red-600 dark:text-red-400">{props.error.message}</div>
                            ) : null}
                            {props.note?.machineId === machine.machineId ? (
                                // Not a failure: said as a note, and the row keeps what it said of the machine and its gateways.
                                <div role="status" className={`mt-2 text-xs leading-snug ${AGENT_LINE_CLASS}`}>{props.note.message}</div>
                            ) : null}
                        </div>
                    )
                })}
            </div>
        </section>
    )
}
