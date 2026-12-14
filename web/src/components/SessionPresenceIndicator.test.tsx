import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { SessionPresenceIndicator } from './SessionPresenceIndicator'

/**
 * The connection light above the session title: one question, one answer — is this session's machine reachable.
 * It used to share a control with the agent's "working" glow, which is now the reply's own indicator.
 */
describe('SessionPresenceIndicator', () => {
    beforeEach(() => localStorage.clear())

    it('says 在线 in green when the session is reachable', () => {
        localStorage.setItem('berry-lang', 'zh-CN')
        render(
            <I18nProvider>
                <SessionPresenceIndicator active />
            </I18nProvider>
        )
        const label = screen.getByText('在线')
        expect(label.className).toContain('text-[#34C759]')
        const dot = label.previousElementSibling as HTMLElement
        expect(dot.className).toContain('bg-[#34C759]')
    })

    it('says 离线 in grey when it is not', () => {
        localStorage.setItem('berry-lang', 'zh-CN')
        render(
            <I18nProvider>
                <SessionPresenceIndicator active={false} />
            </I18nProvider>
        )
        const label = screen.getByText('离线')
        expect(label.className).toContain('text-[#999]')
        const dot = label.previousElementSibling as HTMLElement
        expect(dot.className).toContain('bg-[#999]')
    })

    it('carries no pulse: presence does not breathe, only the agent does', () => {
        render(
            <I18nProvider>
                <SessionPresenceIndicator active />
            </I18nProvider>
        )
        const label = screen.getByText('online')
        const dot = label.previousElementSibling as HTMLElement
        expect(dot.className).not.toContain('animate-pulse')
        expect(label.className).not.toContain('animate-pulse')
    })
})