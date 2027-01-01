import { effortIntensityRank, requiresRuntimeEffortOptions, sortEffortOptions, usesFixedEffortOptions } from '@berry/protocol'

export type CodexComposerReasoningEffortOption = {
    value: string | null
    label: string
}

export type ComposerReasoningEffortSourceOption = {
    value: string
    name?: string
}

const CODEX_REASONING_EFFORT_PRESETS = ['low', 'medium', 'high', 'xhigh'] as const
const CODEX_REASONING_EFFORT_LABELS: Record<string, string> = {
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'XHigh',
    max: 'Max',
    ultra: 'Ultra'
}

// DSH advertises a single session-wide `reasoning_effort` config option
// (category thought_level). Its stock deepseek adapter always declares a
// default effort, so the option lists the four explicit levels and never ""
// — sending "" is rejected. The static presets below stand in only until the
// live option arrives; they carry no Default row on purpose.
// The provider-default '' entry maps to the null Default option, so only
// explicit levels are listed here.
export const DSH_REASONING_EFFORT_PRESETS = ['off', 'low', 'high', 'max'] as const

/** Source options for SessionChat's dsh picker while the live option is undiscovered. */
export function getDshReasoningEffortSourceOptions(): ComposerReasoningEffortSourceOption[] {
    return DSH_REASONING_EFFORT_PRESETS.map((value) => ({ value }))
}

// Hermes exposes the same `reasoning_effort` config option (category
// thought_level) with the fuller value set none/minimal/low/medium/high/
// xhigh/max/ultra plus 'default' meaning "reset to the provider default".
// The composer maps the null Default entry onto 'default'; dsh's 'off'
// level corresponds to hermes's 'none', so it labels as "Off" too.
export const HERMES_REASONING_EFFORT_PRESETS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const
const HERMES_REASONING_EFFORT_LABELS: Record<string, string> = {
    none: 'Off',
    minimal: 'Minimal',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'XHigh',
    max: 'Max',
    ultra: 'Ultra'
}

/** Source options for SessionChat's hermes picker (mirrors what the agent's config option advertises). */
export function getHermesReasoningEffortSourceOptions(): ComposerReasoningEffortSourceOption[] {
    return HERMES_REASONING_EFFORT_PRESETS.map((value) => ({
        value,
        name: HERMES_REASONING_EFFORT_LABELS[value]
    }))
}

function normalizeCodexComposerReasoningEffort(effort?: string | null): string | null {
    const trimmedEffort = effort?.trim().toLowerCase()
    if (!trimmedEffort || trimmedEffort === 'default') {
        return null
    }

    return trimmedEffort
}

function formatCodexReasoningEffortLabel(effort: string): string {
    return CODEX_REASONING_EFFORT_LABELS[effort as keyof typeof CODEX_REASONING_EFFORT_LABELS]
        ?? `${effort.charAt(0).toUpperCase()}${effort.slice(1)}`
}

export function sortReasoningEffortOptions<T extends { value: string }>(options: readonly T[]): T[] {
    return options
        .map((option, index) => ({
            option,
            index,
            rank: effortIntensityRank(option.value)
        }))
        .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index))
        .map((entry) => entry.option)
}

function buildDynamicReasoningEffortOptions(
    currentEffort: string | null,
    dynamicOptions: ComposerReasoningEffortSourceOption[],
    options: { defaultEntry: boolean } = { defaultEntry: true }
): CodexComposerReasoningEffortOption[] {
    const explicitOptions: CodexComposerReasoningEffortOption[] = dynamicOptions
        .filter((option) => normalizeCodexComposerReasoningEffort(option.value) !== null)
        .map((option) => ({
            value: option.value,
            label: option.name ?? formatCodexReasoningEffortLabel(option.value)
        }))
    const optionValues = new Set(explicitOptions.map((option) => option.value?.trim().toLowerCase()))
    if (currentEffort && !optionValues.has(currentEffort)) {
        explicitOptions.push({
            value: currentEffort,
            label: formatCodexReasoningEffortLabel(currentEffort)
        })
    }
    // Sort AFTER merging `currentEffort` so an out-of-preset value like `max`
    // or `ultra` lands in its scientific intensity slot (never before `low`).
    const sortedExplicit = sortEffortOptions(explicitOptions)
    return options.defaultEntry
        ? [{ value: null, label: 'Default' }, ...sortedExplicit]
        : sortedExplicit
}

export function getCodexComposerReasoningEffortOptions(
    currentEffort?: string | null,
    flavor?: string | null,
    dynamicOptions?: ComposerReasoningEffortSourceOption[] | null
): CodexComposerReasoningEffortOption[] {
    const normalizedCurrentEffort = normalizeCodexComposerReasoningEffort(currentEffort)

    if (requiresRuntimeEffortOptions(flavor)) {
        if (!dynamicOptions || dynamicOptions.length === 0) {
            return []
        }
        return buildDynamicReasoningEffortOptions(normalizedCurrentEffort, dynamicOptions)
    }

    if (usesFixedEffortOptions(flavor) || flavor === 'dsh') {
        // For DSH the live list describes the CURRENT model: empty means the model has
        // no thought levels (nothing to pick), undefined means undiscovered
        // (the static presets stand in). dsh's stock adapter always declares a
        // default effort, so "" is not a selectable level and the Default row
        // only exists when the live list actually offers it.
        if (flavor === 'dsh' && dynamicOptions && dynamicOptions.length === 0) {
            return []
        }
        const sourceOptions = dynamicOptions && dynamicOptions.length > 0
            ? dynamicOptions
            : getDshReasoningEffortSourceOptions()
        return buildDynamicReasoningEffortOptions(normalizedCurrentEffort, sourceOptions, {
            defaultEntry: sourceOptions.some((option) => option.value === '')
        })
    }

    if (flavor === 'hermes') {
        // Hermes has a fixed thought_level value set too (the fuller
        // none…ultra vocabulary); same prefer-discovered-else-presets rule.
        const sourceOptions = dynamicOptions && dynamicOptions.length > 0
            ? dynamicOptions
            : getHermesReasoningEffortSourceOptions()
        return buildDynamicReasoningEffortOptions(normalizedCurrentEffort, sourceOptions)
    }

    if (dynamicOptions && dynamicOptions.length > 0) {
        return buildDynamicReasoningEffortOptions(normalizedCurrentEffort, dynamicOptions)
    }

    const explicitOptions: CodexComposerReasoningEffortOption[] = CODEX_REASONING_EFFORT_PRESETS.map((effort) => ({
        value: effort,
        label: CODEX_REASONING_EFFORT_LABELS[effort]
    }))
    if (
        normalizedCurrentEffort
        && !(CODEX_REASONING_EFFORT_PRESETS as readonly string[]).includes(normalizedCurrentEffort)
    ) {
        explicitOptions.push({
            value: normalizedCurrentEffort,
            label: formatCodexReasoningEffortLabel(normalizedCurrentEffort)
        })
    }
    return [{ value: null, label: 'Default' }, ...sortEffortOptions(explicitOptions)]
}
