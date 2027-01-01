import { useId, useEffect, useState } from 'react'
import type {
    ModelCatalogMachineStatus,
    ModelCatalogSourceView,
    UpdateModelCatalogSourceRequest,
} from '@berry/protocol/modelCatalog'
import { apiErrorMessage } from '@/api/client'
import { catalogChangeErrorMessage, machineLastTriedAt } from '@/lib/modelCatalogLabels'
import { SettingsSwitch } from '@/components/settings/SettingsPrimitives'
import { useTranslation } from '@/lib/use-translation'

export const CATALOG_TEXT_INPUT_CLASS = 'w-full min-w-0 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-2 py-1.5 text-sm text-[var(--app-fg)] outline-none focus:border-[var(--app-link)] disabled:opacity-60'
const SMALL_BUTTON_CLASS = 'shrink-0 whitespace-nowrap rounded-md border border-[var(--app-border)] px-2 py-1 text-xs font-medium text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] disabled:opacity-50'
const SMALL_PRIMARY_BUTTON_CLASS = 'shrink-0 whitespace-nowrap rounded-md bg-[var(--app-button)] px-2 py-1 text-xs font-medium text-[var(--app-button-text)] disabled:opacity-50'
const HINT_CLASS = 'text-[var(--app-hint)]'
const ERROR_CLASS = 'text-red-600 dark:text-red-400'
// The chips read like the machine chips beside a model row: green when all is well, grey otherwise.
const HOLDER_CHIP_CLASS = 'inline-flex items-center gap-1.5 rounded-md border px-1.5 py-0.5 text-[11px] leading-tight'
export const HOLDER_ONLINE_CLASS = `${HOLDER_CHIP_CLASS} border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400`
export const HOLDER_OFFLINE_CLASS = `${HOLDER_CHIP_CLASS} border-[var(--app-border)] bg-[var(--app-subtle-bg)] text-[var(--app-hint)]`

type Translate = (key: string, params?: Record<string, string | number>) => string

/** Only Claude Code and dsh have machine-side key records (`holds`); codex keys live on the gateway itself. */
type KeyHolderAgent = 'claude' | 'dsh'
const AGENT_LABEL_KEY: Record<KeyHolderAgent, string> = { claude: 'settings.models.flavor.claude', dsh: 'settings.models.flavor.dsh' }
const AGENTS: readonly KeyHolderAgent[] = ['claude', 'dsh']

type Change = (patch: UpdateModelCatalogSourceRequest) => Promise<unknown>

/** The error of a refused change in words; the page's when it has them for it, else the hub's reason. */
function messageOf(error: unknown, t: Translate): string {
    return catalogChangeErrorMessage(t, error, t('modelCatalog.saveError'))
}

/** The gateway's name, changed in place. */
function SourceName(props: { source: ModelCatalogSourceView; disabled: boolean; onChange: Change }) {
    const { t } = useTranslation()
    const [editing, setEditing] = useState(false)
    const [draft, setDraft] = useState(props.source.name)
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState<string | null>(null)

    // A name saved elsewhere while the editor is open: show the newer one.
    useEffect(() => {
        if (!editing) setDraft(props.source.name)
    }, [editing, props.source.name])

    async function submit() {
        if (saving) return
        const name = draft.trim()
        if (!name || name === props.source.name) {
            setEditing(false)
            return
        }
        setSaving(true)
        setError(null)
        try {
            await props.onChange({ name })
            setEditing(false)
        } catch (err) {
            setError(messageOf(err, t))
        } finally {
            setSaving(false)
        }
    }

    if (editing) {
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
                    maxLength={64}
                    disabled={saving || props.disabled}
                    aria-label={t('modelCatalog.gateway.nameLabel')}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                            event.preventDefault()
                            setEditing(false)
                        }
                    }}
                    className={`${CATALOG_TEXT_INPUT_CLASS} max-w-xs py-1`}
                />
                <button type="submit" disabled={saving || props.disabled || draft.trim().length === 0} className={SMALL_PRIMARY_BUTTON_CLASS}>
                    {t('button.save')}
                </button>
                <button type="button" disabled={saving} onClick={() => setEditing(false)} className={SMALL_BUTTON_CLASS}>
                    {t('button.cancel')}
                </button>
                {error ? <div role="alert" className={`w-full text-xs ${ERROR_CLASS}`}>{error}</div> : null}
            </form>
        )
    }

    return (
        <div className="flex flex-wrap items-center gap-2">
            <span className="break-all text-sm font-semibold text-[var(--app-fg)]">{props.source.name}</span>
            <button
                type="button"
                disabled={props.disabled}
                onClick={() => {
                    setDraft(props.source.name)
                    setError(null)
                    setEditing(true)
                }}
                className={`text-xs ${HINT_CLASS} hover:text-[var(--app-link)] disabled:opacity-50`}
            >
                {t('modelCatalog.rename')}
            </button>
            {error ? <div role="alert" className={`w-full text-xs ${ERROR_CLASS}`}>{error}</div> : null}
        </div>
    )
}

/** The gateway's address, changed in place; the hub re-fits the list by the new address. */
function SourceAddress(props: { source: ModelCatalogSourceView; disabled: boolean; onChange: (baseUrl: string) => Promise<unknown> }) {
    const { t } = useTranslation()
    const [editing, setEditing] = useState(false)
    const [draft, setDraft] = useState(props.source.baseUrl)
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState<string | null>(null)

    // An address saved elsewhere while the editor is open: show the newer one.
    useEffect(() => {
        if (!editing) setDraft(props.source.baseUrl)
    }, [editing, props.source.baseUrl])

    async function submit() {
        if (saving) return
        const baseUrl = draft.trim()
        if (!baseUrl || baseUrl === props.source.baseUrl) {
            setEditing(false)
            return
        }
        setSaving(true)
        setError(null)
        try {
            await props.onChange(baseUrl)
            setEditing(false)
        } catch (err) {
            setError(messageOf(err, t))
        } finally {
            setSaving(false)
        }
    }

    if (editing) {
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
                    maxLength={2048}
                    disabled={saving || props.disabled}
                    aria-label={t('modelCatalog.gateway.addressLabel')}
                    spellCheck={false}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                            event.preventDefault()
                            setEditing(false)
                        }
                    }}
                    className={`${CATALOG_TEXT_INPUT_CLASS} max-w-md py-1 font-mono`}
                />
                <button type="submit" disabled={saving || props.disabled || draft.trim().length === 0} className={SMALL_PRIMARY_BUTTON_CLASS}>
                    {t('button.save')}
                </button>
                <button type="button" disabled={saving} onClick={() => setEditing(false)} className={SMALL_BUTTON_CLASS}>
                    {t('button.cancel')}
                </button>
                {error ? <div role="alert" className={`w-full text-xs ${ERROR_CLASS}`}>{error}</div> : null}
            </form>
        )
    }

    return (
        <div className="flex flex-wrap items-center gap-2">
            <span className={`break-all font-mono text-xs ${HINT_CLASS}`}>{props.source.baseUrl}</span>
            <button
                type="button"
                disabled={props.disabled}
                onClick={() => {
                    setDraft(props.source.baseUrl)
                    setError(null)
                    setEditing(true)
                }}
                className={`text-xs ${HINT_CLASS} hover:text-[var(--app-link)] disabled:opacity-50`}
            >
                {t('modelCatalog.gateway.changeAddress')}
            </button>
            {error ? <div role="alert" className={`w-full text-xs ${ERROR_CLASS}`}>{error}</div> : null}
        </div>
    )
}

/**
 * The machines that hold a key of the gateway for an agent, in the order the
 * hub lists machines (`holds` of each machine's status: what it was read with).
 */
function keyHoldersOf(
    source: ModelCatalogSourceView,
    agent: KeyHolderAgent,
    machines: readonly ModelCatalogMachineStatus[]
): readonly ModelCatalogMachineStatus[] {
    return machines.filter((machine) => (
        agent === 'claude' ? machine.holds.claude === source.id : machine.holds.dsh.includes(source.id)
    ))
}

/**
 * What the card's note ("no runner connected yet") is true against: for each
 * machine that holds a key of this gateway, when any of its gateways was last
 * tried from it as the status has it. The hub tries a machine's gateways again
 * as soon as its runner is back, so a later value means the note is no longer true.
 */
export function holdersTriedAt(source: ModelCatalogSourceView, machines: readonly ModelCatalogMachineStatus[]): ReadonlyMap<string, number> {
    const tried = new Map<string, number>()
    for (const agent of AGENTS) {
        if (source[agent] === undefined) continue
        for (const machine of keyHoldersOf(source, agent, machines)) {
            if (!tried.has(machine.machineId)) tried.set(machine.machineId, machineLastTriedAt(machine))
        }
    }
    return tried
}

/**
 * Where the key of one agent is. A key never leaves the machine that owns it,
 * and nothing of it is on the hub: the card names the machines that hold one
 * and whether each is online. A model of this gateway can be used from another
 * machine only while one of them is.
 */
function SourceKeyHolders(props: {
    source: ModelCatalogSourceView
    agent: KeyHolderAgent
    machines: readonly ModelCatalogMachineStatus[]
}) {
    const { t } = useTranslation()
    const holders = keyHoldersOf(props.source, props.agent, props.machines)
    return (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1" data-testid={`key-holders-${props.agent}`}>
            <span className={`text-xs ${HINT_CLASS}`}>
                {t('modelCatalog.gateway.keyOn', { agent: t(AGENT_LABEL_KEY[props.agent]) })}
            </span>
            {holders.length === 0 ? (
                <span className={`text-xs text-[var(--app-fg)]`}>{t('modelCatalog.gateway.keyNowhere')}</span>
            ) : holders.map((machine) => (
                <span
                    key={machine.machineId}
                    className={machine.online ? HOLDER_ONLINE_CLASS : HOLDER_OFFLINE_CLASS}
                >
                    {/* The dot says online the way the machine list does; grey when away. */}
                    <span
                        aria-hidden="true"
                        className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${machine.online ? 'bg-emerald-500' : 'bg-[var(--app-border)]'}`}
                    />
                    {machine.name}
                    {' · '}
                    {t(machine.online ? 'modelCatalog.machineStatus.online' : 'modelCatalog.machineStatus.offline')}
                </span>
            ))}
        </div>
    )
}

/** Which machine relays this gateway's calls; empty = the caller's own machine. */
function RelayMachineField(props: {
    source: ModelCatalogSourceView
    machines: readonly ModelCatalogMachineStatus[]
    disabled: boolean
    onChange: Change
}) {
    const { t } = useTranslation()
    const saved = props.source.relayMachineId ?? ''
    const [draft, setDraft] = useState(saved)
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState<string | null>(null)

    useEffect(() => {
        setDraft(saved)
    }, [saved])

    async function submit() {
        if (saving || draft === saved) return
        setSaving(true)
        setError(null)
        try {
            await props.onChange({ relayMachineId: draft || null })
        } catch (err) {
            setError(messageOf(err, t))
        } finally {
            setSaving(false)
        }
    }

    const known = props.machines.map((machine) => ({ id: machine.machineId, name: machine.name || machine.machineId }))
    // A pin to a machine the list no longer names still shows (so it can be cleared or re-pointed).
    if (saved && !known.some((machine) => machine.id === saved)) known.push({ id: saved, name: saved })
    const selectId = useId()

    return (
        <div>
            <label className="mb-1 block text-sm font-medium text-[var(--app-fg)]" htmlFor={selectId}>
                {t('modelCatalog.gateway.relayMachine')}
            </label>
            <form
                className="flex items-center gap-2"
                onSubmit={(event) => {
                    event.preventDefault()
                    void submit()
                }}
            >
                <select
                    id={selectId}
                    value={draft}
                    disabled={saving || props.disabled}
                    onChange={(event) => setDraft(event.target.value)}
                    className={CATALOG_TEXT_INPUT_CLASS}
                >
                    <option value="">{t('modelCatalog.gateway.relayMachineNone')}</option>
                    {known.map((machine) => (
                        <option key={machine.id} value={machine.id}>{machine.name}</option>
                    ))}
                </select>
                <button
                    type="submit"
                    disabled={saving || props.disabled || draft === saved}
                    className={SMALL_PRIMARY_BUTTON_CLASS}
                >
                    {t('button.save')}
                </button>
            </form>
            <div className={`mt-1 text-xs leading-snug ${HINT_CLASS}`}>{t('modelCatalog.gateway.relayMachineHint')}</div>
            {error ? <div role="alert" className={`mt-1 text-xs ${ERROR_CLASS}`}>{error}</div> : null}
        </div>
    )
}

/** What Claude Code runs its small chores on; empty = the main model. */
function FastModelField(props: { source: ModelCatalogSourceView; disabled: boolean; onChange: Change }) {
    const { t } = useTranslation()
    const saved = props.source.claude?.fastModel ?? ''
    const [draft, setDraft] = useState(saved)
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState<string | null>(null)

    useEffect(() => {
        setDraft(saved)
    }, [saved])

    async function submit() {
        if (saving) return
        const fastModel = draft.trim()
        if (fastModel === saved) return
        setSaving(true)
        setError(null)
        try {
            await props.onChange({ fastModel: fastModel || null })
        } catch (err) {
            setError(messageOf(err, t))
        } finally {
            setSaving(false)
        }
    }

    return (
        <div>
            <label className="mb-1 block text-sm font-medium text-[var(--app-fg)]" htmlFor={`${props.source.id}-fast-model`}>
                {t('modelCatalog.gateway.fastModel')}
            </label>
            <form
                className="flex items-center gap-2"
                onSubmit={(event) => {
                    event.preventDefault()
                    void submit()
                }}
            >
                <input
                    id={`${props.source.id}-fast-model`}
                    type="text"
                    value={draft}
                    maxLength={256}
                    disabled={saving || props.disabled}
                    placeholder={t('modelCatalog.gateway.fastModelPlaceholder')}
                    spellCheck={false}
                    onChange={(event) => setDraft(event.target.value)}
                    className={CATALOG_TEXT_INPUT_CLASS}
                />
                <button
                    type="submit"
                    disabled={saving || props.disabled || draft.trim() === saved}
                    className={SMALL_PRIMARY_BUTTON_CLASS}
                >
                    {t('button.save')}
                </button>
            </form>
            <div className={`mt-1 text-xs leading-snug ${HINT_CLASS}`}>{t('modelCatalog.gateway.fastModelHint')}</div>
            {error ? <div role="alert" className={`mt-1 text-xs ${ERROR_CLASS}`}>{error}</div> : null}
        </div>
    )
}

/** The Agent Runtime whose embedded gateway serves this channel (`2.2-W1-08`). */
function ServingRuntimeField(props: {
    source: ModelCatalogSourceView
    machines: readonly ModelCatalogMachineStatus[]
    disabled: boolean
    onChange: Change
}) {
    const { t } = useTranslation()
    const saved = props.source.servingRuntimeId ?? ''
    const [draft, setDraft] = useState(saved)
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState<string | null>(null)

    useEffect(() => {
        setDraft(saved)
    }, [saved])

    async function submit() {
        if (saving || draft === saved) return
        setSaving(true)
        setError(null)
        try {
            await props.onChange({ servingRuntimeId: draft || null })
        } catch (err) {
            setError(messageOf(err, t))
        } finally {
            setSaving(false)
        }
    }

    const known = props.machines.map((machine) => ({ id: machine.machineId, name: machine.name || machine.machineId }))
    if (saved && !known.some((machine) => machine.id === saved)) known.push({ id: saved, name: saved })
    const selectId = useId()

    return (
        <div>
            <label className="mb-1 block text-sm font-medium text-[var(--app-fg)]" htmlFor={selectId}>
                {t('modelCatalog.gateway.servingRuntime')}
            </label>
            <form
                className="flex items-center gap-2"
                onSubmit={(event) => {
                    event.preventDefault()
                    void submit()
                }}
            >
                <select
                    id={selectId}
                    value={draft}
                    disabled={saving || props.disabled}
                    onChange={(event) => setDraft(event.target.value)}
                    className={CATALOG_TEXT_INPUT_CLASS}
                >
                    <option value="">{t('modelCatalog.gateway.servingRuntimeNone')}</option>
                    {known.map((machine) => (
                        <option key={machine.id} value={machine.id}>{machine.name}</option>
                    ))}
                </select>
                <button
                    type="submit"
                    disabled={saving || props.disabled || draft === saved}
                    className={SMALL_PRIMARY_BUTTON_CLASS}
                >
                    {t('button.save')}
                </button>
            </form>
            <div className={`mt-1 text-xs leading-snug ${HINT_CLASS}`}>{t('modelCatalog.gateway.servingRuntimeHint')}</div>
            {error ? <div role="alert" className={`mt-1 text-xs ${ERROR_CLASS}`}>{error}</div> : null}
        </div>
    )
}

/**
 * The gateway card shown at the top of its group: address, for each agent that
 * uses it the machines that hold its key, the Claude Code extras, and the
 * button that reads the gateway's model list again. No key is here: one stays
 * on the machine that owns it.
 */
export function ModelCatalogGatewayCard(props: {
    source: ModelCatalogSourceView
    /** The machines as the hub lists them: where the keys of this gateway are. */
    machines: readonly ModelCatalogMachineStatus[]
    disabled?: boolean
    onChange: Change
    /** Changes the gateway's address; absent hides the action. */
    onSetAddress?: (baseUrl: string) => Promise<unknown>
    /** Asks for the gateway to be deleted (the page confirms); absent hides the action. */
    onDelete?: () => void
}) {
    const { t } = useTranslation()
    const { source } = props
    const [actionError, setActionError] = useState<string | null>(null)
    // An agent uses the gateway once a machine was read that holds a key for it; only then is there a key to place.
    const agents = AGENTS.filter((agent) => source[agent] !== undefined)

    return (
        <div className="divide-y divide-[var(--app-divider)]">
            <div className="space-y-3 px-3 py-3">
                <SourceName source={source} disabled={Boolean(props.disabled)} onChange={props.onChange} />
                {props.onSetAddress ? (
                    <SourceAddress source={source} disabled={Boolean(props.disabled)} onChange={props.onSetAddress} />
                ) : (
                    <div className={`break-all font-mono text-xs ${HINT_CLASS}`}>{source.baseUrl}</div>
                )}
                <RelayMachineField
                    source={source}
                    machines={props.machines}
                    disabled={Boolean(props.disabled)}
                    onChange={props.onChange}
                />
                <ServingRuntimeField
                    source={source}
                    machines={props.machines}
                    disabled={Boolean(props.disabled)}
                    onChange={props.onChange}
                />
                {/* How dsh is told to reach this gateway, when it is not the usual way (it came from a route of a machine). */}
                {source.dsh?.protocol ? (
                    <div className={`text-xs ${HINT_CLASS}`}>
                        {t('modelCatalog.gateway.dshProtocol', { protocol: t(`modelCatalog.gateway.protocol.${source.dsh.protocol}`) })}
                    </div>
                ) : null}
                {agents.map((agent) => (
                    <SourceKeyHolders key={agent} source={source} agent={agent} machines={props.machines} />
                ))}
            </div>
            {source.claude ? (
                <>
                    <div className="px-3 py-3">
                        <FastModelField source={source} disabled={Boolean(props.disabled)} onChange={props.onChange} />
                    </div>
                    {/* A switch row, full width like every other switch in settings. */}
                    <SettingsSwitch
                        label={t('modelCatalog.gateway.context1m')}
                        checked={source.claude.context1m}
                        disabled={props.disabled}
                        onChange={(context1m) => {
                            setActionError(null)
                            void props.onChange({ context1m }).catch((err: unknown) => setActionError(messageOf(err, t)))
                        }}
                    />
                </>
            ) : null}
            {props.onDelete || actionError ? (
                <div className="px-3 py-3">
                    {/* A destructive action sits last and apart, in red, and the page asks before it. */}
                    {props.onDelete ? (
                        <button
                            type="button"
                            disabled={props.disabled}
                            onClick={props.onDelete}
                            className={`${SMALL_BUTTON_CLASS} border-red-500/40 text-red-700 hover:bg-red-500/10 dark:text-red-400`}
                        >
                            {t('modelCatalog.gateway.delete')}
                        </button>
                    ) : null}
                    {actionError ? <div role="alert" className={`${props.onDelete ? 'mt-2' : ''} text-xs ${ERROR_CLASS}`}>{actionError}</div> : null}
                </div>
            ) : null}
        </div>
    )
}

/**
 * The last row of a gateway group: a model the gateway did not list, typed
 * by hand (the model id the gateway knows it by).
 */
export function ModelCatalogAddModelRow(props: {
    sourceName: string
    disabled?: boolean
    onAdd: (model: string) => Promise<unknown>
}) {
    const { t } = useTranslation()
    const inputId = useId()
    const [model, setModel] = useState('')
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState<string | null>(null)

    async function submit() {
        if (saving) return
        const trimmed = model.trim()
        if (!trimmed) return
        setSaving(true)
        setError(null)
        try {
            await props.onAdd(trimmed)
            setModel('')
        } catch (err) {
            setError(apiErrorMessage(err, t('modelCatalog.saveError')))
        } finally {
            setSaving(false)
        }
    }

    return (
        <form
            className="flex items-center gap-2 px-3 py-2.5"
            onSubmit={(event) => {
                event.preventDefault()
                void submit()
            }}
        >
            <label htmlFor={inputId} className="sr-only">{t('modelCatalog.addModelLabel')}</label>
            <input
                id={inputId}
                type="text"
                value={model}
                maxLength={256}
                disabled={saving || props.disabled}
                placeholder={t('modelCatalog.addModelPlaceholder', { source: props.sourceName })}
                spellCheck={false}
                onChange={(event) => setModel(event.target.value)}
                className={CATALOG_TEXT_INPUT_CLASS}
            />
            <button
                type="submit"
                disabled={saving || props.disabled || model.trim().length === 0}
                className={SMALL_PRIMARY_BUTTON_CLASS}
            >
                {t('modelCatalog.addModel')}
            </button>
            {error ? <div role="alert" className={`w-full text-xs ${ERROR_CLASS}`}>{error}</div> : null}
        </form>
    )
}
