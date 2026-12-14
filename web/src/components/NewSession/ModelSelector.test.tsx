import { describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'

vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({ t: (key: string) => key }),
}))

import { ModelSelector } from './ModelSelector'

const baseProps = {
    agent: 'pi' as const,
    model: 'auto',
    isDisabled: false,
    onModelChange: vi.fn(),
}

describe('ModelSelector', () => {
    it('renders provider-grouped options as optgroups', () => {
        const { container } = render(
            <ModelSelector
                {...baseProps}
                options={[
                    { value: 'auto', label: 'Default' },
                    { value: 'openai-codex/gpt-5.6-sol', label: 'gpt-5.6-sol', group: 'Openai-codex' },
                    { value: 'opencode-go/gpt-5.6-sol', label: 'gpt-5.6-sol', group: 'Opencode-go' },
                ]}
            />
        )
        const groups = container.querySelectorAll('optgroup')
        expect(groups).toHaveLength(2)
        expect(groups[0]?.getAttribute('label')).toBe('Openai-codex')
        expect(groups[1]?.getAttribute('label')).toBe('Opencode-go')
        // Identical labels from different providers stay distinct options.
        expect(container.querySelectorAll('option')).toHaveLength(3)
    })

    it('renders ungrouped options as plain options', () => {
        const { container } = render(
            <ModelSelector
                {...baseProps}
                options={[
                    { value: 'auto', label: 'Default' },
                    { value: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' },
                ]}
            />
        )
        expect(container.querySelectorAll('optgroup')).toHaveLength(0)
        expect(container.querySelectorAll('option')).toHaveLength(2)
    })

    it('renders nothing when options are empty', () => {
        const { container } = render(<ModelSelector {...baseProps} options={[]} />)
        expect(container.querySelector('select')).toBeNull()
    })

    it('lists a model the machine cannot reach as disabled, with the reason, under its gateway', () => {
        // From the hub's model catalog: rows carry their gateway, and the ones this machine cannot use are disabled.
        const { container } = render(
            <ModelSelector
                {...baseProps}
                options={[
                    { value: 'auto', label: 'Default' },
                    { value: '["deepseek-official","glm-5.4"]', label: 'GLM-5.4', group: 'Home gateway' },
                    { value: '["berry-bbbbbbbb","qwen4-max"]', label: 'qwen4-max', group: 'Company gateway', disabled: true, disabledReason: "This machine can't connect" },
                ]}
            />
        )
        const groups = container.querySelectorAll('optgroup')
        expect(groups[0]?.getAttribute('label')).toBe('Home gateway')
        expect(groups[1]?.getAttribute('label')).toBe('Company gateway')
        const options = Array.from(container.querySelectorAll('option'))
        expect(options.map((option) => option.value)).toEqual([
            'auto', '["deepseek-official","glm-5.4"]', '["berry-bbbbbbbb","qwen4-max"]',
        ])
        expect(options[2]?.disabled).toBe(true)
        expect(options[2]?.textContent).toBe("qwen4-max (This machine can't connect)")
        expect(options[1]?.disabled).toBe(false)
    })
})
