import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { ReconnectingBanner } from './ReconnectingBanner'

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
})
