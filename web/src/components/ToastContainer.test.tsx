import { useEffect, useRef } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToastContainer } from '@/components/ToastContainer'
import { StatusStack } from '@/components/StatusStack'
import { ToastProvider, useAddToast } from '@/lib/toast-context'
import type { Toast as ToastModel } from '@/lib/toast-context'

// The container holds no chrome of its own, so the only thing worth checking about navigation is that a
// toast with a target takes the page there — through the router the shell already has.
const navigate = vi.fn()
vi.mock('@tanstack/react-router', () => ({
    useNavigate: () => navigate,
}))

afterEach(() => {
    cleanup()
    navigate.mockReset()
})

/** Adds the toasts once, after mount: the container is a reader of the queue, never a writer of it. */
function Harness({ toasts }: { toasts: Array<Omit<ToastModel, 'id'>> }) {
    const addToast = useAddToast()
    const added = useRef(false)
    useEffect(() => {
        if (added.current) return
        added.current = true
        for (const toast of toasts) addToast({ ...toast, durationMs: null })
    }, [addToast, toasts])
    return <ToastContainer />
}

function renderToasts(toasts: Array<Omit<ToastModel, 'id'>>) {
    return render(
        <ToastProvider>
            <Harness toasts={toasts} />
        </ToastProvider>,
    )
}

const plain: Omit<ToastModel, 'id'> = { title: 'Not sent', body: 'The hub did not answer', sessionId: '', url: '' }

describe('ToastContainer', () => {
    it('renders nothing at all when there is nothing to say', () => {
        // An empty block would still push the page down (it is in flow now, not a `fixed` layer), so the
        // container has to leave no element behind when the queue is empty.
        render(
            <ToastProvider>
                <ToastContainer />
            </ToastProvider>,
        )

        expect(screen.queryByTestId('toast-container')).not.toBeInTheDocument()
    })

    it('is a block of the page, never a layer over it', () => {
        // 2026-12-11 audit (B): it used to be `fixed top-[calc(env(safe-area-inset-top)+1rem)] z-50`, which
        // covered the first line of `StatusStack` — the one place in the app that still guessed at a height it
        // did not own. A positioned layer cannot reserve the space it covers, so the classes that made it one
        // must not come back.
        renderToasts([plain])

        const container = screen.getByTestId('toast-container')
        const classes = container.getAttribute('class') ?? ''
        expect(classes).not.toMatch(/\bfixed\b/)
        expect(classes).not.toMatch(/\babsolute\b/)
        expect(classes).not.toMatch(/\bsticky\b/)
        expect(classes).not.toMatch(/\btop-\[/)
        expect(classes).not.toMatch(/\bz-\[?\d/)
        // It takes its space from the column it is in, like every strip of it.
        expect(classes).toContain('shrink-0')
    })

    it('is the status column\'s last block, above the page rather than over it', () => {
        // The shell hands it over as the column's last slot (`App.tsx`). A toast that sat beside the column
        // could not reserve anything, and would cover whatever the column put under it — which is exactly
        // what its old `fixed` offset did to the first line of `StatusStack`.
        render(
            <ToastProvider>
                <StatusStack slots={{ toast: <Harness toasts={[plain]} /> }}>
                    <div data-testid="page">page</div>
                </StatusStack>
            </ToastProvider>,
        )

        const column = screen.getByTestId('status-stack')
        expect(column.lastElementChild).toBe(screen.getByTestId('toast-container'))
        expect(column.contains(screen.getByText(plain.title))).toBe(true)
        expect(column.contains(screen.getByTestId('page'))).toBe(false)
    })

    it('takes the reader to the session it is about, and goes away once used', () => {
        renderToasts([{ ...plain, sessionId: 'session-A' }])

        fireEvent.click(screen.getByText(plain.title))

        expect(navigate).toHaveBeenCalledWith(expect.objectContaining({
            to: '/sessions/$sessionId',
            params: { sessionId: 'session-A' },
        }))
        expect(screen.queryByTestId('toast-container')).not.toBeInTheDocument()
    })

    it('falls back to a plain route when the toast names no session', () => {
        renderToasts([{ ...plain, url: '/settings' }])

        fireEvent.click(screen.getByText(plain.title))

        expect(navigate).toHaveBeenCalledWith({ to: '/settings' })
    })

    it('runs the action the toast carries, once, and removes it', () => {
        const onClick = vi.fn()
        renderToasts([{ ...plain, action: { label: 'Try again', onClick } }])

        fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

        expect(onClick).toHaveBeenCalledOnce()
        expect(screen.queryByTestId('toast-container')).not.toBeInTheDocument()
        expect(navigate).not.toHaveBeenCalled()
    })

    it('closes from its own dismiss button without navigating anywhere', () => {
        renderToasts([plain])

        fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))

        expect(screen.queryByTestId('toast-container')).not.toBeInTheDocument()
        expect(navigate).not.toHaveBeenCalled()
    })
})
