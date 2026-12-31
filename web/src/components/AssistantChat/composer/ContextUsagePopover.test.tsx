import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { ContextUsageButton } from './ContextUsagePopover'

function renderContext(overrides: Partial<Parameters<typeof ContextUsageButton>[0]> = {}) {
    function Harness() {
        const [open, setOpen] = useState(false)
        return (
            <ContextUsageButton
                open={open}
                onOpenChange={setOpen}
                triggerRef={{ current: null }}
                api={undefined}
                contextSize={337000}
                contextWindow={500000}
                contextCacheRead={330000}
                contextInputTokens={5000}
                contextCacheCreation={2000}
                {...overrides}
            />
        )
    }
    return render(<I18nProvider><Harness /></I18nProvider>)
}

describe('ContextUsageButton', () => {
    it('shows context capacity, composition breakdown and average cache hit rate', () => {
        renderContext()
        fireEvent.click(screen.getByTestId('chat-context-usage-trigger'))
        expect(screen.getByText('Context composition')).toBeInTheDocument()
        expect(screen.getByTestId('context-composition-cacheRead')).toHaveTextContent('330K')
        expect(screen.getByTestId('context-composition-cacheRead')).toHaveTextContent('97.9%')
        expect(screen.getByTestId('context-composition-input')).toHaveTextContent('5K')
        expect(screen.getByTestId('context-composition-cacheCreation')).toHaveTextContent('2K')
        expect(screen.getByTestId('context-cache-hit-rate')).toHaveTextContent('97.9%')
    })

    it('does not fake breakdown rows when no component tokens exist', () => {
        renderContext({ contextCacheRead: 0, contextInputTokens: 0, contextCacheCreation: 0 })
        fireEvent.click(screen.getByTestId('chat-context-usage-trigger'))
        expect(screen.queryByTestId('context-composition')).toBeNull()
        expect(screen.queryByTestId('context-cache-hit-rate')).toBeNull()
    })

    it('keeps hook order when context arrives after the first empty render', () => {
        const base = {
            open: false,
            onOpenChange: () => {},
            triggerRef: { current: null },
            api: undefined,
        }
        const { rerender } = render(
            <I18nProvider>
                <ContextUsageButton {...base} contextSize={0} contextWindow={0} />
            </I18nProvider>
        )
        expect(screen.queryByTestId('chat-context-usage-trigger')).toBeNull()
        // Previously the composition useMemo sat after the early return; this second
        // render called one more hook than the first and crashed the route.
        rerender(
            <I18nProvider>
                <ContextUsageButton
                    {...base}
                    contextSize={337000}
                    contextWindow={500000}
                    contextCacheRead={330000}
                    contextInputTokens={5000}
                    contextCacheCreation={2000}
                />
            </I18nProvider>
        )
        expect(screen.getByTestId('chat-context-usage-trigger')).toBeInTheDocument()
    })
})
