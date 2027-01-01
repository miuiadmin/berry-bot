import {
    claudeCatalogValue,
    getAgyModelChoices,
    getAgyModelLabel,
    getClaudeModelChoices,
    getClaudeModelLabel,
    parseClaudeCatalogValue,
    parseDshModelValue,
    stripClaude1mSuffix,
} from '@berry/protocol'
import type { ClaudeModelSummary, DshModelSummary } from '@berry/protocol/apiTypes'
import { MODEL_OPTIONS } from '@/components/NewSession/types'
import { CURSOR_AUTO_MODEL_LABEL } from '@/lib/cursorModelOptions'
import { getClaudeComposerModelOptions, getNextClaudeComposerModel } from './claudeModelOptions'
import type { ClaudeComposerModelOption } from './claudeModelOptions'

export type ModelOption = ClaudeComposerModelOption

export const MODEL_PICKER_SHOW_MORE_VALUE = '__model_catalog_show_more__'

/** A picker group in which no model can be used where the session runs: how many rows it has, and why when all say the same. */
export type UnreachableGroup = { count: number; reason: string | null }

/**
 * The groups of a picker in which no model can be used where the session runs
 * — every row is greyed out, which is what a gateway whose key is elsewhere
 * looks like when no machine that holds one is connected — with how many
 * models each holds and, when every greyed row says the same thing, that
 * reason. The picker shows such a group folded to its name, so that it does
 * not push the models that can be used out of sight.
 */
export function unreachableModelGroups(options: readonly ModelOption[]): ReadonlyMap<string, UnreachableGroup> {
    const sizes = new Map<string, number>()
    const disabled = new Map<string, number>()
    // Per group, the one reason all its greyed rows give — or null once two differ.
    const reasons = new Map<string, string | null>()
    for (const option of options) {
        if (option.isMoreRow || option.group === undefined) continue
        sizes.set(option.group, (sizes.get(option.group) ?? 0) + 1)
        if (option.disabled !== true) continue
        disabled.set(option.group, (disabled.get(option.group) ?? 0) + 1)
        const reason = option.disabledReason ?? null
        if (!reasons.has(option.group)) reasons.set(option.group, reason)
        else if (reasons.get(option.group) !== reason) reasons.set(option.group, null)
    }
    const groups = new Map<string, UnreachableGroup>()
    for (const [group, size] of sizes) {
        if (size > 0 && disabled.get(group) === size) groups.set(group, { count: size, reason: reasons.get(group) ?? null })
    }
    return groups
}

/**
 * What the picker shows while something is typed into its filter: the rows whose
 * model or gateway contains it, and "Show more models…". "Default" is no model
 * and goes with the rest until the filter is cleared. Greyed rows stay in: a
 * gateway one cannot reach is still what was looked for.
 */
export function filterModelOptions(options: readonly ModelOption[], query: string): ModelOption[] {
    const needle = query.trim().toLowerCase()
    if (!needle) return [...options]
    return options.filter((option) => {
        if (option.isMoreRow) return true
        if (option.value === null) return false
        return (option.label ?? '').toLowerCase().includes(needle)
            || (option.group ?? '').toLowerCase().includes(needle)
            || (option.runtimeName ?? '').toLowerCase().includes(needle)
            || (option.protocol ?? '').toLowerCase().includes(needle)
    })
}

function normalizeCurrentModel(model?: string | null): string | null {
    const trimmedModel = model?.trim()
    if (!trimmedModel || trimmedModel === 'auto' || trimmedModel === 'default') {
        return null
    }

    return trimmedModel
}

/** Base id before ACP wire suffix, e.g. `claude-opus-4-8[effort=high]` → `claude-opus-4-8`. */
function cursorWireBaseId(modelId: string): string {
    const bracket = modelId.indexOf('[')
    return bracket === -1 ? modelId : modelId.slice(0, bracket)
}

function cursorCatalogCoversCurrentModel(options: ModelOption[], currentModel: string): boolean {
    if (options.some((option) => option.value === currentModel)) {
        return true
    }
    const baseId = cursorWireBaseId(currentModel)
    return options.some((option) => option.value === baseId)
}

function withCurrentModelOption(
    options: ModelOption[],
    currentModel?: string | null,
    resolveLabel?: (modelId: string) => string | null
): ModelOption[] {
    const normalizedCurrentModel = normalizeCurrentModel(currentModel)
    if (!normalizedCurrentModel || options.some((option) => option.value === normalizedCurrentModel)) {
        return options
    }

    const nextOptions = [...options]
    const autoIndex = nextOptions.findIndex((option) => option.value === null || option.value === 'auto')
    nextOptions.splice(autoIndex >= 0 ? autoIndex + 1 : 0, 0, {
        value: normalizedCurrentModel,
        label: resolveLabel?.(normalizedCurrentModel) ?? normalizedCurrentModel
    })
    return nextOptions
}

function getClaudeModelOptions(currentModel?: string | null, customOptions?: ModelOption[]): ModelOption[] {
    if (!customOptions || customOptions.length === 0) {
        return getClaudeComposerModelOptions(currentModel)
    }

    // The machine's catalog is the CLI's own /model list (or the hub's shared
    // model catalog), so it replaces the built-in presets rather than extending
    // them. A CLI that offers a 1M variant as a separate choice lists it as its
    // own row (`opus[1m]`), so the built-in `[1m]` presets would only add
    // choices the CLI does not offer. A saved model it does not list stays as
    // the current model.
    let defaultOption: ModelOption = { value: null, label: 'Default' }
    const listed: ModelOption[] = []
    let moreRow: ModelOption | null = null
    for (const option of customOptions) {
        if (option.isMoreRow) {
            moreRow = option
            continue
        }
        if (option.value === null) {
            defaultOption = option
            continue
        }
        const value = normalizeCurrentModel(option.value)
        if (value && !listed.some((existing) => existing.value === value)) {
            listed.push({
                ...option,
                value,
            })
        }
    }

    const base: ModelOption[] = [defaultOption, ...listed]
    const withCurrent = base.some((option) => option.isCurrent)
        ? base
        : withCurrentModelOption(base, currentModel, getClaudeModelLabel)
    return moreRow ? [...withCurrent, moreRow] : withCurrent
}

/**
 * Resolves the index of the currently active Claude catalog row when the hub
 * did not mark one with `isCurrent`. Prefers an exact match on value, then
 * matches `(sourceId, model)` using `session.metadata.modelSourceId`, then
 * falls back to the first matching model id (the machine's own gateway is
 * listed first).
 */
function findMatchingClaudeCatalogIndex(
    options: readonly ModelOption[],
    normalizedCurrent: string,
    currentSourceId?: string | null
): number {
    const exact = options.findIndex((option) => option.value === normalizedCurrent)
    if (exact >= 0) return exact

    if (currentSourceId) {
        const qualified = claudeCatalogValue(currentSourceId, normalizedCurrent)
        const byQualified = options.findIndex((option) => option.value === qualified)
        if (byQualified >= 0) return byQualified

        const bySourceModel = options.findIndex((option) => {
            if (option.sourceId !== currentSourceId || !option.value) return false
            const parsed = parseClaudeCatalogValue(option.value)
            return parsed?.model === normalizedCurrent
        })
        if (bySourceModel >= 0) return bySourceModel

        const strippedCurrent = stripClaude1mSuffix(normalizedCurrent)
        const bySourceStripped = options.findIndex((option) => {
            if (option.sourceId !== currentSourceId || !option.value) return false
            const parsed = parseClaudeCatalogValue(option.value)
            return parsed !== null && stripClaude1mSuffix(parsed.model) === strippedCurrent
        })
        if (bySourceStripped >= 0) return bySourceStripped
    }

    const byModel = options.findIndex((option) => {
        if (!option.value) return false
        const parsed = parseClaudeCatalogValue(option.value)
        return parsed?.model === normalizedCurrent
    })
    if (byModel >= 0) return byModel

    const strippedCurrent = stripClaude1mSuffix(normalizedCurrent)
    return options.findIndex((option) => {
        if (!option.value) return false
        const parsed = parseClaudeCatalogValue(option.value)
        return parsed !== null && stripClaude1mSuffix(parsed.model) === strippedCurrent
    })
}

/**
 * Builds conversation picker options for a Claude Code session. When
 * `catalogRevision` is absent this behaves identically to
 * `getClaudeCatalogOptions`. When present, rows are grouped by gateway
 * (`sourceName`), unreachable rows are disabled with a plain reason, the
 * current model row is marked with `isCurrent`, and an optional trailing
 * "Show more models…" row opens the catalog dialog.
 */
export function buildClaudeCatalogPickerOptions(args: {
    models: readonly ClaudeModelSummary[]
    catalogRevision?: number
    currentModel?: string | null
    currentSourceId?: string | null
    otherModelsLabel: string
    showMoreLabel?: string
    formatUnavailableReason: (reasonCode?: string) => string
}): ModelOption[] {
    if (args.catalogRevision === undefined) {
        return getClaudeCatalogOptions(args.models, args.otherModelsLabel)
    }

    const hubMarkedCurrent = args.models.some((row) => row.isCurrent === true)
    const defaultRow = args.models.find((row) => row.value === 'default')
    const options: ModelOption[] = [
        {
            value: null,
            label: defaultRow?.displayName ?? 'Default',
            ...(defaultRow?.isCurrent ? { isCurrent: true } : {}),
        },
        ...args.models
            .filter((row) => row.value !== 'default')
            .map((row): ModelOption => {
                const disabled = row.available === false
                return {
                    value: row.value,
                    label: row.displayName ?? row.value,
                    ...(row.sourceName ? { group: row.sourceName } : {}),
                    ...(row.sourceId ? { sourceId: row.sourceId } : {}),
                    ...(row.runtimeName ? { runtimeName: row.runtimeName } : {}),
                    ...(row.protocol ? { protocol: row.protocol } : {}),
                    ...(disabled ? { disabled: true, disabledReason: args.formatUnavailableReason(row.unavailableReason) } : {}),
                    ...(row.isCurrent ? { isCurrent: true } : {}),
                }
            })
    ]

    if (!hubMarkedCurrent) {
        const normalizedCurrent = normalizeCurrentModel(args.currentModel)
        if (normalizedCurrent === null) {
            options[0] = { ...options[0], isCurrent: true }
        } else {
            const matchIdx = findMatchingClaudeCatalogIndex(options, normalizedCurrent, args.currentSourceId)
            if (matchIdx >= 0) {
                options[matchIdx] = { ...options[matchIdx], isCurrent: true }
            } else {
                const parsed = parseClaudeCatalogValue(normalizedCurrent)
                const rawModel = parsed?.model ?? normalizedCurrent
                const value = parsed
                    ? normalizedCurrent
                    : (args.currentSourceId ? claudeCatalogValue(args.currentSourceId, normalizedCurrent) : normalizedCurrent)
                const metaRow = (args.currentSourceId
                    ? args.models.find((row) => row.sourceId === args.currentSourceId)
                    : undefined)
                    ?? args.models.find((row) => {
                        const parsedRow = parseClaudeCatalogValue(row.value)
                        return (parsedRow?.model ?? row.value) === rawModel
                    })
                // Only a row the catalog actually lists names a channel: an orphaned
                // current value must not become a phantom `src_…` channel.
                const fallbackSourceId = metaRow?.sourceId ?? undefined
                options.splice(1, 0, {
                    value,
                    label: getClaudeModelLabel(rawModel) ?? rawModel,
                    ...(metaRow?.sourceName ? { group: metaRow.sourceName } : {}),
                    ...(fallbackSourceId ? { sourceId: fallbackSourceId } : {}),
                    ...(metaRow?.runtimeName ? { runtimeName: metaRow.runtimeName } : {}),
                    ...(metaRow?.protocol ? { protocol: metaRow.protocol } : {}),
                    isCurrent: true,
                })
            }
        }
    }

    if (args.showMoreLabel) {
        options.push({
            value: MODEL_PICKER_SHOW_MORE_VALUE,
            label: args.showMoreLabel,
            isMoreRow: true,
        })
    }

    return options
}

/**
 * Builds conversation picker options for a DSH session. Preserves the hub's
 * gateway ordering when `catalogRevision` is present, disables unreachable
 * rows with a plain reason, marks the current row, and appends "Show more…"
 * when requested.
 */
export function buildDshCatalogPickerOptions(args: {
    models: readonly DshModelSummary[]
    catalogRevision?: number
    currentModel?: string | null
    currentSourceId?: string | null
    showMoreLabel?: string
    formatUnavailableReason: (reasonCode?: string) => string
}): ModelOption[] | undefined {
    if (args.models.length === 0) {
        return undefined
    }

    if (args.catalogRevision === undefined) {
        return [
            { value: null, label: 'Default' },
            ...args.models.map((model) => ({
                value: model.modelId,
                label: model.name ?? model.modelId,
            })),
        ]
    }

    const hubMarkedCurrent = args.models.some((row) => row.isCurrent === true)
    const options: ModelOption[] = [
        { value: null, label: 'Default' },
        ...args.models.map((row): ModelOption => {
            const disabled = row.available === false
            return {
                value: row.modelId,
                label: row.name ?? row.modelId,
                ...(row.sourceName ? { group: row.sourceName } : {}),
                ...(row.sourceId ? { sourceId: row.sourceId } : {}),
                ...(row.runtimeName ? { runtimeName: row.runtimeName } : {}),
                ...(row.protocol ? { protocol: row.protocol } : {}),
                ...(disabled ? { disabled: true, disabledReason: args.formatUnavailableReason(row.unavailableReason) } : {}),
                ...(row.isCurrent ? { isCurrent: true } : {}),
            }
        }),
    ]

    if (!hubMarkedCurrent) {
        const normalizedCurrent = normalizeCurrentModel(args.currentModel)
        if (normalizedCurrent === null) {
            options[0] = { ...options[0], isCurrent: true }
        } else {
            const parsedCurrent = parseDshModelValue(normalizedCurrent)
            const targetModelId = parsedCurrent?.modelId ?? normalizedCurrent
            let matchIdx = options.findIndex((option) => option.value === normalizedCurrent)
            if (matchIdx < 0 && args.currentSourceId) {
                matchIdx = options.findIndex((option) => {
                    if (option.sourceId !== args.currentSourceId || !option.value) return false
                    const parsed = parseDshModelValue(option.value)
                    return parsed?.modelId === targetModelId
                })
            }
            // The source a session names may have been merged into another id
            // (or a route renamed): the model itself still names its row.
            if (matchIdx < 0) {
                matchIdx = options.findIndex((option) => {
                    if (!option.value) return false
                    const parsed = parseDshModelValue(option.value)
                    return parsed?.modelId === targetModelId
                })
            }
            if (matchIdx >= 0) {
                options[matchIdx] = { ...options[matchIdx], isCurrent: true }
            } else {
                const metaRow = (args.currentSourceId
                    ? args.models.find((row) => row.sourceId === args.currentSourceId)
                    : undefined)
                    ?? args.models.find((row) => {
                        const parsed = parseDshModelValue(row.modelId)
                        return (parsed?.modelId ?? row.modelId) === targetModelId
                    })
                // Only a row the catalog actually lists names a channel: an orphaned
                // current value must not become a phantom `src_…` channel.
                const fallbackSourceId = metaRow?.sourceId ?? undefined
                options.splice(1, 0, {
                    value: normalizedCurrent,
                    label: targetModelId,
                    ...(metaRow?.sourceName ? { group: metaRow.sourceName } : {}),
                    ...(fallbackSourceId ? { sourceId: fallbackSourceId } : {}),
                    ...(metaRow?.runtimeName ? { runtimeName: metaRow.runtimeName } : {}),
                    ...(metaRow?.protocol ? { protocol: metaRow.protocol } : {}),
                    isCurrent: true,
                })
            }
        }
    }

    if (args.showMoreLabel) {
        options.push({
            value: MODEL_PICKER_SHOW_MORE_VALUE,
            label: args.showMoreLabel,
            isMoreRow: true,
        })
    }

    return options
}

/**
 * Create-session model options for Claude (`auto` = Default). A saved model the
 * loaded catalog no longer offers stays selectable, labelled as such, so the
 * form never silently switches it to another model.
 */
export function getClaudeLaunchModelOptions(
    catalog: readonly ClaudeModelSummary[],
    selectedModel: string,
    notListedSuffix: string,
    otherModelsLabel: string,
    options?: {
        catalogRevision?: number
        formatUnavailableReason?: (reasonCode?: string) => string
    }
): Array<{ value: string; label: string; group?: string; disabled?: boolean; disabledReason?: string }> {
    const catalogOptions: ModelOption[] = options?.catalogRevision !== undefined
        ? catalog
            .filter((row) => row.value !== 'default')
            .map((row) => {
                const disabled = row.available === false
                return {
                    value: row.value,
                    label: row.displayName ?? row.value,
                    ...(row.sourceName ? { group: row.sourceName } : {}),
                    ...(row.sourceId ? { sourceId: row.sourceId } : {}),
                    ...(row.runtimeName ? { runtimeName: row.runtimeName } : {}),
                    ...(row.protocol ? { protocol: row.protocol } : {}),
                    ...(disabled ? {
                        disabled: true,
                        disabledReason: options.formatUnavailableReason?.(row.unavailableReason),
                    } : {}),
                }
            })
        : getClaudeCatalogOptions(catalog, otherModelsLabel)
    const selected = normalizeCurrentModel(selectedModel)
    const isGone = catalog.length > 0
        && selected !== null
        && !catalogOptions.some((option) => option.value === selected)

    return getClaudeModelOptions(selectedModel, catalogOptions).map((option) => ({
        value: option.value ?? 'auto',
        label: isGone && option.value === selected ? `${option.label} (${notListedSuffix})` : option.label,
        ...(option.group ? { group: option.group } : {}),
        ...(option.disabled ? { disabled: true } : {}),
        ...(option.disabledReason ? { disabledReason: option.disabledReason } : {}),
    }))
}

/** Catalog options with earlier versions under `otherModelsLabel`, as Claude Code's model sheet lists them. */
export function getClaudeCatalogOptions(catalog: readonly ClaudeModelSummary[], otherModelsLabel: string): ModelOption[] {
    return getClaudeModelChoices(catalog).map(({ value, label, section }) => (
        section === 'other' ? { value, label, group: otherModelsLabel } : { value, label }
    ))
}

function getAgyModelOptions(currentModel?: string | null, customOptions?: ModelOption[]): ModelOption[] {
    // The built-in list stands in until the machine answers. Neither list carries
    // a null entry: agy has no mid-session "back to default".
    const machineOptions = (customOptions ?? []).filter((option) => Boolean(option.value))
    const options = machineOptions.length > 0
        ? machineOptions
        : getAgyModelChoices(MODEL_OPTIONS.agy.filter((m) => m.value !== 'auto').map((m) => ({
            modelId: m.value, name: m.label
        }))).map((m) => ({ value: m.modelId, label: m.name }))
    // A session can be running a model the machine no longer lists. It stays
    // selectable; the lookup only keeps a known preset readable.
    return withCurrentModelOption(options, currentModel, getAgyModelLabel)
}

function getGeminiModelOptions(currentModel?: string | null): ModelOption[] {
    const options = MODEL_OPTIONS.gemini.map((m) => ({
        value: m.value === 'auto' ? null : m.value,
        label: m.label
    }))
    return withCurrentModelOption(options, currentModel)
}

function getNextGeminiModel(currentModel?: string | null): string | null {
    const options = getGeminiModelOptions(currentModel)
    const currentIndex = options.findIndex((o) => o.value === (currentModel ?? null))
    if (currentIndex === -1) {
        return options[0]?.value ?? null
    }
    return options[(currentIndex + 1) % options.length]?.value ?? null
}

export function getModelOptionsForFlavor(
    flavor: string | undefined | null,
    currentModel?: string | null,
    customOptions?: ModelOption[]
): ModelOption[] {
    // Berry's runtime model rail is retired: berry exposes no ACP
    // config-option or model-list face (spawn-time BERRY_AGENT_MODEL env is
    // the only lever, owned by the CLI agent), so no customOptions may ever
    // resurrect a picker for it — not even a stale catalog passed by mistake.
    if (flavor === 'berry') {
        return []
    }
    if (flavor === 'agy') {
        return getAgyModelOptions(currentModel, customOptions)
    }
    if (flavor === 'claude') {
        return getClaudeModelOptions(currentModel, customOptions)
    }
    if (customOptions && customOptions.length > 0) {
        if (flavor === 'cursor') {
            const normalizedCurrent = normalizeCurrentModel(currentModel)
            if (!normalizedCurrent || cursorCatalogCoversCurrentModel(customOptions, normalizedCurrent)) {
                return customOptions
            }
            return withCurrentModelOption(customOptions, currentModel)
        }
        if (customOptions.some((option) => option.isCurrent)) {
            return customOptions
        }
        return withCurrentModelOption(customOptions, currentModel)
    }
    if (flavor === 'gemini') {
        return getGeminiModelOptions(currentModel)
    }
    // OpenCode discovers models dynamically via the listOpencodeModels RPC. Until
    // those options arrive, render an empty list rather than the Claude fallback —
    // the latter would surface unrelated Claude models in an OpenCode session.
    if (flavor === 'opencode') {
        return []
    }
    // DSH is the same shape: its catalog arrives via the session's ACP model
    // metadata (SessionChat's dshModelOptions). While discovery is pending,
    // failed, or returned nothing, an empty list must win over the Claude
    // fallback — surfacing Claude presets in a DeepSeek session would let the
    // picker enqueue `sonnet`-style ids the ACP server rejects.
    if (flavor === 'dsh') {
        return []
    }
    // Codex's catalog is discovery-only (session/machine Codex models). While
    // it is loading, failed or empty, listing Claude presets would offer ids
    // the Codex app-server rejects; an empty list is the honest state.
    if (flavor === 'codex') {
        return []
    }
    // Hermes is the same shape: its catalog arrives via the session's ACP
    // config options (SessionChat's hermesModelOptions). An empty list must
    // win over the Claude fallback for the same reason. Berry has no runtime
    // model face at all (spawn-time BERRY_AGENT_MODEL env only), so it also
    // stays empty and never falls through to Claude presets. ZCode is the
    // same shape as hermes (session-scoped ListZcodeModels catalog, opaque
    // `providerId\modelId` values) — pending means empty, not Claude error.
    if (flavor === 'hermes' || flavor === 'berry' || flavor === 'zcode') {
        return []
    }
    if (flavor === 'cursor') {
        return withCurrentModelOption([{ value: 'auto', label: CURSOR_AUTO_MODEL_LABEL }], currentModel)
    }
    // Kimi has no predefined model list — show just the auto/default option.
    if (flavor === 'kimi') {
        return withCurrentModelOption([{ value: null, label: 'Default' }], currentModel)
    }
    if (flavor === 'copilot') {
        if (customOptions && customOptions.length > 0) {
            return withCurrentModelOption(customOptions, currentModel)
        }
        return withCurrentModelOption([{ value: null, label: 'Auto' }], currentModel)
    }
    if (flavor === 'grok') {
        return withCurrentModelOption([{ value: null, label: 'Default' }], currentModel)
    }
    // Pi model list is provided dynamically via piModels prop in SessionChat,
    // not through this function. Show just the auto/default option here to
    // prevent falling through to the Claude preset cycler (which would
    // surface unrelated Claude models and let set-session-config push
    // `sonnet`/`opus` ids into a Pi session).
    if (flavor === 'pi') {
        return withCurrentModelOption([{ value: null, label: 'Default' }], currentModel)
    }
    return getClaudeModelOptions(currentModel)
}

function isCycleableOption(option: ModelOption): boolean {
    return !option.disabled && !option.isMoreRow
}

function getNextSelectableModel(
    options: readonly ModelOption[],
    currentModel: string | null | undefined,
    preferNonNullOnMiss: boolean
): string | null {
    const selectable = options.filter(isCycleableOption)
    if (selectable.length === 0) {
        return normalizeCurrentModel(currentModel)
    }

    const normalizedCurrent = normalizeCurrentModel(currentModel) ?? null
    // Where the session stands: the row whose value it names, else the row the
    // list itself marks (a session whose model is not a value of the list).
    let currentIndex = options.findIndex((option) => !option.isMoreRow && option.value === normalizedCurrent)
    if (currentIndex === -1) {
        currentIndex = options.findIndex((option) => option.isCurrent && !option.isMoreRow)
    }

    if (currentIndex === -1) {
        return preferNonNullOnMiss
            ? (selectable.find((option) => option.value !== null)?.value ?? selectable[0]?.value ?? null)
            : (selectable[0]?.value ?? null)
    }

    for (let offset = 1; offset <= options.length; offset += 1) {
        const candidate = options[(currentIndex + offset) % options.length]
        if (candidate && isCycleableOption(candidate)) {
            return candidate.value
        }
    }
    return normalizeCurrentModel(currentModel)
}

export function getNextModelForFlavor(
    flavor: string | undefined | null,
    currentModel?: string | null,
    customOptions?: ModelOption[]
): string | null {
    // Berry: the runtime model rail is retired (spawn-time env lever only),
    // so the Ctrl/Cmd+M cycler must keep the current model no matter what
    // customOptions claim — even a stale catalog must not cycle ids the
    // session can no longer apply.
    if (flavor === 'berry') {
        return normalizeCurrentModel(currentModel)
    }
    if (flavor === 'agy') {
        const options = getAgyModelOptions(currentModel, customOptions)
        return getNextSelectableModel(options, currentModel, true)
    }
    if (flavor === 'claude') {
        const options = getClaudeModelOptions(currentModel, customOptions)
        return getNextSelectableModel(options, currentModel, false)
    }
    if (customOptions && customOptions.length > 0) {
        const options = getModelOptionsForFlavor(flavor, currentModel, customOptions)
        return getNextSelectableModel(options, currentModel, true)
    }
    if (flavor === 'gemini') {
        return getNextGeminiModel(currentModel)
    }
    // OpenCode discovers models dynamically via the listOpencodeModels RPC. Until
    // those options arrive, pressing the Ctrl/Cmd+M shortcut must not fall through
    // to the Claude preset cycler — that would post `sonnet`/`opus` into an
    // OpenCode session and the next turn would attempt `session/set_model` with a
    // Claude id. Keep the current model unchanged instead.
    if (flavor === 'opencode') {
        return normalizeCurrentModel(currentModel)
    }
    // DSH: same guard for the Ctrl/Cmd+M cycler — without the catalog the
    // shortcut must keep the current model, never cycle into Claude presets.
    if (flavor === 'dsh') {
        return normalizeCurrentModel(currentModel)
    }
    // Hermes: same guard — its catalog arrives via the session's ACP config
    // options; until then the shortcut keeps the current model. Berry has no
    // runtime catalog to wait for (spawn-time env lever only), so its cycler
    // keeps the current model permanently. ZCode matches hermes (session-
    // scoped catalog via ListZcodeModels).
    if (flavor === 'hermes' || flavor === 'berry' || flavor === 'zcode') {
        return normalizeCurrentModel(currentModel)
    }
    if (flavor === 'cursor') {
        return normalizeCurrentModel(currentModel)
    }
    if (flavor === 'kimi') {
        return normalizeCurrentModel(currentModel)
    }
    if (flavor === 'copilot') {
        return normalizeCurrentModel(currentModel)
    }
    if (flavor === 'grok') {
        return normalizeCurrentModel(currentModel)
    }
    // Pi model list is provided dynamically via piModels prop — pressing
    // Ctrl/Cmd+M must not fall through to the Claude preset cycler.
    if (flavor === 'pi') {
        return normalizeCurrentModel(currentModel)
    }
    return getNextClaudeComposerModel(currentModel)
}
