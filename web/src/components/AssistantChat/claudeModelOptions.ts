import { CLAUDE_MODEL_PRESETS, getClaudeModelLabel } from '@berry/protocol'

export type ClaudeComposerModelOption = {
    value: string | null
    label: string
    /** Heading the option is listed under; ungrouped options come first. */
    group?: string
    /** Gateway id when this option came from the hub's model catalog. */
    sourceId?: string
    /** Agent Runtime / machine name serving this channel (e.g. "Mac Home", "办公机"). */
    runtimeName?: string
    /** Wire protocol spoken to this channel (e.g. "anthropic-messages", "openai-responses", "google-generative-ai"). */
    protocol?: string
    /** True when the session's machine cannot reach this model's gateway. */
    disabled?: boolean
    /** Plain-language reason shown beside a disabled row. */
    disabledReason?: string
    /** True when the hub (or metadata fallback) marks this row as the active model. */
    isCurrent?: boolean
    /** True for the trailing "Show more models…" row that opens the catalog dialog. */
    isMoreRow?: boolean
    /** Reserved capability flag; when set, the picker shows a vision pill. */
    supportsVision?: boolean
}

function normalizeClaudeComposerModel(model?: string | null): string | null {
    const trimmedModel = model?.trim()
    if (!trimmedModel || trimmedModel === 'auto' || trimmedModel === 'default') {
        return null
    }

    return trimmedModel
}

export function getClaudeComposerModelOptions(currentModel?: string | null): ClaudeComposerModelOption[] {
    const normalizedCurrentModel = normalizeClaudeComposerModel(currentModel)
    const options: ClaudeComposerModelOption[] = [
        { value: null, label: 'Default' }
    ]

    if (
        normalizedCurrentModel
        && !CLAUDE_MODEL_PRESETS.includes(normalizedCurrentModel as typeof CLAUDE_MODEL_PRESETS[number])
    ) {
        options.push({
            value: normalizedCurrentModel,
            label: getClaudeModelLabel(normalizedCurrentModel) ?? normalizedCurrentModel
        })
    }

    options.push(...CLAUDE_MODEL_PRESETS.map((model) => ({
        value: model,
        label: getClaudeModelLabel(model) ?? model
    })))

    return options
}

export function getNextClaudeComposerModel(currentModel?: string | null): string | null {
    const normalizedCurrentModel = normalizeClaudeComposerModel(currentModel)
    const options = getClaudeComposerModelOptions(normalizedCurrentModel)
    const currentIndex = options.findIndex((option) => option.value === normalizedCurrentModel)

    if (currentIndex === -1) {
        return options[0]?.value ?? null
    }

    return options[(currentIndex + 1) % options.length]?.value ?? null
}
