import { describe, expect, it } from 'vitest'
import {
    MODEL_PICKER_SHOW_MORE_VALUE,
    buildClaudeCatalogPickerOptions,
    buildDshCatalogPickerOptions,
    filterModelOptions,
    getClaudeCatalogOptions,
    getClaudeLaunchModelOptions,
    getModelOptionsForFlavor,
    getNextModelForFlavor,
    unreachableModelGroups,
} from './modelOptions'

describe('getModelOptionsForFlavor', () => {
    it('never offers the unsupported default reset in an active AGY session', () => {
        for (const currentModel of [null, 'auto']) {
            const options = getModelOptionsForFlavor('agy', currentModel)
            expect(options.length).toBeGreaterThan(0)
            expect(options.some((option) => option.value === null)).toBe(false)
        }

        const options = getModelOptionsForFlavor('agy', 'agy-custom-model')
        expect(options[0]).toEqual({ value: 'agy-custom-model', label: 'agy-custom-model' })
        expect(options.some((option) => option.value === null)).toBe(false)
    })

    it('offers the machine catalog in an AGY session instead of the built-in mirror', () => {
        const live = [
            { value: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
            { value: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)' }
        ]

        const options = getModelOptionsForFlavor('agy', 'gemini-3.8-flash-high', live)

        expect(options).toEqual(live)
        expect(options.some((option) => option.value === null)).toBe(false)
    })

    it('keeps the running AGY model selectable, and readable, when the machine catalog no longer lists it', () => {
        const live = [{ value: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' }]

        const options = getModelOptionsForFlavor('agy', 'gemini-3.5-flash-medium', live)

        expect(options[0]).toEqual({ value: 'gemini-3.5-flash-medium', label: 'Gemini 3.5 Flash (Medium)' })
        expect(options.some((option) => option.value === 'gemini-3.8-flash-high')).toBe(true)
    })

    it('falls back to the wire id for a running AGY model nobody has a label for', () => {
        const options = getModelOptionsForFlavor('agy', 'gemini-9.9-experimental', [
            { value: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' }
        ])

        expect(options[0]).toEqual({ value: 'gemini-9.9-experimental', label: 'gemini-9.9-experimental' })
    })

    it('falls back to the built-in AGY mirror until the machine catalog arrives', () => {
        const withoutCatalog = getModelOptionsForFlavor('agy', null, [])

        expect(withoutCatalog).toEqual(getModelOptionsForFlavor('agy', null))
        expect(withoutCatalog.length).toBeGreaterThan(0)
    })

    it('returns Gemini model options for gemini flavor', () => {
        const options = getModelOptionsForFlavor('gemini')
        expect(options[0]).toEqual({ value: null, label: 'Default' })
        expect(options.some((o) => o.value === 'gemini-3-flash-preview')).toBe(true)
        expect(options.some((o) => o.value === 'gemini-2.5-flash')).toBe(true)
    })

    it('returns Claude model options for claude flavor', () => {
        const options = getModelOptionsForFlavor('claude')
        expect(options).toEqual([
            { value: null, label: 'Default' },
            { value: 'opus', label: 'Opus' },
            { value: 'fable', label: 'Fable' },
            { value: 'sonnet', label: 'Sonnet' },
            { value: 'haiku', label: 'Haiku' },
        ])
    })

    it('uses the Claude catalog as the whole list, as the CLI picker shows it', () => {
        const options = getModelOptionsForFlavor('claude', null, [
            { value: 'opus', label: 'Opus 5.5' },
            { value: 'claude-opus-4-7', label: 'Opus 4.7' },
            { value: 'sonnet', label: 'Sonnet 5' },
        ])
        expect(options).toEqual([
            { value: null, label: 'Default' },
            { value: 'opus', label: 'Opus 5.5' },
            { value: 'claude-opus-4-7', label: 'Opus 4.7' },
            { value: 'sonnet', label: 'Sonnet 5' },
        ])
    })

    it('offers a 1M variant the CLI lists as its own row', () => {
        const options = getModelOptionsForFlavor('claude', null, [
            { value: 'opus[1m]', label: 'Opus (1M context)' },
            { value: 'claude-fable-5[1m]', label: 'Fable' },
            { value: 'sonnet', label: 'Sonnet' },
        ])
        expect(options).toEqual([
            { value: null, label: 'Default' },
            { value: 'opus[1m]', label: 'Opus (1M context)' },
            { value: 'claude-fable-5[1m]', label: 'Fable' },
            { value: 'sonnet', label: 'Sonnet' },
        ])
    })

    it('keeps the group of each Claude catalog option', () => {
        const options = getModelOptionsForFlavor('claude', null, [
            { value: 'opus', label: 'Opus 5.5' },
            { value: 'claude-opus-4-7', label: 'Opus 4.7', group: 'Other models' },
        ])
        expect(options).toEqual([
            { value: null, label: 'Default' },
            { value: 'opus', label: 'Opus 5.5' },
            { value: 'claude-opus-4-7', label: 'Opus 4.7', group: 'Other models' },
        ])
    })

    it('keeps a saved 1M alias the catalog does not list as the current model', () => {
        const options = getModelOptionsForFlavor('claude', 'opus[1m]', [
            { value: 'opus', label: 'Opus 5.5' },
        ])
        expect(options).toEqual([
            { value: null, label: 'Default' },
            { value: 'opus[1m]', label: 'opus[1m]' },
            { value: 'opus', label: 'Opus 5.5' },
        ])
    })

    it('keeps a pinned Claude model the catalog no longer lists selected', () => {
        const options = getModelOptionsForFlavor('claude', 'claude-opus-4-1', [
            { value: 'opus', label: 'Opus 5.5' },
        ])
        expect(options.slice(0, 3)).toEqual([
            { value: null, label: 'Default' },
            { value: 'claude-opus-4-1', label: 'claude-opus-4-1' },
            { value: 'opus', label: 'Opus 5.5' },
        ])
    })

    it('includes custom Gemini model from env/config in options', () => {
        const options = getModelOptionsForFlavor('gemini', 'gemini-custom-experiment')
        expect(options.some((o) => o.value === 'gemini-custom-experiment')).toBe(true)
    })

    it('does not duplicate a preset Gemini model', () => {
        const options = getModelOptionsForFlavor('gemini', 'gemini-2.5-flash')
        const flashCount = options.filter((o) => o.value === 'gemini-2.5-flash').length
        expect(flashCount).toBe(1)
    })

    it('includes the current custom model when it is missing from explicit options', () => {
        const options = getModelOptionsForFlavor('codex', 'gpt-legacy', [
            { value: 'gpt-5.5', label: 'GPT-5.5' }
        ])
        expect(options).toEqual([
            { value: 'gpt-legacy', label: 'gpt-legacy' },
            { value: 'gpt-5.5', label: 'GPT-5.5' }
        ])
    })

    it('returns only the supplied custom options for opencode flavor (no claude fallback)', () => {
        const options = getModelOptionsForFlavor('opencode', null, [
            { value: 'ollama/exaone:4.5-33b-q8', label: 'Ollama (SER8)/EXAONE 4.5 33B Q8' },
            { value: 'mlx/qwen3:0.6b', label: 'MLX/Qwen3 0.6B' }
        ])
        expect(options).toEqual([
            { value: 'ollama/exaone:4.5-33b-q8', label: 'Ollama (SER8)/EXAONE 4.5 33B Q8' },
            { value: 'mlx/qwen3:0.6b', label: 'MLX/Qwen3 0.6B' }
        ])
    })

    it('returns an empty list for opencode flavor before models are discovered (no claude fallback)', () => {
        const options = getModelOptionsForFlavor('opencode', null)
        expect(options).toEqual([])
    })

    it('returns an empty list for dsh flavor before the ACP catalog arrives (no claude fallback)', () => {
        // Covers pending, failed, and empty discovery — all three leave
        // customOptions undefined/empty and must not surface Claude presets.
        expect(getModelOptionsForFlavor('dsh', null)).toEqual([])
        expect(getModelOptionsForFlavor('dsh', '["deepseek-official","deepseek-flash"]', [])).toEqual([])
    })

    it('keeps the supplied dsh catalog options including the Default reset entry', () => {
        const options = getModelOptionsForFlavor('dsh', null, [
            { value: null, label: 'Default' },
            { value: '["deepseek-official","deepseek-flash"]', label: 'DeepSeek-V41-Flash' }
        ])
        expect(options).toEqual([
            { value: null, label: 'Default' },
            { value: '["deepseek-official","deepseek-flash"]', label: 'DeepSeek-V41-Flash' }
        ])
    })

    it('returns only default/current for cursor before models are discovered (no claude fallback)', () => {
        const options = getModelOptionsForFlavor('cursor', 'composer-2.5')
        expect(options).toEqual([
            { value: 'auto', label: 'Auto' },
            { value: 'composer-2.5', label: 'composer-2.5' }
        ])
    })

    it('returns dynamic cursor options when supplied', () => {
        const options = getModelOptionsForFlavor('cursor', null, [
            { value: 'composer-2.5', label: 'Composer 2.5' },
            { value: 'gpt-5.5-high-fast', label: 'GPT-5.5 High Fast' }
        ])
        expect(options).toEqual([
            { value: 'composer-2.5', label: 'Composer 2.5' },
            { value: 'gpt-5.5-high-fast', label: 'GPT-5.5 High Fast' }
        ])
    })

    it('does not inject raw wire id when dual picker base is already listed', () => {
        const wire = 'claude-opus-4-8[thinking=true,context=300k,effort=high,fast=false]'
        const options = getModelOptionsForFlavor('cursor', wire, [
            { value: 'auto', label: 'Auto' },
            { value: 'claude-opus-4-8', label: 'Claude Opus 4.8' },
            { value: 'composer-2.5', label: 'Composer 2.5' },
        ])
        expect(options).toEqual([
            { value: 'auto', label: 'Auto' },
            { value: 'claude-opus-4-8', label: 'Claude Opus 4.8' },
            { value: 'composer-2.5', label: 'Composer 2.5' },
        ])
    })

    it('injects unknown wire id only when catalog lacks base and wire', () => {
        const wire = 'claude-opus-4-9[effort=high,fast=false]'
        const options = getModelOptionsForFlavor('cursor', wire, [
            { value: 'auto', label: 'Auto' },
            { value: 'composer-2.5', label: 'Composer 2.5' },
        ])
        expect(options).toEqual([
            { value: 'auto', label: 'Auto' },
            { value: wire, label: wire },
            { value: 'composer-2.5', label: 'Composer 2.5' },
        ])
    })

    it('includes the current opencode model when it is missing from explicit options', () => {
        const options = getModelOptionsForFlavor('opencode', 'ollama/legacy', [
            { value: 'ollama/exaone:4.5-33b-q8', label: 'Ollama EXAONE' }
        ])
        expect(options).toEqual([
            { value: 'ollama/legacy', label: 'ollama/legacy' },
            { value: 'ollama/exaone:4.5-33b-q8', label: 'Ollama EXAONE' }
        ])
    })

    it('returns just the auto/default option for pi flavor (no Claude fallback)', () => {
        const options = getModelOptionsForFlavor('pi')
        expect(options).toEqual([{ value: null, label: 'Default' }])
    })

    it('keeps the current pi model in the options list when it is not auto', () => {
        const options = getModelOptionsForFlavor('pi', 'claude-sonnet-4-5')
        expect(options).toEqual([
            { value: null, label: 'Default' },
            { value: 'claude-sonnet-4-5', label: 'claude-sonnet-4-5' }
        ])
    })

    it('returns only default/current for grok without falling back to Claude models', () => {
        expect(getModelOptionsForFlavor('grok')).toEqual([
            { value: null, label: 'Default' }
        ])
        expect(getModelOptionsForFlavor('grok', 'grok-4.5')).toEqual([
            { value: null, label: 'Default' },
            { value: 'grok-4.5', label: 'grok-4.5' }
        ])
    })

    it('uses null for Copilot Auto with dynamic model options', () => {
        const options = getModelOptionsForFlavor('copilot', null, [
            { value: null, label: 'Auto' },
            { value: 'gpt-5.6', label: 'GPT-5.6' }
        ])

        expect(options).toEqual([
            { value: null, label: 'Auto' },
            { value: 'gpt-5.6', label: 'GPT-5.6' }
        ])
        expect(options.find((option) => option.value === null)?.label).toBe('Auto')
    })
})

describe('getClaudeLaunchModelOptions', () => {
    const catalog = [
        { value: 'default', displayName: 'Default (recommended)' },
        { value: 'opus', displayName: 'Opus 5.5' },
        { value: 'claude-opus-4-7', displayName: 'Opus 4.7' },
    ]

    it('offers the catalog choices with Default as auto and earlier versions under Other models', () => {
        expect(getClaudeLaunchModelOptions(catalog, 'auto', 'no longer listed', 'Other models')).toEqual([
            { value: 'auto', label: 'Default' },
            { value: 'opus', label: 'Opus 5.5' },
            { value: 'claude-opus-4-7', label: 'Opus 4.7', group: 'Other models' },
        ])
    })

    it('marks a saved model the catalog no longer lists instead of dropping it', () => {
        const options = getClaudeLaunchModelOptions(catalog, 'claude-opus-4-1', 'no longer listed', 'Other models')
        expect(options[1]).toEqual({ value: 'claude-opus-4-1', label: 'claude-opus-4-1 (no longer listed)' })
    })

    it('marks a saved 1M alias the catalog no longer lists, like any other model', () => {
        const options = getClaudeLaunchModelOptions(catalog, 'opus[1m]', 'no longer listed', 'Other models')
        expect(options[1]).toEqual({ value: 'opus[1m]', label: 'opus[1m] (no longer listed)' })
    })

    it('keeps a saved model selectable before the catalog arrives, without claiming it is gone', () => {
        const options = getClaudeLaunchModelOptions([], 'claude-opus-4-1', 'no longer listed', 'Other models')
        expect(options.slice(0, 3)).toEqual([
            { value: 'auto', label: 'Default' },
            { value: 'claude-opus-4-1', label: 'claude-opus-4-1' },
            { value: 'opus', label: 'Opus' },
        ])
    })
})

describe('getNextModelForFlavor', () => {
    it('cycles AGY null, auto, and unknown current values only to concrete models', () => {
        const firstConcrete = getModelOptionsForFlavor('agy').find((option) => option.value !== null)?.value
        expect(firstConcrete).toBeTruthy()
        expect(getNextModelForFlavor('agy', null)).toBe(firstConcrete)
        expect(getNextModelForFlavor('agy', 'auto')).toBe(firstConcrete)
        expect(getNextModelForFlavor('agy', 'agy-custom-model')).toBe(firstConcrete)
    })

    it('cycles through the machine catalog in an AGY session', () => {
        const live = [
            { value: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
            { value: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)' }
        ]

        expect(getNextModelForFlavor('agy', null, live)).toBe('gemini-3.8-flash-high')
        expect(getNextModelForFlavor('agy', 'gemini-3.8-flash-high', live)).toBe('gemini-3.8-flash-low')
        expect(getNextModelForFlavor('agy', 'gemini-3.8-flash-low', live)).toBe('gemini-3.8-flash-high')
    })

    it('cycles Gemini models', () => {
        const next = getNextModelForFlavor('gemini', null)
        expect(next).not.toBeNull()
    })

    it('cycles Claude models', () => {
        const next = getNextModelForFlavor('claude', null)
        expect(next).not.toBeNull()
    })

    it('cycles through the Claude catalog only', () => {
        const catalogOptions = [
            { value: 'opus', label: 'Opus 5.5' },
            { value: 'sonnet', label: 'Sonnet 5.5' }
        ]
        expect(getNextModelForFlavor('claude', 'opus', catalogOptions)).toBe('sonnet')
        expect(getNextModelForFlavor('claude', 'sonnet', catalogOptions)).toBeNull()
    })

    it('cycles explicit model options', () => {
        const next = getNextModelForFlavor('codex', 'gpt-5.5', [
            { value: 'gpt-5.5', label: 'GPT-5.5' },
            { value: 'gpt-5.4', label: 'GPT-5.4' }
        ])
        expect(next).toBe('gpt-5.4')
    })

    it('does not choose auto when cycling explicit Codex model options from an unknown current model', () => {
        const next = getNextModelForFlavor('codex', 'gpt-legacy', [
            { value: 'gpt-5.5', label: 'GPT-5.5' },
            { value: 'gpt-5.4', label: 'GPT-5.4' }
        ])
        expect(next).toBe('gpt-5.5')
    })

    it('keeps the current opencode model when the dynamic list has not loaded (undefined customOptions)', () => {
        const next = getNextModelForFlavor('opencode', 'ollama/exaone:4.5-33b-q8')
        expect(next).toBe('ollama/exaone:4.5-33b-q8')
    })

    it('keeps the current opencode model when the dynamic list is empty', () => {
        const next = getNextModelForFlavor('opencode', 'ollama/exaone:4.5-33b-q8', [])
        expect(next).toBe('ollama/exaone:4.5-33b-q8')
    })

    it('returns null for opencode without a current model and without dynamic options (no Claude fallback)', () => {
        const next = getNextModelForFlavor('opencode', null, [])
        expect(next).toBeNull()
    })

    it('keeps the current dsh model when the ACP catalog has not loaded (no Claude fallback)', () => {
        const flash = '["deepseek-official","deepseek-flash"]'
        expect(getNextModelForFlavor('dsh', flash)).toBe(flash)
        expect(getNextModelForFlavor('dsh', flash, [])).toBe(flash)
    })

    it('keeps the current hermes/berry model when the ACP catalog has not loaded (no Claude fallback)', () => {
        expect(getNextModelForFlavor('hermes', 'newapi:glm-5.3')).toBe('newapi:glm-5.3')
        expect(getNextModelForFlavor('berry', 'newapi/glm-5.3')).toBe('newapi/glm-5.3')
        expect(getModelOptionsForFlavor('hermes', null)).toEqual([])
        expect(getModelOptionsForFlavor('berry', null)).toEqual([])
    })

    it('never offers berry runtime model options, even from a stale customOptions catalog (rail retired)', () => {
        const staleCatalog = [
            { value: 'newapi/glm-5.3', label: 'GLM 5.3' },
            { value: 'newapi/deepseek-v4', label: 'DeepSeek V4' }
        ]
        // Berry's only model lever is the spawn-time BERRY_AGENT_MODEL env
        // (CLI-owned); the runtime picker/ListBerryModels rail is retired.
        expect(getModelOptionsForFlavor('berry', 'newapi/glm-5.3', staleCatalog)).toEqual([])
        expect(getNextModelForFlavor('berry', 'newapi/glm-5.3', staleCatalog)).toBe('newapi/glm-5.3')
        expect(getNextModelForFlavor('berry', null, staleCatalog)).toBeNull()
    })

    it('still offers hermes runtime model options from its ACP catalog (rail intact)', () => {
        const catalog = [
            { value: 'newapi:glm-5.3', label: 'GLM 5.3' },
            { value: 'newapi:glm-5.4', label: 'GLM 5.4' }
        ]
        expect(getModelOptionsForFlavor('hermes', 'newapi:glm-5.3', catalog)).toEqual([
            { value: 'newapi:glm-5.3', label: 'GLM 5.3' },
            { value: 'newapi:glm-5.4', label: 'GLM 5.4' }
        ])
        expect(getNextModelForFlavor('hermes', 'newapi:glm-5.3', catalog)).toBe('newapi:glm-5.4')
    })

    it('keeps the current zcode model when the ACP catalog has not loaded (no Claude fallback)', () => {
        expect(getNextModelForFlavor('zcode', 'zhipu\\glm-5.3')).toBe('zhipu\\glm-5.3')
        expect(getNextModelForFlavor('zcode', 'zhipu\\glm-5.3', [])).toBe('zhipu\\glm-5.3')
        expect(getModelOptionsForFlavor('zcode', null)).toEqual([])
    })

    it('offers zcode runtime model options from its session-scoped ACP catalog', () => {
        const catalog = [
            { value: 'zhipu\\glm-5.3', label: 'GLM 5.3' },
            { value: 'zhipu\\glm-5.4', label: 'GLM 5.4' }
        ]
        expect(getModelOptionsForFlavor('zcode', 'zhipu\\glm-5.3', catalog)).toEqual([
            { value: 'zhipu\\glm-5.3', label: 'GLM 5.3' },
            { value: 'zhipu\\glm-5.4', label: 'GLM 5.4' }
        ])
        expect(getNextModelForFlavor('zcode', 'zhipu\\glm-5.3', catalog)).toBe('zhipu\\glm-5.4')
        // The literal 'default' reset value normalizes onto the null Default
        // entry rather than surviving as a picker row.
        expect(getNextModelForFlavor('zcode', 'default', catalog)).toBe('zhipu\\glm-5.3')
    })

    it('keeps the current cursor model when the dynamic list has not loaded', () => {
        const next = getNextModelForFlavor('cursor', 'composer-2.5')
        expect(next).toBe('composer-2.5')
    })

    it('keeps the current pi model on cycle (no Claude fallback)', () => {
        // Pi has no predefined model list — Ctrl/Cmd+M must not cycle
        // through Claude presets, which would push sonnet/opus ids into
        // a Pi session via set-session-config.
        const next = getNextModelForFlavor('pi', 'claude-sonnet-4-5')
        expect(next).toBe('claude-sonnet-4-5')
    })

    it('keeps the current grok model on cycle (no Claude fallback)', () => {
        expect(getNextModelForFlavor('grok', 'grok-4.5')).toBe('grok-4.5')
    })

    it('resets a Copilot model to null when cycling to Auto', () => {
        expect(getNextModelForFlavor('copilot', 'gpt-5.6', [
            { value: null, label: 'Auto' },
            { value: 'gpt-5.6', label: 'GPT-5.6' }
        ])).toBeNull()
    })

    it('returns null for pi without a current model (no Claude fallback)', () => {
        const next = getNextModelForFlavor('pi', null)
        expect(next).toBeNull()
    })

    it('treats "auto" as null and returns null for pi (no Claude preset injection)', () => {
        // normalizeCurrentModel maps 'auto' to null; a Pi session whose UI
        // displays 'Auto' must not be switched to sonnet/opus by the
        // cycler shortcut.
        const next = getNextModelForFlavor('pi', 'auto')
        expect(next).toBeNull()
    })

    it('treats "default" as null and returns null for pi', () => {
        const next = getNextModelForFlavor('pi', 'default')
        expect(next).toBeNull()
    })

    it('treats empty/whitespace strings as null for pi (no Claude preset injection)', () => {
        expect(getNextModelForFlavor('pi', '')).toBeNull()
        expect(getNextModelForFlavor('pi', '   ')).toBeNull()
    })

    it('trims surrounding whitespace from the current pi model', () => {
        const next = getNextModelForFlavor('pi', '  claude-sonnet-4-5  ')
        expect(next).toBe('claude-sonnet-4-5')
    })

    it('keeps a kimi current model on cycle (no Claude fallback)', () => {
        expect(getNextModelForFlavor('kimi', 'kimi-k2-0711')).toBe('kimi-k2-0711')
        expect(getNextModelForFlavor('kimi', null)).toBeNull()
    })

    it('serves dynamic Kimi options to a running session with Default and aliases', () => {
        const options = getModelOptionsForFlavor('kimi', 'GLM-5.3-flash', [
            { value: null, label: 'Default' },
            { value: 'GLM-5.3-flash', label: 'thehive — thehive / GLM-5.3-flash' },
            { value: 'deepseek-v4.1-flash', label: 'thehive — thehive / hive-deepseek' }
        ])

        expect(options[0]).toEqual({ value: null, label: 'Default' })
        expect(options.map((option) => option.value)).toEqual([null, 'GLM-5.3-flash', 'deepseek-v4.1-flash'])

        // Cycling with a dynamic catalog moves through the discovered aliases.
        expect(getNextModelForFlavor('kimi', 'GLM-5.3-flash', [
            { value: null, label: 'Default' },
            { value: 'GLM-5.3-flash', label: 'thehive — GLM-5.3-flash' },
            { value: 'deepseek-v4.1-flash', label: 'thehive — deepseek-v4.1-flash' }
        ])).toBe('deepseek-v4.1-flash')
    })

    it('keeps a cursor current model on cycle (no Claude fallback)', () => {
        expect(getNextModelForFlavor('cursor', 'composer-2.5')).toBe('composer-2.5')
        expect(getNextModelForFlavor('cursor', null)).toBeNull()
    })

    it('keeps an opencode current model on cycle (no Claude fallback)', () => {
        expect(getNextModelForFlavor('opencode', 'ollama/legacy')).toBe('ollama/legacy')
        expect(getNextModelForFlavor('opencode', null)).toBeNull()
    })
})

describe('getModelOptionsForFlavor — pi normalize filter', () => {
    it('drops "auto" and renders just the default option for pi', () => {
        // 'auto' should be normalized to null, which equals the auto entry;
        // we must not produce a duplicate { value: null, label: 'auto' } row.
        const options = getModelOptionsForFlavor('pi', 'auto')
        expect(options).toEqual([{ value: null, label: 'Default' }])
    })

    it('drops "default" and renders just the default option for pi', () => {
        const options = getModelOptionsForFlavor('pi', 'default')
        expect(options).toEqual([{ value: null, label: 'Default' }])
    })

    it('drops empty/whitespace currentModel for pi', () => {
        expect(getModelOptionsForFlavor('pi', '')).toEqual([{ value: null, label: 'Default' }])
        expect(getModelOptionsForFlavor('pi', '   ')).toEqual([{ value: null, label: 'Default' }])
    })

    it('trims whitespace from a real current pi model', () => {
        const options = getModelOptionsForFlavor('pi', '  custom-model  ')
        expect(options).toEqual([
            { value: null, label: 'Default' },
            { value: 'custom-model', label: 'custom-model' }
        ])
    })
})

// The hub's shared model catalog answers the picker lists with a gateway per row,
// whether the machine can reach it, and which row the session is on.
describe('picker options from the hub model catalog', () => {
    const words = (code?: string) => code === 'http-401'
        ? 'Wrong key'
        : code === 'network' ? "This machine can't connect"
            : code === 'machine-offline' ? 'That machine is offline' : "This machine can't use it"

    const claudeRows = [
        { value: 'default', displayName: 'Default', sourceId: 'src_aaaaaaaa', sourceName: 'Home', available: true },
        { value: 'src_aaaaaaaa:glm-5.4[1m]', displayName: 'glm-5.4', sourceId: 'src_aaaaaaaa', sourceName: 'Home', available: true },
        { value: 'src_bbbbbbbb:qwen4-max', displayName: 'qwen4-max', sourceId: 'src_bbbbbbbb', sourceName: 'Company', available: true },
        { value: 'src_bbbbbbbb:qwen4-ultra', displayName: 'qwen4-ultra', sourceId: 'src_bbbbbbbb', sourceName: 'Company', available: false, unavailableReason: 'http-401' },
    ]

    const claudeOptions = (overrides: Partial<Parameters<typeof buildClaudeCatalogPickerOptions>[0]> = {}) => buildClaudeCatalogPickerOptions({
        models: claudeRows,
        catalogRevision: 7,
        otherModelsLabel: 'Other models',
        showMoreLabel: 'Show more models…',
        formatUnavailableReason: words,
        ...overrides,
    })

    it('groups the rows by gateway, in the order the hub gave them', () => {
        const options = claudeOptions()
        expect(options.map((option) => [option.value, option.group])).toEqual([
            [null, undefined],
            ['src_aaaaaaaa:glm-5.4[1m]', 'Home'],
            ['src_bbbbbbbb:qwen4-max', 'Company'],
            ['src_bbbbbbbb:qwen4-ultra', 'Company'],
            [MODEL_PICKER_SHOW_MORE_VALUE, undefined],
        ])
    })

    it('greys out a row the machine cannot reach and says why', () => {
        const far = claudeOptions().find((option) => option.value === 'src_bbbbbbbb:qwen4-ultra')
        expect(far).toMatchObject({ disabled: true, disabledReason: 'Wrong key' })
        expect(claudeOptions().find((option) => option.value === 'src_aaaaaaaa:glm-5.4[1m]')).not.toHaveProperty('disabled')
    })

    it('greys out every model of a gateway while the machine holding its key is away, saying that and not a wrong key', () => {
        const options = claudeOptions({ models: claudeRows.map((row, index) => (index >= 2 ? { ...row, available: false, unavailableReason: 'machine-offline' } : row)) })
        expect(options.filter((option) => option.disabled).map((option) => option.value)).toEqual([
            'src_bbbbbbbb:qwen4-max', 'src_bbbbbbbb:qwen4-ultra',
        ])
        expect(options[2]?.disabledReason).toBe('That machine is offline')
        // The create form says the same.
        const launch = getClaudeLaunchModelOptions(claudeRows.slice(1).map((row, index) => (index >= 1 ? { ...row, available: false, unavailableReason: 'machine-offline' } : row)), 'auto', 'no longer listed', 'Other models', { catalogRevision: 7, formatUnavailableReason: words })
        expect(launch[2]?.disabledReason).toBe('That machine is offline')
    })

    it('takes the row the hub marks as the current one', () => {
        const options = claudeOptions({ models: claudeRows.map((row, index) => (index === 3 ? { ...row, isCurrent: true } : row)) })
        expect(options.filter((option) => option.isCurrent)).toHaveLength(1)
        expect(options.find((option) => option.isCurrent)?.value).toBe('src_bbbbbbbb:qwen4-ultra')
    })

    it('matches the current row by value when the hub marks none', () => {
        const options = claudeOptions({ currentModel: 'src_bbbbbbbb:qwen4-max' })
        expect(options.find((option) => option.isCurrent)?.value).toBe('src_bbbbbbbb:qwen4-max')
        // No model on the session: the Default row is where it stands.
        expect(claudeOptions({ currentModel: null }).find((option) => option.isCurrent)?.value).toBeNull()
    })

    it('matches by gateway and model when the session names the model without its gateway', () => {
        const options = claudeOptions({ currentModel: 'qwen4-max', currentSourceId: 'src_bbbbbbbb' })
        expect(options.find((option) => option.isCurrent)?.value).toBe('src_bbbbbbbb:qwen4-max')
    })

    it('keeps a current model the list does not have as a row of its own', () => {
        const options = claudeOptions({ currentModel: 'glm-9', currentSourceId: 'src_aaaaaaaa' })
        expect(options[1]).toEqual({ value: 'src_aaaaaaaa:glm-9', label: 'glm-9', group: 'Home', sourceId: 'src_aaaaaaaa', isCurrent: true })
    })

    it('ends with the show-more row, and leaves it out when none is asked for', () => {
        expect(claudeOptions().at(-1)).toMatchObject({ value: MODEL_PICKER_SHOW_MORE_VALUE, label: 'Show more models…', isMoreRow: true })
        const without = claudeOptions({ showMoreLabel: undefined })
        expect(without.some((option) => option.isMoreRow)).toBe(false)
    })

    it('is the old list, untouched, when the hub did not answer from the catalog', () => {
        const rows = [
            { value: 'opus', displayName: 'Opus 5.5' },
            { value: 'claude-opus-4-7', displayName: 'Opus 4.7' },
        ]
        expect(buildClaudeCatalogPickerOptions({ models: rows, otherModelsLabel: 'Other models', showMoreLabel: 'Show more models…', formatUnavailableReason: words }))
            .toEqual(getClaudeCatalogOptions(rows, 'Other models'))
    })

    it('hands a chosen model back exactly as the list gave it', () => {
        const options = claudeOptions()
        const shown = getModelOptionsForFlavor('claude', 'src_aaaaaaaa:glm-5.4[1m]', options)
        expect(shown.map((option) => option.value)).toEqual(options.map((option) => option.value))
        expect(shown.at(-1)?.isMoreRow).toBe(true)
    })

    it('skips the greyed rows and the show-more row when cycling', () => {
        const options = claudeOptions({ currentModel: 'src_bbbbbbbb:qwen4-max' })
        expect(getNextModelForFlavor('claude', 'src_bbbbbbbb:qwen4-max', options)).toBeNull()
        expect(getNextModelForFlavor('claude', null, options)).toBe('src_aaaaaaaa:glm-5.4[1m]')
        expect(getNextModelForFlavor('claude', 'src_aaaaaaaa:glm-5.4[1m]', options)).toBe('src_bbbbbbbb:qwen4-max')
    })

    it('cycles from the row the hub marks as current when the session names no row of the list', () => {
        // The session says `qwen4-max`, which is not a value of the list; the hub says which row it is.
        const options = claudeOptions({ models: claudeRows.map((row, index) => (index === 1 ? { ...row, isCurrent: true } : row)) })
        expect(getNextModelForFlavor('claude', 'qwen4-max', options)).toBe('src_bbbbbbbb:qwen4-max')
    })

    const dshRows = [
        { modelId: '["deepseek-official","glm-5.4"]', name: 'GLM-5.4', sourceId: 'src_aaaaaaaa', sourceName: 'Home', available: true },
        { modelId: '["berry-bbbbbbbb","qwen4-max"]', name: 'qwen4-max', sourceId: 'src_bbbbbbbb', sourceName: 'Company', available: true },
        { modelId: '["berry-bbbbbbbb","qwen4-ultra"]', name: 'qwen4-ultra', sourceId: 'src_bbbbbbbb', sourceName: 'Company', available: false, unavailableReason: 'network' },
    ]

    const dshOptions = (overrides: Partial<Parameters<typeof buildDshCatalogPickerOptions>[0]> = {}) => buildDshCatalogPickerOptions({
        models: dshRows,
        catalogRevision: 7,
        showMoreLabel: 'Show more models…',
        formatUnavailableReason: words,
        ...overrides,
    })

    it('lists the DSH rows by gateway, greyed where the machine cannot connect, with show-more last', () => {
        const options = dshOptions()!
        expect(options).toHaveLength(5)
        // No model on the session: the Default row is where it stands.
        expect(options[0]).toEqual({ value: null, label: 'Default', isCurrent: true })
        expect(options.slice(1, 4).map((option) => [option.value, option.group, option.disabled])).toEqual([
            ['["deepseek-official","glm-5.4"]', 'Home', undefined],
            ['["berry-bbbbbbbb","qwen4-max"]', 'Company', undefined],
            ['["berry-bbbbbbbb","qwen4-ultra"]', 'Company', true],
        ])
        expect(options[3]?.disabledReason).toBe("This machine can't connect")
        expect(options[4]).toMatchObject({ value: MODEL_PICKER_SHOW_MORE_VALUE, isMoreRow: true })
    })

    it('matches the current DSH row by its tuple, by gateway and model, or keeps it as its own row', () => {
        expect(dshOptions({ currentModel: '["berry-bbbbbbbb","qwen4-max"]' })!.find((option) => option.isCurrent)?.value)
            .toBe('["berry-bbbbbbbb","qwen4-max"]')
        expect(dshOptions({ currentModel: '["some-other-route","qwen4-max"]', currentSourceId: 'src_bbbbbbbb' })!.find((option) => option.isCurrent)?.value)
            .toBe('["berry-bbbbbbbb","qwen4-max"]')
        const kept = dshOptions({ currentModel: '["deepseek-official","glm-5.3"]', currentSourceId: 'src_aaaaaaaa' })
        expect(kept?.[1]).toMatchObject({ value: '["deepseek-official","glm-5.3"]', label: 'glm-5.3', isCurrent: true })
        expect(kept?.at(-1)?.isMoreRow).toBe(true)
    })

    it('marks the matching model row when the session names a merged-away source id, without a phantom row', () => {
        const rows = [
            { modelId: '["berry-6828359b","gemini-4-neon"]', name: 'gemini-4-neon', sourceId: 'src_6828359b', sourceName: '模型网关-agy', sourceRuntime: '办公机', sourceProtocol: 'google-generative-ai', available: true },
            { modelId: '["berry-6828359b","gemini-4-hydrogen"]', name: 'gemini-4-hydrogen', sourceId: 'src_6828359b', sourceName: '模型网关-agy', sourceRuntime: '办公机', sourceProtocol: 'google-generative-ai', available: true },
        ]
        const options = buildDshCatalogPickerOptions({
            models: rows,
            catalogRevision: 7,
            currentModel: '["berry-ce0e0f96","gemini-4-neon"]',
            currentSourceId: 'src_ce0e0f96',
            formatUnavailableReason: words,
        })!
        expect(options).toHaveLength(3)
        expect(options.map((option) => option.label)).toEqual(['Default', 'gemini-4-neon', 'gemini-4-hydrogen'])
        expect(options[1]).toMatchObject({ isCurrent: true, group: '模型网关-agy', sourceId: 'src_6828359b', sourceRuntime: '办公机' })
    })

    it('gives a kept current model the source metadata of the row that names its source or model', () => {
        const options = buildDshCatalogPickerOptions({
            models: dshRows,
            catalogRevision: 7,
            currentModel: '["old-route","qwen4-missing"]',
            currentSourceId: 'src_bbbbbbbb',
            formatUnavailableReason: words,
        })!
        // The synthetic row gets the source's heading, so it never makes a
        // `src_…` channel of its own.
        expect(options.find((option) => option.value === '["old-route","qwen4-missing"]')).toMatchObject({
            isCurrent: true,
            group: 'Company',
            sourceId: 'src_bbbbbbbb',
        })
        // A renamed route naming a model that is in the list marks that row instead.
        const renamed = buildDshCatalogPickerOptions({
            models: dshRows,
            catalogRevision: 7,
            currentModel: '["old-route","qwen4-max"]',
            currentSourceId: 'src_bbbbbbbb',
            formatUnavailableReason: words,
        })!
        expect(renamed.find((option) => option.isCurrent)?.value).toBe('["berry-bbbbbbbb","qwen4-max"]')
        expect(renamed).toHaveLength(4)
        expect(options.some((option) => option.group === undefined && option.sourceId !== undefined)).toBe(false)
    })

    it('is the old DSH list when the hub did not answer from the catalog', () => {
        expect(buildDshCatalogPickerOptions({ models: dshRows, formatUnavailableReason: words })).toEqual([
            { value: null, label: 'Default' },
            { value: '["deepseek-official","glm-5.4"]', label: 'GLM-5.4' },
            { value: '["berry-bbbbbbbb","qwen4-max"]', label: 'qwen4-max' },
            { value: '["berry-bbbbbbbb","qwen4-ultra"]', label: 'qwen4-ultra' },
        ])
        expect(buildDshCatalogPickerOptions({ models: [], formatUnavailableReason: words })).toBeUndefined()
    })

    it('cycles DSH past the greyed row and the show-more row', () => {
        const options = dshOptions()!
        expect(getNextModelForFlavor('dsh', '["berry-bbbbbbbb","qwen4-max"]', options)).toBeNull()
        expect(getNextModelForFlavor('dsh', null, options)).toBe('["deepseek-official","glm-5.4"]')
    })

    it('gives the create form the same greyed rows, without a show-more row', () => {
        const rows = claudeRows.slice(1)
        const options = getClaudeLaunchModelOptions(rows, 'auto', 'no longer listed', 'Other models', { catalogRevision: 7, formatUnavailableReason: words })
        expect(options).toHaveLength(4)
        expect(options.map((option) => option.value)).toEqual([
            'auto', 'src_aaaaaaaa:glm-5.4[1m]', 'src_bbbbbbbb:qwen4-max', 'src_bbbbbbbb:qwen4-ultra',
        ])
        expect(options[3]).toMatchObject({ group: 'Company', disabled: true, disabledReason: 'Wrong key' })
    })
})

describe('unreachableModelGroups', () => {
    const words = (reason?: string) => reason === 'network' ? "This machine can't connect"
        : reason === 'machine-offline' ? 'That machine is offline' : "This machine can't use it"

    it('names the groups in which no model can be used, with how many each holds and why, and no other', () => {
        const options = buildDshCatalogPickerOptions({
            catalogRevision: 3,
            formatUnavailableReason: words,
            models: [
                { modelId: '["deepseek-official","glm-5.3"]', name: 'GLM 5.3', sourceId: 'src_aaaaaaaa', sourceName: 'Home' },
                { modelId: '["gwB","s1"]', name: 's1', sourceId: 'src_bbbbbbbb', sourceName: 'Gateway B', available: false, unavailableReason: 'network' },
                { modelId: '["gwB","s2"]', name: 's2', sourceId: 'src_bbbbbbbb', sourceName: 'Gateway B', available: false, unavailableReason: 'network' },
                // A route of the machine's own that is no gateway of the list: it belongs to a group all the same.
                { modelId: '["local-proxy","k1"]', name: 'k1', sourceName: 'A proxy on this machine' },
                { modelId: '["berry-cccccccc","m1"]', name: 'm1', sourceId: 'src_cccccccc', sourceName: 'Vendor', available: true },
                { modelId: '["berry-cccccccc","m2"]', name: 'm2', sourceId: 'src_cccccccc', sourceName: 'Vendor', available: false, unavailableReason: 'http-404' },
            ],
            showMoreLabel: 'Show more models…',
        })!
        expect(options.map((option) => [option.group ?? null, option.disabled === true])).toEqual([
            [null, false], ['Home', false], ['Gateway B', true], ['Gateway B', true], ['A proxy on this machine', false], ['Vendor', false], ['Vendor', true], [null, false],
        ])
        expect([...unreachableModelGroups(options)]).toEqual([['Gateway B', { count: 2, reason: "This machine can't connect" }]])
        expect(unreachableModelGroups([]).size).toBe(0)
    })

    it('says the one reason a gateway gives while the machine holding its key is away, and nothing when its rows disagree', () => {
        // Every model of Gateway B goes through the machine that holds its key; with that machine offline, all are greyed for the same reason.
        const away = buildClaudeCatalogPickerOptions({
            catalogRevision: 3,
            otherModelsLabel: 'Other models',
            formatUnavailableReason: words,
            models: [
                { value: 'default', displayName: 'Default', sourceId: 'src_aaaaaaaa', sourceName: 'Home', available: true },
                { value: 'src_bbbbbbbb:qwen4-max', displayName: 'qwen4-max', sourceId: 'src_bbbbbbbb', sourceName: 'Company', available: false, unavailableReason: 'machine-offline' },
                { value: 'src_bbbbbbbb:qwen4-ultra', displayName: 'qwen4-ultra', sourceId: 'src_bbbbbbbb', sourceName: 'Company', available: false, unavailableReason: 'machine-offline' },
            ],
        })
        expect([...unreachableModelGroups(away)]).toEqual([['Company', { count: 2, reason: 'That machine is offline' }]])

        const mixed = buildClaudeCatalogPickerOptions({
            catalogRevision: 3,
            otherModelsLabel: 'Other models',
            formatUnavailableReason: words,
            models: [
                { value: 'default', displayName: 'Default', sourceId: 'src_aaaaaaaa', sourceName: 'Home', available: true },
                { value: 'src_bbbbbbbb:qwen4-max', displayName: 'qwen4-max', sourceId: 'src_bbbbbbbb', sourceName: 'Company', available: false, unavailableReason: 'machine-offline' },
                { value: 'src_bbbbbbbb:qwen4-ultra', displayName: 'qwen4-ultra', sourceId: 'src_bbbbbbbb', sourceName: 'Company', available: false, unavailableReason: 'http-401' },
            ],
        })
        expect([...unreachableModelGroups(mixed)]).toEqual([['Company', { count: 2, reason: null }]])
    })
})


describe('filterModelOptions', () => {
    const options = [
        { value: null, label: 'Default' },
        { value: 'berry-aaaa1111:m-1', label: 'Vendor M 1', group: 'Gateway One', isCurrent: true },
        { value: 'berry-bbbb2222:m-1', label: 'vendor m 1 (second)', group: 'Gateway Two', disabled: true, disabledReason: 'That machine is offline' },
        { value: MODEL_PICKER_SHOW_MORE_VALUE, label: 'Show more models…', isMoreRow: true },
    ]

    it('leaves the list as it is while nothing is typed', () => {
        expect(filterModelOptions(options, '')).toEqual(options)
        expect(filterModelOptions(options, '   ')).toEqual(options)
        expect(filterModelOptions([], 'x')).toEqual([])
    })

    it('matches a model or a gateway, either way round in case', () => {
        expect(filterModelOptions(options, 'VENDOR').map((option) => option.label)).toEqual(['Vendor M 1', 'vendor m 1 (second)', 'Show more models…'])
        expect(filterModelOptions(options, ' gateway two ').map((option) => option.label)).toEqual(['vendor m 1 (second)', 'Show more models…'])
    })

    it('drops "Default" while filtering, keeps a greyed row that matches, and always keeps "Show more models…"', () => {
        const two = filterModelOptions(options, 'two')
        expect(two.map((option) => option.label)).toEqual(['vendor m 1 (second)', 'Show more models…'])
        expect(two[0]?.disabled).toBe(true)
        expect(filterModelOptions(options, 'nothing like this')).toEqual([options[3]])
    })
})
