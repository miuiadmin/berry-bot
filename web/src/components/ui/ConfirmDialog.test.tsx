import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { ConfirmDialog } from './ConfirmDialog'

function renderDialog(centerTitle = false) {
    render(
        <I18nProvider>
            <ConfirmDialog
                isOpen={true}
                onClose={vi.fn()}
                title="Archive Session"
                description="Archive this session?"
                confirmLabel="Archive"
                confirmingLabel="Archiving..."
                onConfirm={vi.fn(async () => {})}
                isPending={false}
                centerTitle={centerTitle}
            />
        </I18nProvider>
    )
}

function renderRefusing(onConfirm: () => Promise<void>, onBackgroundError?: (message: string) => void) {
    const onClose = vi.fn()
    const dialog = (isOpen: boolean) => (
        <I18nProvider>
            <ConfirmDialog
                isOpen={isOpen}
                onClose={onClose}
                title="Delete the gateway"
                description="Delete this gateway and its models?"
                confirmLabel="Delete"
                confirmingLabel="Deleting..."
                onConfirm={onConfirm}
                isPending={false}
                onBackgroundError={onBackgroundError}
            />
        </I18nProvider>
    )
    const view = render(dialog(true))
    return { onClose, close: () => view.rerender(dialog(false)) }
}

/** A dialog whose answer takes a while, and may be closed while it is out. */
function renderSettling(onConfirm: () => Promise<void>) {
    const onClose = vi.fn()
    const dialog = (isOpen: boolean) => (
        <I18nProvider>
            <ConfirmDialog
                isOpen={isOpen}
                onClose={onClose}
                title="Archive Session"
                description="Archive this session?"
                confirmLabel="Archive"
                confirmingLabel="Archiving..."
                onConfirm={onConfirm}
                isPending={false}
                allowDismissWhilePending
            />
        </I18nProvider>
    )
    const view = render(dialog(true))
    return { onClose, close: () => view.rerender(dialog(false)), openAgain: () => view.rerender(dialog(true)) }
}

describe('ConfirmDialog', () => {
    it('does not close a dialog opened again when the action of the sitting before it succeeds late', async () => {
        // The success half of "an answer belongs to the sitting that asked": a dialog closed while its action was
        // out, and opened again, is not closed by that action's late success.
        let finishFirst!: () => void
        const onConfirm = vi.fn()
            .mockImplementationOnce(() => new Promise<void>((resolve) => { finishFirst = resolve }))
            .mockImplementationOnce(async () => {})
        const { onClose, close, openAgain } = renderSettling(onConfirm)

        // First sitting: confirm, and close while the answer is out.
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1))
        close()
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

        // A second sitting: the dialog is open again.
        openAgain()
        expect(await screen.findByRole('dialog')).toBeInTheDocument()

        // The first answer arrives: it was asked in the first sitting, which is gone.
        await act(async () => { finishFirst() })

        // The dialog of the second sitting is left to its owner.
        expect(onClose).not.toHaveBeenCalled()
        expect(screen.getByRole('dialog')).toBeInTheDocument()

        // The second sitting's own answer closes its own dialog.
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(2))
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    })

    it('closes the dialog itself when the action of the sitting that is open succeeds', async () => {
        const { onClose } = renderSettling(vi.fn(async () => {}))
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    })

    it('says the hub\'s reason when the confirmed action was refused, not the HTTP status line', async () => {
        // The hub refuses: a machine still holds this gateway's key, and it says which.
        const body = JSON.stringify({ error: 'Still held by Home Mac and Company Mac', code: 'gateway-in-use' })
        renderRefusing(vi.fn().mockRejectedValue(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'gateway-in-use', body)))

        fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

        const dialog = await screen.findByRole('dialog')
        expect(dialog).toHaveTextContent('Still held by Home Mac and Company Mac')
        expect(dialog).not.toHaveTextContent('HTTP')
        expect(dialog).not.toHaveTextContent('gateway-in-use')
    })

    it('says its own sentence when the hub gave no reason at all', async () => {
        // What a proxy in front of the hub answers is not the hub's JSON.
        renderRefusing(vi.fn().mockRejectedValue(new ApiError('HTTP 502 Bad Gateway: <html>Bad Gateway</html>', 502, undefined, '<html>Bad Gateway</html>')))

        fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

        const dialog = await screen.findByRole('dialog')
        expect(dialog).toHaveTextContent('Operation failed')
        expect(dialog).not.toHaveTextContent('HTTP')
    })

    it('keeps the message of a failure that is its own words', async () => {
        renderRefusing(vi.fn().mockRejectedValue(new Error('Failed to fetch')))

        fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

        expect(await screen.findByRole('dialog')).toHaveTextContent('Failed to fetch')
    })

    it('reports the hub\'s reason in the background when the dialog closed while the request was in flight', async () => {
        const onBackgroundError = vi.fn()
        const { close } = renderRefusing(vi.fn().mockRejectedValue(new ApiError('HTTP 409 Conflict: {"error":"Still held by Home Mac"}', 409, undefined, '{"error":"Still held by Home Mac"}')), onBackgroundError)
        fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
        close()

        await waitFor(() => expect(onBackgroundError).toHaveBeenCalledWith('Still held by Home Mac'))
    })

    it('centers an opted-in title on the close button centerline', () => {
        renderDialog(true)

        const dialog = screen.getByRole('dialog')
        const title = within(dialog).getByRole('heading', { name: 'Archive Session' })
        const description = within(dialog).getByText('Archive this session?')

        expect(title.parentElement).toHaveClass('pr-0')
        expect(title).toHaveClass('min-h-6', 'px-10', 'text-center', 'leading-6')
        expect(description).toHaveClass('mt-2', 'text-left')
        expect(within(dialog).getByRole('button', { name: 'Close' })).toHaveClass('top-3', 'h-8')
    })

    it('keeps the default dialog title layout when centering is not requested', () => {
        renderDialog()

        const title = screen.getByRole('heading', { name: 'Archive Session' })

        expect(title.parentElement).toHaveClass('pr-12')
        expect(title).not.toHaveClass('min-h-6', 'px-10', 'leading-6')
    })
})
