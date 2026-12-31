import { useId, useMemo, useState, type ReactNode } from 'react'
import type {
    ModelCatalogAgent,
    ModelCatalogMachineStatus,
    ModelCatalogModel,
    ModelCatalogSourceView,
} from '@berry/protocol/modelCatalog'
import { useTranslation } from '@/lib/use-translation'
import { catalogChangeErrorMessage, formatChipUnavailableReason } from '@/lib/modelCatalogLabels'
import { ChevronRightIcon } from './SettingsPrimitives'

export type ModelCatalogListProps = {
    sources: readonly ModelCatalogSourceView[]
    models: readonly ModelCatalogModel[]
    machines: readonly ModelCatalogMachineStatus[]
    /** Restrict rows to models usable by this agent (the in-chat dialog). */
    agentFilter?: ModelCatalogAgent
    /** Put this machine's chip first when present. */
    preferredMachineId?: string | null
    onToggleModel: (modelId: string, shownInPicker: boolean) => void
    /** Tick or untick several rows at once; absent hides the group-wide buttons. */
    onToggleMany?: (ids: string[], shownInPicker: boolean) => void
    /** Rename a model (display name); absent hides the rename action. */
    onRenameModel?: (modelId: string, name: string | null) => Promise<unknown> | void
    /** Asks for a model to be deleted (the page confirms); absent hides the action. */
    onDeleteModel?: (model: ModelCatalogModel) => void
    /** Shown between a group's heading and its rows (the gateway card). */
    renderSourceHeaderExtra?: (source: ModelCatalogSourceView) => ReactNode
    /** Shown under a group's rows (adding a model by hand). */
    renderSourceFooter?: (source: ModelCatalogSourceView) => ReactNode
    /** Blocks every row while a write is in flight. */
    disabled?: boolean
    /** Tighter rows for the dialog. */
    compact?: boolean
}

type ChipKind = 'ok' | 'bad' | 'muted'
type Chip = { machineId: string; label: string; kind: ChipKind }

type Translate = (key: string, params?: Record<string, string | number>) => string

/** The agents of a model that are in question: the one the dialog filters to, else all that can use it. */
function agentsOf(model: ModelCatalogModel, agentFilter?: ModelCatalogAgent): readonly ModelCatalogAgent[] {
    return agentFilter ? [agentFilter] : model.agents
}

/**
 * What a machine can do with a model, in a few words. Green when some agent
 * reaches it, red when none does (saying why), grey when there is nothing to
 * say yet: the machine is away, was never asked, runs an old Berry Bot, or keeps
 * its own setup for this agent.
 */
function chipForMachine(
    machine: ModelCatalogMachineStatus,
    model: ModelCatalogModel,
    agentFilter: ModelCatalogAgent | undefined,
    t: Translate
): Chip {
    const name = machine.name
    if (!machine.capable) {
        return { machineId: machine.machineId, label: `${name} · ${t('modelCatalog.machineStatus.old-runner')}`, kind: 'muted' }
    }
    if (!machine.online) {
        return { machineId: machine.machineId, label: `${name} · ${t('modelCatalog.machineStatus.offline')}`, kind: 'muted' }
    }
    const agents = agentsOf(model, agentFilter)
    // An agent the hub does not provision on this machine says so; the others decide.
    // (codex has no machine-side status in older hub answers — absent = neutral.)
    const statusOf = (agent: ModelCatalogAgent) => machine[agent]?.status
    const deciding = agents.filter((agent) => {
        const status = statusOf(agent)
        return status !== 'legacy' && status !== 'unsupported'
    })
    if (deciding.length === 0) {
        const status = statusOf(agents[0] ?? 'claude')
        return {
            machineId: machine.machineId,
            label: `${name} · ${t(status === 'unsupported' ? 'modelCatalog.chip.unsupported' : 'modelCatalog.chip.ownSetup')}`,
            kind: 'muted',
        }
    }
    const reachability = machine.reachability[model.sourceId]
    if (!reachability || reachability.checkedAt === null) {
        return { machineId: machine.machineId, label: `${name} · ${t('modelCatalog.chip.notChecked')}`, kind: 'muted' }
    }
    const results = deciding
        .map((agent) => reachability[agent])
        .filter((result): result is NonNullable<typeof result> => result !== undefined)
    if (results.length === 0) {
        return { machineId: machine.machineId, label: `${name} · ${t('modelCatalog.chip.notChecked')}`, kind: 'muted' }
    }
    if (results.some((result) => result.state === 'reachable')) {
        return { machineId: machine.machineId, label: `${name} ✓`, kind: 'ok' }
    }
    // A pinned source is probed by its pinned machine, not the hub: its
    // skipped result is neutral, not a failure.
    if (results.every((result) => result.state === 'skipped' && result.reasonCode === 'pinned-machine')) {
        return { machineId: machine.machineId, label: `${name} · ${t('modelCatalog.chip.notChecked')}`, kind: 'muted' }
    }
    // A wrong key is the thing to fix first; then a machine that cannot connect.
    const worst = results.find((result) => result.state === 'unauthorized')
        ?? results.find((result) => result.state === 'unreachable')
        ?? results[0]
    return {
        machineId: machine.machineId,
        label: `${name} ✗ ${formatChipUnavailableReason(t, worst?.reasonCode)}`,
        kind: 'bad',
    }
}

const CHIP_CLASS: Record<ChipKind, string> = {
    ok: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
    bad: 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-400',
    muted: 'border-[var(--app-border)] bg-[var(--app-subtle-bg)] text-[var(--app-hint)]',
}

const TEXT_INPUT_CLASS = 'w-full min-w-0 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-2 py-1.5 text-sm text-[var(--app-fg)] outline-none focus:border-[var(--app-link)] disabled:opacity-60'
const SMALL_BUTTON_CLASS = 'shrink-0 whitespace-nowrap rounded-md border border-[var(--app-border)] px-2 py-1 text-xs font-medium text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] disabled:opacity-50'
const SMALL_PRIMARY_BUTTON_CLASS = 'shrink-0 whitespace-nowrap rounded-md bg-[var(--app-button)] px-2 py-1 text-xs font-medium text-[var(--app-button-text)] disabled:opacity-50'

/** A name typed in place of the display name; empty means "show the model id again". */
function ModelNameEditor(props: {
    model: ModelCatalogModel
    disabled: boolean
    onSave: (name: string | null) => Promise<unknown> | void
    onDone: () => void
}) {
    const { t } = useTranslation()
    const [draft, setDraft] = useState(props.model.name ?? '')
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState<string | null>(null)

    async function submit() {
        if (saving) return
        const trimmed = draft.trim()
        const next = trimmed && trimmed !== props.model.model ? trimmed : null
        if (next === (props.model.name ?? null)) {
            props.onDone()
            return
        }
        setSaving(true)
        setError(null)
        try {
            await props.onSave(next)
            props.onDone()
        } catch (err) {
            // The hub's reason when it gave one, as the gateway card beside it says it; never the HTTP status line.
            setError(catalogChangeErrorMessage(t, err, t('modelCatalog.saveError')))
        } finally {
            setSaving(false)
        }
    }

    return (
        <form
            className="flex flex-wrap items-center gap-1.5"
            onSubmit={(event) => {
                event.preventDefault()
                void submit()
            }}
        >
            <input
                type="text"
                autoFocus
                value={draft}
                maxLength={128}
                disabled={saving || props.disabled}
                placeholder={props.model.model}
                aria-label={t('modelCatalog.modelNameLabel')}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                        event.preventDefault()
                        props.onDone()
                    }
                }}
                className={`${TEXT_INPUT_CLASS} max-w-xs py-1`}
            />
            <button type="submit" disabled={saving || props.disabled} className={SMALL_PRIMARY_BUTTON_CLASS}>
                {t('button.save')}
            </button>
            <button type="button" disabled={saving} onClick={props.onDone} className={SMALL_BUTTON_CLASS}>
                {t('button.cancel')}
            </button>
            {error ? <div role="alert" className="w-full text-xs text-red-600 dark:text-red-400">{error}</div> : null}
        </form>
    )
}

function ModelRow(props: {
    model: ModelCatalogModel
    chips: Chip[]
    agentFilter?: ModelCatalogAgent
    disabled: boolean
    compact: boolean
    onToggle: (shownInPicker: boolean) => void
    onRename?: (name: string | null) => Promise<unknown> | void
    onDelete?: () => void
}) {
    const { t } = useTranslation()
    const { model } = props
    const checkboxId = useId()
    const [editing, setEditing] = useState(false)

    const displayName = model.name ?? model.model
    const hasCustomName = Boolean(model.name) && model.name !== model.model

    return (
        // An unticked model reads a little greyed, but its box stays tickable.
        <div className={`flex items-start gap-2.5 px-3 ${props.compact ? 'py-2' : 'py-2.5'} ${model.shownInPicker ? '' : 'opacity-60'}`}>
            <input
                id={checkboxId}
                type="checkbox"
                checked={model.shownInPicker}
                disabled={props.disabled}
                onChange={(event) => props.onToggle(event.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-[var(--app-border)] accent-[var(--app-link)] disabled:cursor-not-allowed"
            />
            <div className="min-w-0 flex-1">
                {editing ? (
                    <ModelNameEditor
                        model={model}
                        disabled={props.disabled}
                        onSave={props.onRename!}
                        onDone={() => setEditing(false)}
                    />
                ) : (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <label htmlFor={checkboxId} className="cursor-pointer break-all text-sm font-medium text-[var(--app-fg)]">
                            {displayName}
                        </label>
                        {hasCustomName ? (
                            <span className="break-all font-mono text-xs text-[var(--app-hint)]">{model.model}</span>
                        ) : null}
                        {/* Ticked by the owner, so it stays, though the gateway did not list it the last time it was read. */}
                        {model.missing ? (
                            <span className="rounded border border-[var(--app-border)] px-1.5 py-0.5 text-[11px] leading-tight text-[var(--app-hint)]">
                                {t('modelCatalog.model.missing')}
                            </span>
                        ) : null}
                        {!props.agentFilter && model.agents.length === 1 ? (
                            <span className="rounded border border-[var(--app-border)] px-1.5 py-0.5 text-[11px] leading-tight text-[var(--app-hint)]">
                                {t(`settings.models.flavor.${model.agents[0]}`)}
                            </span>
                        ) : null}
                        {props.onRename ? (
                            <button
                                type="button"
                                disabled={props.disabled}
                                onClick={() => setEditing(true)}
                                className="text-xs text-[var(--app-hint)] hover:text-[var(--app-link)] disabled:opacity-50"
                            >
                                {t('modelCatalog.rename')}
                            </button>
                        ) : null}
                        {props.onDelete ? (
                            <button
                                type="button"
                                disabled={props.disabled}
                                onClick={props.onDelete}
                                className="text-xs text-red-700 hover:text-red-800 disabled:opacity-50 dark:text-red-400 dark:hover:text-red-300"
                            >
                                {t('modelCatalog.deleteModel')}
                            </button>
                        ) : null}
                    </div>
                )}
                {props.chips.length > 0 ? (
                    <div className="mt-1 flex flex-wrap gap-1.5">
                        {props.chips.map((chip) => (
                            <span
                                key={chip.machineId}
                                className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[11px] leading-tight ${CHIP_CLASS[chip.kind]}`}
                            >
                                {chip.label}
                            </span>
                        ))}
                    </div>
                ) : null}
            </div>
        </div>
    )
}

/** One card of the list: a gateway with its models, and — when the hub says which — the machine whose group it is and how that machine uses it. */
type Card = {
    source: ModelCatalogSourceView
    models: ModelCatalogModel[]
    visible: ModelCatalogModel[]
    shownCount: number
    group?: { machine: ModelCatalogMachineStatus; agents: readonly ModelCatalogAgent[]; fixed: boolean; routes: readonly string[]; alsoOn: ModelCatalogMachineStatus[] }
}

const GROUP_BADGE_CLASS = 'rounded border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-1.5 py-0.5 text-[11px] leading-tight text-[var(--app-fg)]'

/** What a group is for on its machine: which agent uses it, and — for dsh — whether it is the default route or one of the machine's own routes. */
function GroupBadges(props: { group: NonNullable<Card['group']>; t: Translate }) {
    const { group, t } = props
    const usage = group.agents.includes('claude') && group.agents.includes('dsh')
        ? t('modelCatalog.group.both')
        : group.agents.includes('dsh') ? t('modelCatalog.group.dshOnly') : t('modelCatalog.group.ccOnly')
    return (
        <>
            <span className={GROUP_BADGE_CLASS}>{usage}</span>
            {group.fixed ? <span className={GROUP_BADGE_CLASS}>{t('modelCatalog.group.dshDefault')}</span> : null}
            {group.routes.length > 0 ? <span className={`${GROUP_BADGE_CLASS} font-mono`}>{t('modelCatalog.group.dshRoutes', { routes: group.routes.join(', ') })}</span> : null}
            {group.alsoOn.map((machine) => (
                <span key={machine.machineId} className={GROUP_BADGE_CLASS}>{t('modelCatalog.group.alsoOn', { machine: machine.name })}</span>
            ))}
        </>
    )
}

export function ModelCatalogList(props: ModelCatalogListProps) {
    const { t } = useTranslation()
    const [search, setSearch] = useState('')
    const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())

    const machinesInOrder = useMemo(() => {
        if (!props.preferredMachineId) return props.machines
        return [...props.machines].sort((a, b) => (
            Number(b.machineId === props.preferredMachineId) - Number(a.machineId === props.preferredMachineId)
        ))
    }, [props.machines, props.preferredMachineId])

    const query = search.trim().toLowerCase()

    const groups = useMemo(() => {
        return props.sources.map((source) => {
            const models = props.models.filter(
                (model) => model.sourceId === source.id
                    && (props.agentFilter === undefined || model.agents.includes(props.agentFilter))
            )
            const visible = query.length === 0 || source.name.toLowerCase().includes(query)
                ? models
                : models.filter((model) => (
                    model.model.toLowerCase().includes(query)
                    || (model.name?.toLowerCase().includes(query) ?? false)
                    || (model.claudeModel?.toLowerCase().includes(query) ?? false)
                ))
            return {
                source,
                models,
                visible,
                shownCount: models.filter((model) => model.shownInPicker).length,
            }
        }).filter((group) => (props.agentFilter === undefined || group.models.length > 0) && (query.length === 0 || group.visible.length > 0))
    }, [props.sources, props.models, props.agentFilter, query])

    // The hub says of each machine which groups it has (as the machine lists them itself): every gateway goes under the
    // first machine that has it as a group, with what that machine uses it for; a gateway that is no machine's group
    // comes last, apart. A hub of an earlier build says nothing of the kind: then one flat list.
    const grouped = props.agentFilter === undefined && props.machines.some((machine) => Array.isArray(machine.groups))
    const placements = useMemo(() => {
        if (!grouped) return null
        const bySource = new Map<string, NonNullable<Card['group']>>()
        for (const machine of props.machines) {
            if (machine.gone) continue
            for (const group of machine.groups ?? []) {
                if (!group.sourceId) continue
                const found = bySource.get(group.sourceId)
                if (found) found.alsoOn.push(machine)
                else bySource.set(group.sourceId, { machine, agents: group.agents, fixed: group.dsh?.fixed === true, routes: group.dsh?.routes ?? [], alsoOn: [] })
            }
        }
        return bySource
    }, [grouped, props.machines])
    const sections = useMemo(() => {
        if (!placements) return null
        const cardsOf = (machine: ModelCatalogMachineStatus): Card[] => groups
            .filter((group) => placements.get(group.source.id)?.machine.machineId === machine.machineId)
            .map((group) => ({ ...group, group: placements.get(group.source.id) }))
        // A route of the machine's own that reaches no gateway the hub knows is one of its groups still: said by what the route lists.
        const ofMachines = props.machines.filter((machine) => !machine.gone).map((machine) => ({
            key: machine.machineId,
            machine,
            cards: cardsOf(machine),
            own: (machine.groups ?? []).filter((group) => !group.sourceId),
        }))
        const unassigned: Card[] = groups.filter((group) => !placements.has(group.source.id))
        return [
            ...ofMachines.filter((section) => section.cards.length > 0 || section.own.length > 0),
            ...(unassigned.length > 0 ? [{ key: 'unassigned', machine: null, cards: unassigned }] : []),
        ]
    }, [placements, groups, props.machines])

    function toggleCollapsed(sourceId: string) {
        setCollapsed((current) => {
            const next = new Set(current)
            if (next.has(sourceId)) next.delete(sourceId)
            else next.add(sourceId)
            return next
        })
    }

    function renderCard({ source, models, visible, shownCount, group }: Card) {
        // Searching opens every group: a hit must not hide behind a folded heading.
        const folded = query.length === 0 && collapsed.has(source.id)
        const unticked = visible.filter((model) => !model.shownInPicker).map((model) => model.id)
        const ticked = visible.filter((model) => model.shownInPicker).map((model) => model.id)
        return (
            <section
                key={source.id}
                aria-label={source.name}
                className="overflow-hidden rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] shadow-sm"
            >
                <div className="flex items-center justify-between gap-2 px-3 py-2.5">
                    <button
                        type="button"
                        aria-expanded={!folded}
                        onClick={() => toggleCollapsed(source.id)}
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
                    >
                        <ChevronRightIcon
                            className={`h-4 w-4 shrink-0 text-[var(--app-hint)] transition-transform ${folded ? '' : 'rotate-90'}`}
                        />
                        <span className="truncate text-sm font-semibold text-[var(--app-fg)]">{source.name}</span>
                        {/* What this group is for on its machine: DSH's groups are for DSH, Claude Code's for Claude Code. */}
                        {group ? <GroupBadges group={group} t={t} /> : null}
                        <span className="shrink-0 text-xs text-[var(--app-hint)]">
                            {t('modelCatalog.shownCount', { shown: shownCount, total: models.length })}
                        </span>
                    </button>
                    {props.onToggleMany && !folded && visible.length > 1 ? (
                        <button
                            type="button"
                            disabled={props.disabled}
                            onClick={() => props.onToggleMany?.(unticked.length > 0 ? unticked : ticked, unticked.length > 0)}
                            className={SMALL_BUTTON_CLASS}
                        >
                            {unticked.length > 0 ? t('modelCatalog.tickAll') : t('modelCatalog.untickAll')}
                        </button>
                    ) : null}
                </div>

                {!folded ? (
                    <div className="divide-y divide-[var(--app-divider)] border-t border-[var(--app-divider)]">
                        {props.renderSourceHeaderExtra ? (
                            <div>{props.renderSourceHeaderExtra(source)}</div>
                        ) : null}
                        {visible.length === 0 ? (
                            <div className="px-3 py-3 text-xs text-[var(--app-hint)]">
                                {query.length > 0 ? t('modelCatalog.noSearchResults') : t('modelCatalog.noModels')}
                            </div>
                        ) : (
                            visible.map((model) => (
                                <ModelRow
                                    key={model.id}
                                    model={model}
                                    agentFilter={props.agentFilter}
                                    chips={machinesInOrder.map((machine) => chipForMachine(machine, model, props.agentFilter, t))}
                                    disabled={Boolean(props.disabled)}
                                    compact={Boolean(props.compact)}
                                    onToggle={(shownInPicker) => props.onToggleModel(model.id, shownInPicker)}
                                    onRename={props.onRenameModel
                                        ? (name) => props.onRenameModel!(model.id, name)
                                        : undefined}
                                    onDelete={props.onDeleteModel ? () => props.onDeleteModel!(model) : undefined}
                                />
                            ))
                        )}
                        {props.renderSourceFooter ? (
                            <div>{props.renderSourceFooter(source)}</div>
                        ) : null}
                    </div>
                ) : null}
            </section>
        )
    }

    return (
        <div className="space-y-3">
            <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={t('modelCatalog.searchPlaceholder')}
                aria-label={t('modelCatalog.searchPlaceholder')}
                className={`${TEXT_INPUT_CLASS} px-3 py-2`}
            />

            {groups.length === 0 ? (
                <div className="rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-4 text-center text-sm text-[var(--app-hint)]">
                    {query.length > 0 ? t('modelCatalog.noSearchResults') : t('modelCatalog.noModels')}
                </div>
            ) : sections ? (
                // Per machine, the groups it has — as many as it lists itself — each saying what it is for.
                <div className="space-y-5">
                    {sections.map((section) => {
                        const count = section.cards.length + ('own' in section ? section.own.length : 0)
                        const title = section.machine ? section.machine.name : t('modelCatalog.group.unassigned')
                        return (
                            <section key={section.key} aria-label={title} className="space-y-3">
                                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-1">
                                    <h3 className="text-base font-semibold text-[var(--app-fg)]">{title}</h3>
                                    {section.machine ? (
                                        <>
                                            <span
                                                aria-hidden="true"
                                                className={`inline-block h-2 w-2 shrink-0 rounded-full ${section.machine.online ? 'bg-emerald-500' : 'bg-[var(--app-border)]'}`}
                                            />
                                            <span className={`text-xs ${section.machine.online ? 'text-emerald-700 dark:text-emerald-400' : 'text-[var(--app-hint)]'}`}>
                                                {t(section.machine.online ? 'modelCatalog.machineStatus.online' : 'modelCatalog.machineStatus.offline')}
                                            </span>
                                        </>
                                    ) : null}
                                    <span className="text-xs text-[var(--app-hint)]">
                                        {t(count === 1 ? 'modelCatalog.group.count.one' : 'modelCatalog.group.count.other', { count })}
                                    </span>
                                </div>
                                <div className="space-y-3">
                                    {section.cards.map(renderCard)}
                                    {'own' in section ? section.own.map((group) => (
                                        <section key={`own:${group.name}`} aria-label={group.name} className="overflow-hidden rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] shadow-sm">
                                            <div className="flex flex-wrap items-center gap-2 px-3 py-2.5">
                                                <span className="truncate text-sm font-semibold text-[var(--app-fg)]">{group.name}</span>
                                                <GroupBadges group={{ machine: section.machine!, agents: group.agents, fixed: group.dsh?.fixed === true, routes: group.dsh?.routes ?? [], alsoOn: [] }} t={t} />
                                            </div>
                                            {/* What the route lists, as the machine has it: there is no gateway behind it here to tick, rename or read again. */}
                                            <div className="divide-y divide-[var(--app-divider)] border-t border-[var(--app-divider)]">
                                                {(group.routeModels ?? []).map((entry) => (
                                                    <div key={entry.id} className="px-3 py-2.5 text-sm text-[var(--app-fg)]">
                                                        {entry.name ?? entry.id}
                                                        {entry.name ? <span className="ml-2 font-mono text-xs text-[var(--app-hint)]">{entry.id}</span> : null}
                                                    </div>
                                                ))}
                                            </div>
                                        </section>
                                    )) : null}
                                </div>
                            </section>
                        )
                    })}
                </div>
            ) : (
                <div className="space-y-3">
                    {groups.map(renderCard)}
                </div>
            )}
        </div>
    )
}
