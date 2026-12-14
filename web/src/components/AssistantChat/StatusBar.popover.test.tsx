import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { StatusBar } from './StatusBar'

describe('StatusBar context details popover', () => {
    beforeEach(() => {
        localStorage.clear()
    })

    it('no longer paints a connection light of its own', () => {
        // The light split in two: presence is above the session title (`SessionPresenceIndicator`), the agent's
        // working glow rides the reply it is writing (`ThinkingIndicator`). Neither is the composer's business.
        localStorage.setItem('berry-lang', 'zh-CN')
        const { rerender } = render(
            <I18nProvider>
                <StatusBar active thinking={false} agentState={null} />
            </I18nProvider>
        )
        expect(screen.queryByText('在线')).toBeNull()
        expect(screen.queryByText('online')).toBeNull()

        rerender(
            <I18nProvider>
                <StatusBar active={false} thinking={false} agentState={null} />
            </I18nProvider>
        )
        expect(screen.queryByText('离线')).toBeNull()
        expect(screen.queryByText('offline')).toBeNull()

        rerender(
            <I18nProvider>
                <StatusBar active thinking agentState={null} />
            </I18nProvider>
        )
        // The vibing word is gone from here too: it belongs beside the message's share button.
        expect(screen.queryByTestId('thinking-indicator')).toBeNull()
    })

    it('uses an effort-only reasoning label on mobile and the full label on desktop', () => {
        render(
            <I18nProvider>
                <StatusBar
                    active
                    thinking={false}
                    agentState={null}
                    agentFlavor="codex"
                    modelReasoningEffort="xhigh"
                    effort="max"
                />
            </I18nProvider>
        )

        expect(screen.getByText('xhigh').className.split(' ')).toContain('sm:hidden')
        const desktopLabel = screen.getByText('effort xhigh')
        expect(desktopLabel.className.split(' ')).toContain('hidden')
        expect(desktopLabel.className.split(' ')).toContain('sm:inline')
    })

    it('keeps the Codex default reasoning label when model effort is absent', () => {
        render(
            <I18nProvider>
                <StatusBar
                    active
                    thinking={false}
                    agentState={null}
                    agentFlavor="codex"
                    modelReasoningEffort={null}
                />
            </I18nProvider>
        )

        expect(screen.getByText('default').className.split(' ')).toContain('sm:hidden')
        expect(screen.getByText('effort default').className.split(' ')).toContain('sm:inline')
    })

    it('uses Pi ordinary effort instead of model reasoning effort', () => {
        render(
            <I18nProvider>
                <StatusBar
                    active
                    thinking={false}
                    agentState={null}
                    agentFlavor="pi"
                    modelReasoningEffort="xhigh"
                    effort="max"
                />
            </I18nProvider>
        )

        expect(screen.getByText('max').className.split(' ')).toContain('sm:hidden')
        expect(screen.getByText('effort max').className.split(' ')).toContain('sm:inline')
        expect(screen.queryByText('effort xhigh')).not.toBeInTheDocument()
    })

    it('hides Pi reasoning when effort is absent or blank', () => {
        const { rerender } = render(
            <I18nProvider>
                <StatusBar
                    active
                    thinking={false}
                    agentState={null}
                    agentFlavor="pi"
                />
            </I18nProvider>
        )

        expect(screen.queryByText('effort default')).not.toBeInTheDocument()
        expect(screen.queryByText('default')).not.toBeInTheDocument()

        rerender(
            <I18nProvider>
                <StatusBar
                    active
                    thinking={false}
                    agentState={null}
                    agentFlavor="pi"
                    effort="   "
                />
            </I18nProvider>
        )

        expect(screen.queryByText('effort default')).not.toBeInTheDocument()
        expect(screen.queryByText('default')).not.toBeInTheDocument()
    })

    it('shows ordinary effort for Claude but not for unknown flavors', () => {
        const { rerender } = render(
            <I18nProvider>
                <StatusBar
                    active
                    thinking={false}
                    agentState={null}
                    agentFlavor="claude"
                    effort="max"
                />
            </I18nProvider>
        )

        expect(screen.getByText('effort max')).toBeInTheDocument()

        rerender(
            <I18nProvider>
                <StatusBar
                    active
                    thinking={false}
                    agentState={null}
                    agentFlavor="unknown"
                    effort="max"
                />
            </I18nProvider>
        )

        expect(screen.queryByText('effort max')).not.toBeInTheDocument()
        expect(screen.queryByText('max')).not.toBeInTheDocument()
    })

    it('opens from the mobile-accessible context trigger and keeps the requested detail order', async () => {
        localStorage.setItem('berry-lang', 'zh-CN')
        render(
            <I18nProvider>
                <StatusBar
                    active
                    thinking={false}
                    agentState={null}
                    contextSize={90_000}
                    contextCacheRead={86_000}
                    contextWindow={258_000}
                />
            </I18nProvider>
        )

        const contextLabel = screen.getByTestId('context-usage-compact')
        const leftStatusGroup = contextLabel.parentElement?.parentElement
        const statusBar = leftStatusGroup?.parentElement
        const rightStatusGroup = statusBar?.lastElementChild
        expect(statusBar?.className.split(' ')).toContain('items-baseline')
        expect(leftStatusGroup?.className.split(' ')).toContain('gap-2')
        expect(leftStatusGroup?.className.split(' ')).not.toContain('sm:gap-3')
        expect(rightStatusGroup?.className.split(' ')).toContain('gap-2')

        const trigger = screen.getByRole('button', { name: '上下文详情' })
        expect(trigger.className.split(' ')).not.toContain('relative')
        expect(trigger.className.split(' ')).not.toContain('-top-px')
        expect(trigger.className.split(' ')).toContain('text-[10px]')
        expect(trigger.className.split(' ')).toContain('leading-4')
        expect(trigger.className.split(' ')).toContain('text-[var(--app-hint)]')
        expect(trigger.textContent).toBe('ctx 90k / 258k35% · 90k / 258k')
        expect(trigger.className.split(' ')).not.toContain('hidden')
        const progressTrack = trigger.querySelector('[aria-hidden="true"]')
        expect((progressTrack?.firstElementChild as HTMLElement | null)?.style.width).toBe('35%')

        fireEvent.click(trigger)

        const cacheLine = await screen.findByText('缓存：86k')
        const details = cacheLine.parentElement
        expect(details?.textContent).toBe('缓存：86k使用：90k（35%）剩余：168k（65%）')
        expect(screen.queryByText('上下文详情')).toBeNull()
    })

    it('gives the phone line the same meter as the wider layout', () => {
        localStorage.setItem('berry-lang', 'zh-CN')
        render(
            <I18nProvider>
                <StatusBar
                    active
                    thinking={false}
                    agentState={null}
                    contextSize={90_000}
                    contextWindow={258_000}
                />
            </I18nProvider>
        )

        const trigger = screen.getByRole('button', { name: '上下文详情' })
        const compact = trigger.querySelector('[data-testid="context-usage-compact"]')!
        const track = compact.querySelector('[aria-hidden="true"]') as HTMLElement
        // A little narrower on a phone, and nothing else changes.
        expect(track.className.split(' ')).toEqual(expect.arrayContaining(['h-1', 'w-10', 'sm:w-12', 'overflow-hidden', 'rounded-full']))
        expect((track.firstElementChild as HTMLElement).style.width).toBe('35%')
        expect(compact.textContent).toBe('ctx 90k / 258k')
        // One meter for each layout, both filled to the same point.
        expect(trigger.querySelectorAll('[aria-hidden="true"]')).toHaveLength(2)
        expect(screen.getByText('35% · 90k / 258k')).toBeTruthy()
    })

    it('localizes the popover content without localizing the external left label', async () => {
        localStorage.setItem('berry-lang', 'en')
        render(
            <I18nProvider>
                <StatusBar
                    active
                    thinking={false}
                    agentState={null}
                    contextSize={90_000}
                    contextCacheRead={86_000}
                    contextWindow={258_000}
                />
            </I18nProvider>
        )

        const trigger = screen.getByRole('button', { name: 'Context details' })
        expect(trigger.textContent).toContain('ctx 90k / 258k')

        fireEvent.click(trigger)

        const cacheLine = await screen.findByText('Cache: 86k')
        expect(cacheLine.parentElement?.textContent).toBe('Cache: 86kUsed: 90k (35%)Remaining: 168k (65%)')
    })
})
