import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { MACHINE_DISPLAY_NAME_MAX_LENGTH } from '@berry/protocol'
import type { AgentModelConfigMachineStatus } from '@berry/protocol/agentModelConfig'
import type { ApiClient } from '@/api/client'
import type { Machine } from '@/types/api'
import { useAppContext } from '@/lib/app-context'
import { useTranslation } from '@/lib/use-translation'
import { useMachines } from '@/hooks/queries/useMachines'
import { useSessions } from '@/hooks/queries/useSessions'
import { getMachineTitle } from '@/hooks/useMachineLabels'
import { useSessionRestartAll } from '@/hooks/useSessionRestartAll'
import { queryKeys } from '@/lib/query-keys'
import { getSessionTitle } from '@/lib/sessionTitle'
import { stateLabel } from '@/components/settings/agentModelConfigLabels'
import { getNamespaceFromToken } from '@/components/settings/SettingsNav'
import { RestartSessionsDialog } from '@/components/settings/RestartSessionsDialog'
import { Button } from '@/components/ui/button'
import { RefreshIcon } from '@/components/icons'
import { SettingsPageContent, SettingsRow, SettingsSection } from '@/components/settings/SettingsPrimitives'

/** Read-only: how far this machine is with the hub's model configuration; leads to the page that manages it. */
function ModelConfigBadge(props: { status: AgentModelConfigMachineStatus }) {
    const { t } = useTranslation()
    const navigate = useNavigate()
    return (
        <button
            type="button"
            onClick={() => navigate({ to: '/settings/models' })}
            className="mt-0.5 block max-w-full truncate text-left text-xs text-[var(--app-hint)] hover:text-[var(--app-link)]"
        >
            {t('settings.models.badge', { state: stateLabel(t, props.status.state) })}
        </button>
    )
}

function MachineRow(props: {
    api: ApiClient | null
    machine: Machine
    modelConfig?: AgentModelConfigMachineStatus
    /** How many of this machine's sessions are running: the number "restart this machine's sessions" takes. */
    onlineCount: number
    onRestart?: () => void
    /** A restart of many is under way: the row's button is here, but not for pressing. */
    restartDisabled?: boolean
    canUpgradeRunner?: boolean
}) {
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const [editing, setEditing] = useState(false)
    const [draft, setDraft] = useState('')
    const [error, setError] = useState<string | null>(null)
    const [upgradeNotice, setUpgradeNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
    const savingRef = useRef(false)

    const label = getMachineTitle(props.machine)
    const host = props.machine.metadata?.host
    const platform = props.machine.metadata?.platform
    const subtitle = [host, platform].filter(Boolean).join(' · ')
    const cliVersion = props.machine.metadata?.happyCliVersion

    const upgradeMutation = useMutation({
        mutationFn: async () => {
            if (!props.api) throw new Error('API unavailable')
            return await props.api.upgradeMachineRunner(props.machine.id)
        },
        onMutate: () => setUpgradeNotice(null),
        onSuccess: (result) => {
            setUpgradeNotice({ tone: 'ok', text: result.message })
            void queryClient.invalidateQueries({ queryKey: queryKeys.machines })
        },
        onError: (err) => {
            setUpgradeNotice({
                tone: 'error',
                text: err instanceof Error && err.message ? err.message : t('settings.machines.upgradeRunnerFailed'),
            })
        },
    })

    const renameMutation = useMutation({
        mutationFn: async (displayName: string) => {
            if (!props.api) {
                throw new Error('API unavailable')
            }
            await props.api.renameMachine(props.machine.id, displayName)
        },
        onSuccess: () => {
            setEditing(false)
            setError(null)
            void queryClient.invalidateQueries({ queryKey: queryKeys.machines })
        },
        onError: () => setError(t('settings.machines.error')),
    })

    function startEditing() {
        setDraft(props.machine.metadata?.displayName ?? '')
        setError(null)
        setEditing(true)
    }

    function save() {
        // Disabling the focused input on submit forces a blur, so `save` is
        // reached twice for a single Enter. A ref (not `isPending`, which is a
        // render-timing-dependent closure value) keeps that to one request.
        if (savingRef.current) {
            return
        }
        const next = draft.trim()
        if (next === (props.machine.metadata?.displayName ?? '')) {
            setEditing(false)
            return
        }
        savingRef.current = true
        renameMutation.mutate(next, {
            onSettled: () => {
                savingRef.current = false
            },
        })
    }

    // The button names this machine: "Restart this machine's sessions" is the same label on every row, and a screen
    // reader listing them has nothing to tell one from another (WCAG 2.4.6 / 2.5.3). Naming one falls back to the
    // other when the machine is not fully known.
    const restartLabel = t('settings.machines.restartAll.machineButtonFor', { name: label })

    return (
        <div className="px-3 py-3">
            <div className="flex min-h-9 items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                    {editing ? (
                        <input
                            autoFocus
                            value={draft}
                            maxLength={MACHINE_DISPLAY_NAME_MAX_LENGTH}
                            disabled={renameMutation.isPending}
                            placeholder={host ?? t('settings.machines.namePlaceholder')}
                            aria-label={t('settings.machines.rename', { name: label })}
                            onChange={(event) => setDraft(event.target.value)}
                            onBlur={save}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter') {
                                    event.preventDefault()
                                    save()
                                } else if (event.key === 'Escape') {
                                    event.preventDefault()
                                    setEditing(false)
                                    setError(null)
                                }
                            }}
                            className="w-full rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-2 py-1 text-sm text-[var(--app-fg)] outline-none focus:border-[var(--app-link)] disabled:opacity-60"
                        />
                    ) : (
                        <button
                            type="button"
                            onClick={startEditing}
                            aria-label={t('settings.machines.rename', { name: label })}
                            className="block w-full truncate text-left text-sm font-medium text-[var(--app-fg)] hover:text-[var(--app-link)]"
                        >
                            {label}
                        </button>
                    )}
                    {subtitle ? (
                        <div className="mt-0.5 truncate text-xs leading-snug text-[var(--app-hint)]">{subtitle}</div>
                    ) : null}
                    {props.modelConfig ? <ModelConfigBadge status={props.modelConfig} /> : null}
                </div>
                {/* One machine's sessions only: the same dialog, asked about this machine. The button is here whatever
                    the run is doing and says so with `disabled` — a button that vanishes moves the row and takes the
                    focus with it, while the same action at the top of the page is only disabled (2026-12-11 audit). */}
                <div className="flex shrink-0 items-center gap-2">
                    {props.canUpgradeRunner ? (
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={upgradeMutation.isPending}
                            aria-label={`${t('settings.machines.upgradeRunner')}: ${label}`}
                            onClick={() => upgradeMutation.mutate()}
                        >
                            {upgradeMutation.isPending
                                ? t('settings.machines.upgradingRunner')
                                : `${t('settings.machines.upgradeRunner')}${cliVersion ? ` (${cliVersion})` : ''}`}
                        </Button>
                    ) : null}
                    {props.onRestart && props.onlineCount > 0 ? (
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={props.restartDisabled}
                            aria-disabled={props.restartDisabled || undefined}
                            aria-label={restartLabel}
                            onClick={props.onRestart}
                        >
                            {/* Narrow screens: the Russian label alone is 29 characters and eats the row, so the phone
                                gets the glyph and the name stays in `aria-label`. */}
                            <RefreshIcon className="h-4 w-4 sm:hidden" />
                            <span className="hidden sm:inline">{t('settings.machines.restartAll.machineButton')}</span>
                        </Button>
                    ) : null}
                </div>
            </div>
            {upgradeNotice ? (
                <div
                    role={upgradeNotice.tone === 'error' ? 'alert' : 'status'}
                    className={upgradeNotice.tone === 'error'
                        ? 'mt-1 text-xs text-red-600 dark:text-red-400'
                        : 'mt-1 text-xs text-[var(--app-hint)]'}
                >
                    {upgradeNotice.text}
                </div>
            ) : null}
            {error ? <div role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">{error}</div> : null}
        </div>
    )
}

export default function SettingsMachinesPage() {
    const { t, locale } = useTranslation()
    const { api, token } = useAppContext()
    const { machines } = useMachines(api, true)
    // The same list the session list holds: the online ones are what a restart of everything takes.
    const { sessions } = useSessions(api)
    const restart = useSessionRestartAll(api)
    // What the dialog names as about to restart: this ask's sessions only, not the whole list's.
    const [restartScope, setRestartScope] = useState<{ machineIds?: string[] } | null>(null)
    const batchButtonRef = useRef<HTMLButtonElement | null>(null)
    // The hub's model configuration is the owner's to see; anyone else gets no badge and no request.
    const isOwner = getNamespaceFromToken(token ?? '') === 'default'
    const modelConfig = useQuery({
        queryKey: queryKeys.agentModelConfig,
        queryFn: async ({ signal }) => {
            if (!api) throw new Error('API unavailable')
            return await api.getAgentModelConfig({ signal })
        },
        enabled: Boolean(api) && isOwner,
        retry: false,
    })

    const online = sessions.filter((session) => session.active)
    const onlineOf = (machineId: string) => online.filter((session) => session.metadata?.machineId === machineId).length
    const scopedCount = restartScope?.machineIds
        ? restartScope.machineIds.reduce((count, machineId) => count + onlineOf(machineId), 0)
        : online.length
    // A run or a confirm is the page's: a second ask would be refused (or, worse, taken as the first one's).
    const restartBusy = restart.stage !== 'idle'

    // Neither dialog has a `DialogTrigger`, so Radix hands focus back to the page body when one closes: put it on the
    // button that opened it (2026-12-11 audit). Only after a dialog was open — on the first render there is nothing to
    // give focus back from, and taking it on page load would move the reader away from the top of the page.
    const hadDialogRef = useRef(false)
    useEffect(() => {
        if (restart.stage !== 'idle') {
            hadDialogRef.current = true
            return
        }
        if (!hadDialogRef.current) return
        hadDialogRef.current = false
        batchButtonRef.current?.focus()
    }, [restart.stage])

    function askRestart(scope: { machineIds?: string[] }) {
        setRestartScope(scope)
        restart.ask(scope)
    }

    return (
        <SettingsPageContent description={t('settings.machines.description')}>
            {/* The header's line says what the button would take, so the confirm is not the first place the count
                appears. Plain text: a count that changes with every session patch is not a status to announce — it
                interrupted the page once per refresh (2026-12-11 audit). */}
            {isOwner ? (
                <SettingsSection>
                    <SettingsRow
                        label={t(
                            online.length === 1
                                ? 'settings.machines.restartAll.onlineCount.one'
                                : 'settings.machines.restartAll.onlineCount.other',
                            { count: new Intl.NumberFormat(locale).format(online.length) }
                        )}
                        trailing={
                            <Button
                                ref={batchButtonRef}
                                type="button"
                                variant="outline"
                                disabled={online.length === 0 || restartBusy}
                                onClick={() => askRestart({})}
                            >
                                {t('settings.machines.restartAll.button')}
                            </Button>
                        }
                    />
                </SettingsSection>
            ) : null}
            <SettingsSection title={t('settings.machines.section')}>
                {machines.length === 0 ? (
                    <div className="px-3 py-3 text-sm text-[var(--app-hint)]">{t('settings.machines.empty')}</div>
                ) : (
                    machines.map((machine) => (
                        <MachineRow
                            key={machine.id}
                            api={api}
                            machine={machine}
                            modelConfig={modelConfig.data?.machines.find((status) => status.machineId === machine.id)}
                            onlineCount={onlineOf(machine.id)}
                            restartDisabled={restartBusy}
                            onRestart={isOwner ? () => askRestart({ machineIds: [machine.id] }) : undefined}
                            canUpgradeRunner={Boolean(
                                isOwner
                                && machine.active
                                && machine.metadata?.capabilities?.includes('upgrade-runner')
                            )}
                        />
                    ))
                )}
            </SettingsSection>
            <RestartSessionsDialog
                restart={restart}
                onlineCount={scopedCount}
                machineName={(machineId) => {
                    const machine = machines.find((candidate) => candidate.id === machineId)
                    return machine ? getMachineTitle(machine) : undefined
                }}
                // The same name the session list and the session's own page show it under. A path's last segment or an
                // id prefix was a third name for the same session (2026-12-11 audit).
                sessionName={(sessionId) => {
                    const session = sessions.find((candidate) => candidate.id === sessionId)
                    return session ? getSessionTitle(session) : undefined
                }}
            />
        </SettingsPageContent>
    )
}
