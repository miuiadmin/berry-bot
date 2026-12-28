import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { ReconnectingBanner } from './ReconnectingBanner'

afterEach(() => {
    cleanup()
    localStorage.clear()
})

describe('ReconnectingBanner', () => {
    it('shows whenever the hub SSE connection is reconnecting', () => {
        render(<I18nProvider><ReconnectingBanner isReconnecting reason="error" /></I18nProvider>)

        expect(screen.getByText(/reconnecting/i)).toBeInTheDocument()
    })

    it('is an alert when a failure caused the reconnect, so it is not missed', () => {
        render(<I18nProvider><ReconnectingBanner isReconnecting reason="transport-error" /></I18nProvider>)

        const alert = screen.getByRole('alert')
        expect(alert).toHaveTextContent(/reconnecting/i)
        expect(alert).toHaveAttribute('aria-live', 'assertive')
    })

    it('is a polite status when the reconnect has no reason to report', () => {
        render(<I18nProvider><ReconnectingBanner isReconnecting /></I18nProvider>)

        const status = screen.getByRole('status')
        expect(status).toHaveTextContent(/reconnecting/i)
        expect(status).toHaveAttribute('aria-live', 'polite')
        expect(screen.queryByRole('alert')).toBeNull()
    })

    it('stays hidden while connected', () => {
        render(<I18nProvider><ReconnectingBanner isReconnecting={false} /></I18nProvider>)

        expect(screen.queryByText(/reconnecting/i)).toBeNull()
    })

    it('never leaves a raw reason code in the Chinese strip', () => {
        localStorage.setItem('berry-lang', 'zh-CN')
        render(<I18nProvider><ReconnectingBanner isReconnecting reason="something-new" /></I18nProvider>)

        const alert = screen.getByRole('alert')
        expect(alert).toHaveTextContent('正在重新连接...')
        expect(alert).toHaveTextContent('(连接中断)')
        expect(alert).not.toHaveTextContent('something-new')
    })

    it('shows a caller-localized detail in parentheses, not raw English', () => {
        localStorage.setItem('berry-lang', 'zh-CN')
        render(<I18nProvider><ReconnectingBanner isReconnecting detail="服务器返回 502" /></I18nProvider>)

        expect(screen.getByRole('alert')).toHaveTextContent('(服务器返回 502)')
    })
})
