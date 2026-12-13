import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { SyncingBanner } from './SyncingBanner'

const useOnlineStatusMock = vi.fn(() => true)

vi.mock('@/hooks/useOnlineStatus', () => ({
    useOnlineStatus: () => useOnlineStatusMock()
}))

describe('SyncingBanner', () => {
    beforeEach(() => {
        useOnlineStatusMock.mockReturnValue(true)
    })

    it('shows while a resync is in flight', () => {
        render(<I18nProvider><SyncingBanner isSyncing /></I18nProvider>)

        expect(screen.getByText(/syncing/i)).toBeInTheDocument()
    })

    it('is a status region, so the sync is announced rather than only seen', () => {
        render(<I18nProvider><SyncingBanner isSyncing /></I18nProvider>)

        const status = screen.getByRole('status')
        expect(status).toHaveTextContent(/syncing/i)
        expect(status).toHaveAttribute('aria-live', 'polite')
    })

    it('stays hidden while nothing syncs', () => {
        render(<I18nProvider><SyncingBanner isSyncing={false} /></I18nProvider>)

        expect(screen.queryByRole('status')).toBeNull()
    })

    it('defers to the offline strip when the device has no network', () => {
        useOnlineStatusMock.mockReturnValue(false)

        render(<I18nProvider><SyncingBanner isSyncing /></I18nProvider>)

        expect(screen.queryByRole('status')).toBeNull()
    })
})
