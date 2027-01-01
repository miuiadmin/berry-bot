import { useEffect, useMemo, useState } from 'react'
import type { ModelCatalogMachineStatus, ModelCatalogModel, ModelCatalogSourceView, ModelCatalogStatusResponse } from '@berry/protocol/modelCatalog'
import { useAppContext } from '@/lib/app-context'
import { useTranslation } from '@/lib/use-translation'
import { apiErrorMessage } from '@/api/client'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { ModelCatalogCalls } from '@/components/settings/ModelCatalogCalls'
import { ModelCatalogList } from '@/components/settings/ModelCatalogList'
import { ModelCatalogAddModelRow, ModelCatalogGatewayCard } from '@/components/settings/ModelCatalogGatewayCard'
import { MachineAction, machinesNotReady, ModelCatalogMachines } from '@/components/settings/ModelCatalogMachines'
import { SettingsPageContent, SettingsSection } from '@/components/settings/SettingsPrimitives'
import { useModelCatalog, useModelCatalogMutations } from '@/hooks/queries/useModelCatalog'
import { catalogLoadErrorMessage, machineActionOutcome, machineLastTriedAt } from '@/lib/modelCatalogLabels'
import type { en } from '@/lib/locales'

const HINT_CLASS = 'text-[var(--app-hint)]'
const ERROR_CLASS = 'text-red-600 dark:text-red-400'

/** Each way the hub's model list can be broken. */
type BrokenValue = NonNullable<ModelCatalogStatusResponse['broken']>

/**
 * The page's words for each way: its own keys, one pair per value, which the
 * English dictionary has. A value the hub adds stops the type check until it
 * has its words.
 */
const BROKEN_WORDS: {
    [K in BrokenValue]: {
        title: `settings.models.broken.${K}.title` & keyof typeof en
        body: `settings.models.broken.${K}.body` & keyof typeof en
    }
} = {
    'migration-failed': { title: 'settings.models.broken.migration-failed.title', body: 'settings.models.broken.migration-failed.body' },
    'unreadable-not-set-aside': { title: 'settings.models.broken.unreadable-not-set-aside.title', body: 'settings.models.broken.unreadable-not-set-aside.body' },
}

/** What the hub's status comes to for the page, in the order the page says it. */
export type CatalogState =
    | { kind: 'broken'; why: BrokenValue }
    | { kind: 'unreadable' }
    | { kind: 'list' }
    | { kind: 'off' }
    | { kind: 'empty' }
    | { kind: 'unknown' }

/**
 * What the hub's status comes to. Broken is said first: until it is repaired
 * the list is neither read nor changed. A list of the wrong shape comes next,
 * with the way to confirm it was set aside. With no list, the list is off (the
 * owner switched it off) or nothing was read yet — unless the hub could not
 * read its settings to say which (`disabled` is null): then nothing is claimed.
 */
export function catalogState(status: ModelCatalogStatusResponse | null | undefined): CatalogState | null {
    if (!status) return null
    if (status.broken) return { kind: 'broken', why: status.broken }
    if (status.unreadable) return { kind: 'unreadable' }
    if (status.catalog) return { kind: 'list' }
    if (status.disabled === true) return { kind: 'off' }
    if (status.disabled === false) return { kind: 'empty' }
    return { kind: 'unknown' }
}

/** What the page is about to delete, once the owner says so. */
type DeleteTarget =
    | { kind: 'source'; source: ModelCatalogSourceView }
    | { kind: 'model'; model: ModelCatalogModel }

/** The one line at the top: how many gateways, how many models are ticked, whether the machines follow. */
function statusLine(
    t: (key: string, params?: Record<string, string | number>) => string,
    list: (names: readonly string[]) => string,
    status: ModelCatalogStatusResponse
): string | null {
    const catalog = status.catalog
    // Until the first machine has been read there is nothing to count; the card below says what is going on.
    if (!catalog) return null
    const gateways = catalog.sources.length
    const shown = catalog.models.filter((model) => model.shownInPicker).length
    const gatewayPart = t(gateways === 1 ? 'settings.models.status.gatewayCount.one' : 'settings.models.status.gatewayCount.other', { count: gateways })
    const modelPart = t(shown === 1 ? 'settings.models.status.modelCount.one' : 'settings.models.status.modelCount.other', { count: shown })
    let machinePart: string
    if (status.machines.length === 0) {
        machinePart = t('settings.models.status.noMachines')
    } else {
        const waiting = machinesNotReady(status.machines)
        machinePart = waiting.length === 0
            ? t('settings.models.status.machinesSynced')
            : t('settings.models.status.machinesWaiting', { machines: list(waiting) })
    }
    return `${gatewayPart} · ${modelPart} · ${machinePart}`
}

export default function SettingsModelsPage() {
    const { t, locale } = useTranslation()
    const { api } = useAppContext()
    const query = useModelCatalog(api)
    const mutations = useModelCatalogMutations(api)
    const [disableOpen, setDisableOpen] = useState(false)
    const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null)
    // Why the hub refused a deletion, when it did: said under the list, where the thing still is.
    const [deleteError, setDeleteError] = useState<string | null>(null)
    // Why confirming an unreadable list did not reach the hub, when it did not.
    const [acknowledgeError, setAcknowledgeError] = useState<string | null>(null)
    const [machineAction, setMachineAction] = useState<MachineAction | null>(null)
    // Why reading every machine again did not work, when it did not.
    const [readAllError, setReadAllError] = useState<string | null>(null)
    const [machineError, setMachineError] = useState<{ machineId: string; message: string } | null>(null)
    // Said under a machine's row when the hub did not carry out an action of the page and it is not a failure: with
    // the machine's last check as the status had it then, so the note goes once the status shows a later one.
    const [machineNote, setMachineNote] = useState<{ machineId: string; message: string; lastTriedAt: number } | null>(null)
    // Machine names in the sentence of the page's own language ("Host A and Host B" / "主机 A 和主机 B").
    const listNames = useMemo(() => {
        try {
            const format = new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' })
            return (names: readonly string[]) => format.format(names)
        } catch {
            return (names: readonly string[]) => names.join(', ')
        }
    }, [locale])

    const status = query.data ?? null
    const state = catalogState(status)
    const catalog = status?.catalog ?? null
    const machines: readonly ModelCatalogMachineStatus[] = status?.machines ?? []
    const tickPending = mutations.setShown.isPending

    // The note says the machine's runner is "not back yet" and that its gateways are "tried again on their own": once
    // the status shows they were tried since, it is no longer true and goes. A failure's words stay: that attempt did fail.
    useEffect(() => {
        if (!machineNote) return
        const machine = machines.find((candidate) => candidate.machineId === machineNote.machineId)
        if (machine && machineLastTriedAt(machine) !== machineNote.lastTriedAt) setMachineNote(null)
    }, [machines, machineNote])
    const line = status ? statusLine(t, listNames, status) : null

    function runMachineAction(action: MachineAction) {
        setMachineAction(action)
        setMachineError(null)
        setMachineNote(null)
        const call = action.kind === 'recollect' ? mutations.recollect : mutations.probe
        call.mutateAsync(action.machineId).catch((error: unknown) => {
            // A refusal that is not a failure (the machine's runner is not back yet) is a note under the row; the rest an error.
            const outcome = machineActionOutcome(t, error, t('modelCatalog.machine.actionFailed'))
            if (outcome.kind === 'note') {
                const machine = machines.find((candidate) => candidate.machineId === action.machineId)
                setMachineNote({ machineId: action.machineId, message: outcome.message, lastTriedAt: machine ? machineLastTriedAt(machine) : -1 })
            }
            else setMachineError({ machineId: action.machineId, message: outcome.message })
        }).finally(() => {
            setMachineAction((current) => (current === action ? null : current))
        })
    }

    const machinesSection = (
        <ModelCatalogMachines
            machines={machines}
            busy={machineAction}
            error={machineError}
            note={machineNote}
            onRecollect={(machineId) => runMachineAction({ machineId, kind: 'recollect' })}
            onProbe={(machineId) => runMachineAction({ machineId, kind: 'probe' })}
            onForget={(machineId) => {
                setMachineError(null)
                mutations.removeMachine.mutateAsync(machineId).catch((error: unknown) => {
                    setMachineError({ machineId, message: apiErrorMessage(error, t('modelCatalog.machine.actionFailed')) })
                })
            }}
        />
    )

    return (
        <SettingsPageContent description={t('settings.models.description')}>
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div role="status" className={`min-w-0 text-sm leading-snug ${HINT_CLASS}`}>
                    {line}
                </div>
                {/* The list is what the machines have: read them all again, here and now. */}
                {catalog ? (
                    <button
                        type="button"
                        disabled={mutations.recollectAll.isPending || machineAction !== null || query.isFetching}
                        onClick={() => {
                            setReadAllError(null)
                            mutations.recollectAll.mutateAsync().catch((error: unknown) => {
                                setReadAllError(apiErrorMessage(error, t('modelCatalog.readAllError')))
                            })
                        }}
                        className="shrink-0 rounded-lg border border-[var(--app-border)] px-3 py-1.5 text-sm font-medium text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] disabled:opacity-50"
                    >
                        {t(mutations.recollectAll.isPending ? 'modelCatalog.recollectingAll' : 'modelCatalog.recollectAll')}
                    </button>
                ) : null}
            </div>
            {readAllError ? (
                <div role="alert" className={`text-sm leading-snug ${ERROR_CLASS}`}>{readAllError}</div>
            ) : null}

            {query.isLoading ? (
                <SettingsSection>
                    <div className={`px-3 py-3 text-sm ${HINT_CLASS}`}>{t('modelCatalog.loading')}</div>
                </SettingsSection>
            ) : null}

            {query.error ? (
                <SettingsSection>
                    <div role="alert" className="px-3 py-3 text-sm text-red-600 dark:text-red-400">{catalogLoadErrorMessage(t, query.error)}</div>
                    <div className="flex justify-end px-3 pb-3">
                        <button
                            type="button"
                            disabled={query.isFetching}
                            onClick={() => void query.refetch()}
                            className="rounded-lg border border-[var(--app-border)] px-3 py-1.5 text-sm font-medium text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] disabled:opacity-50"
                        >
                            {t('button.retry')}
                        </button>
                    </div>
                </SettingsSection>
            ) : null}

            {/* The hub's list is broken, or is not the shape this version reads: said first, and not as "nothing was read yet". */}
            {state?.kind === 'broken' ? (
                <SettingsSection>
                    <div role="alert" className="px-3 py-3">
                        <div className="text-sm font-medium text-red-600 dark:text-red-400">{t(BROKEN_WORDS[state.why].title)}</div>
                        <div className={`mt-1 text-sm leading-snug ${HINT_CLASS}`}>{t(BROKEN_WORDS[state.why].body)}</div>
                    </div>
                </SettingsSection>
            ) : null}

            {/* A list of the wrong shape that was set aside: nothing is written into a new list until the owner confirms. */}
            {state?.kind === 'unreadable' ? (
                <SettingsSection>
                    <div role="alert" className="px-3 py-3">
                        <div className="text-sm font-medium text-[var(--app-fg)]">{t('settings.models.unreadable.title')}</div>
                        <div className={`mt-1 text-sm leading-snug ${HINT_CLASS}`}>{t('settings.models.unreadable.body')}</div>
                        {acknowledgeError ? (
                            <div className={`mt-1 text-sm ${ERROR_CLASS}`}>{acknowledgeError}</div>
                        ) : null}
                        <div className="mt-2 flex justify-end">
                            <button
                                type="button"
                                disabled={mutations.acknowledgeUnreadable.isPending}
                                onClick={() => {
                                    setAcknowledgeError(null)
                                    mutations.acknowledgeUnreadable.mutateAsync().catch((error: unknown) => {
                                        setAcknowledgeError(apiErrorMessage(error, t('modelCatalog.saveError')))
                                    })
                                }}
                                className="rounded-lg border border-[var(--app-border)] px-3 py-1.5 text-sm font-medium text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] disabled:opacity-50"
                            >
                                {t(mutations.acknowledgeUnreadable.isPending ? 'settings.models.unreadable.acknowledging' : 'settings.models.unreadable.acknowledge')}
                            </button>
                        </div>
                    </div>
                </SettingsSection>
            ) : null}

            {/* The hub could not read its settings to say whether the list is off: claimed neither way. */}
            {state?.kind === 'unknown' ? (
                <SettingsSection>
                    <div role="status" className="px-3 py-3">
                        <div className="text-sm font-medium text-[var(--app-fg)]">{t('settings.models.unknown.title')}</div>
                        <div className={`mt-1 text-sm leading-snug ${HINT_CLASS}`}>{t('settings.models.unknown.body')}</div>
                    </div>
                </SettingsSection>
            ) : null}

            {state?.kind === 'off' ? (
                // Switched off by the owner, and it stays off: say so, and where it is switched on again.
                <SettingsSection>
                    <div className="px-3 py-3">
                        <div role="status" className="text-sm font-medium text-[var(--app-fg)]">{t('settings.models.off.title')}</div>
                        <div className={`mt-1 text-sm leading-snug ${HINT_CLASS}`}>{t('settings.models.off.body')}</div>
                    </div>
                </SettingsSection>
            ) : null}

            {state?.kind === 'empty' ? (
                // Nothing read from any machine yet: say that it happens by itself, and what to do if it does not.
                <SettingsSection>
                    <div className="px-3 py-3">
                        <div className="text-sm font-medium text-[var(--app-fg)]">{t('settings.models.empty.title')}</div>
                        <div className={`mt-1 text-sm leading-snug ${HINT_CLASS}`}>{t('settings.models.empty.body')}</div>
                    </div>
                </SettingsSection>
            ) : null}

            {catalog ? (
                <>
                    <ModelCatalogList
                        sources={catalog.sources}
                        models={catalog.models}
                        machines={machines}
                        disabled={tickPending}
                        onToggleModel={(modelId, shownInPicker) => mutations.setShown.mutate({ ids: [modelId], shown: shownInPicker })}
                        onToggleMany={(ids, shownInPicker) => mutations.setShown.mutate({ ids, shown: shownInPicker })}
                        onRenameModel={(modelId, name) => mutations.updateModel.mutateAsync({ modelId, patch: { name } })}
                        onDeleteModel={(model) => setDeleteTarget({ kind: 'model', model })}
                        renderSourceHeaderExtra={(source) => (
                            <ModelCatalogGatewayCard
                                source={source}
                                machines={machines}
                                disabled={mutations.updateSource.isPending || mutations.discover.isPending}
                                discovering={mutations.discover.isPending && mutations.discover.variables === source.id}
                                onChange={(patch) => mutations.updateSource.mutateAsync({ sourceId: source.id, patch })}
                                onDiscover={() => mutations.discover.mutateAsync(source.id)}
                                onSetAddress={(baseUrl) => mutations.setSourceAddress.mutateAsync({ sourceId: source.id, baseUrl })}
                                onDelete={() => setDeleteTarget({ kind: 'source', source })}
                            />
                        )}
                        renderSourceFooter={(source) => (
                            <ModelCatalogAddModelRow
                                sourceName={source.name}
                                disabled={mutations.addModel.isPending}
                                onAdd={(model) => mutations.addModel.mutateAsync({ sourceId: source.id, model })}
                            />
                        )}
                    />
                    {mutations.setShown.isError ? (
                        <div role="alert" className="text-sm text-red-600 dark:text-red-400">
                            {apiErrorMessage(mutations.setShown.error, t('modelCatalog.saveError'))}
                        </div>
                    ) : null}
                    {deleteError ? (
                        <div role="alert" className="text-sm text-red-600 dark:text-red-400">{deleteError}</div>
                    ) : null}

                    {machinesSection}

                    {/* The hub's record of what went through its entry, per machine; it keeps it for a week. */}
                    <ModelCatalogCalls api={api} machines={machines} sources={catalog.sources} />

                    <SettingsSection>
                        <div className="flex items-center justify-between gap-3 px-3 py-3">
                            <div className="min-w-0">
                                <div className="text-sm font-medium text-[var(--app-fg)]">{t('settings.models.disable.title')}</div>
                                <div className={`mt-0.5 text-xs leading-snug ${HINT_CLASS}`}>{t('settings.models.disable.hint')}</div>
                            </div>
                            <button
                                type="button"
                                disabled={mutations.disable.isPending}
                                onClick={() => setDisableOpen(true)}
                                className="shrink-0 rounded-lg bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-600/90 disabled:opacity-50"
                            >
                                {t('settings.models.disable.button')}
                            </button>
                        </div>
                    </SettingsSection>
                </>
            ) : status ? (
                machinesSection
            ) : null}

            {/* One dialog asks before either deletion; the hub's refusal of it is said in the dialog. */}
            <ConfirmDialog
                isOpen={deleteTarget !== null}
                onClose={() => setDeleteTarget(null)}
                title={t(deleteTarget?.kind === 'model' ? 'modelCatalog.deleteModelTitle' : 'modelCatalog.gateway.deleteTitle')}
                description={deleteTarget?.kind === 'model'
                    ? t('modelCatalog.deleteModelBody', { name: deleteTarget.model.name ?? deleteTarget.model.model })
                    : deleteTarget?.kind === 'source'
                        ? t('modelCatalog.gateway.deleteBody', { name: deleteTarget.source.name })
                        : ''}
                confirmLabel={t('modelCatalog.deleteConfirm')}
                confirmingLabel={t('modelCatalog.gateway.deleting')}
                isPending={mutations.deleteSource.isPending || mutations.deleteModel.isPending}
                onConfirm={async () => {
                    setDeleteError(null)
                    if (deleteTarget?.kind === 'source') await mutations.deleteSource.mutateAsync(deleteTarget.source.id)
                    else if (deleteTarget?.kind === 'model') await mutations.deleteModel.mutateAsync(deleteTarget.model.id)
                }}
                onBackgroundError={setDeleteError}
                destructive
            />

            <ConfirmDialog
                isOpen={disableOpen}
                onClose={() => setDisableOpen(false)}
                title={t('settings.models.disable.confirmTitle')}
                description={t('settings.models.disable.confirmBody')}
                confirmLabel={t('settings.models.disable.button')}
                confirmingLabel={t('settings.models.disable.turningOff')}
                isPending={mutations.disable.isPending}
                destructive
                onConfirm={async () => {
                    await mutations.disable.mutateAsync()
                }}
            />
        </SettingsPageContent>
    )
}
