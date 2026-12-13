import {
    Outlet,
    RouterProvider,
    createMemoryHistory,
    createRootRoute,
    createRoute,
    createRouter,
    useLocation,
} from '@tanstack/react-router'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeAll, describe, expect, it } from 'vitest'
import { useAppGoBack } from './useAppGoBack'

/**
 * Back must not grow the history. The hook used to push the parent path, so a
 * reader who went list → chat → Back had an extra entry in front of them and
 * the browser's Back button walked *forward* into the page they had just left.
 * A real router and a real memory history here, because the property under test
 * is the history's length, not the arguments of a mocked navigate.
 */
// jsdom has no scrolling: the router's scroll restoration calls window.scrollTo
// on every navigation and would otherwise print a stack trace per step.
beforeAll(() => {
    Object.defineProperty(window, 'scrollTo', { value: () => {}, writable: true, configurable: true })
})

function BackProbe() {
    const goBack = useAppGoBack()
    const pathname = useLocation({ select: (location) => location.pathname })
    return (
        <>
            <button type="button" onClick={goBack}>Back</button>
            <span data-testid="pathname">{pathname}</span>
        </>
    )
}

function ProbeLayout() {
    return (
        <>
            <BackProbe />
            <Outlet />
        </>
    )
}

function buildRouter(initialEntries: string[], initialIndex: number) {
    const rootRoute = createRootRoute({ component: ProbeLayout })
    const sessions = createRoute({ getParentRoute: () => rootRoute, path: '/sessions', component: BackProbe })
    const newSession = createRoute({ getParentRoute: () => rootRoute, path: '/sessions/new', component: BackProbe })
    const session = createRoute({ getParentRoute: () => rootRoute, path: '/sessions/$sessionId', component: BackProbe })
    const sessionFiles = createRoute({
        getParentRoute: () => session,
        path: 'files',
        component: BackProbe,
        validateSearch: (search: Record<string, unknown>) => search as { tab?: 'directories'; query?: string },
    })
    const sessionFile = createRoute({
        getParentRoute: () => session,
        path: 'file',
        component: BackProbe,
        validateSearch: (search: Record<string, unknown>) => search as Record<string, unknown>,
    })
    const settings = createRoute({ getParentRoute: () => rootRoute, path: '/settings', component: BackProbe })
    const settingsDisplay = createRoute({ getParentRoute: () => settings, path: 'display', component: BackProbe })

    const history = createMemoryHistory({ initialEntries, initialIndex })
    const router = createRouter({
        routeTree: rootRoute.addChildren([
            sessions,
            newSession,
            session.addChildren([sessionFiles, sessionFile]),
            settings.addChildren([settingsDisplay]),
        ]),
        history,
    })
    return { router, history }
}

async function renderAt(initialEntries: string[], initialIndex: number) {
    const { router, history } = buildRouter(initialEntries, initialIndex)
    await router.load()
    render(<RouterProvider router={router} />)
    return { router, history }
}

describe('useAppGoBack keeps the history length where it was', () => {
    it('leaves the new-session form by replacing it, not by stacking /sessions on top', async () => {
        const { router, history } = await renderAt(['/sessions', '/sessions/new'], 1)
        expect(history.length).toBe(2)

        await act(async () => {
            fireEvent.click(screen.getAllByRole('button', { name: 'Back' })[0])
        })
        await waitFor(() => expect(router.state.location.pathname).toBe('/sessions'))
        expect(history.length).toBe(2)
    })

    it('leaves a settings page for its parent without growing the history', async () => {
        const { router, history } = await renderAt(['/sessions', '/settings', '/settings/display'], 2)
        expect(history.length).toBe(3)

        await act(async () => {
            fireEvent.click(screen.getAllByRole('button', { name: 'Back' })[0])
        })
        await waitFor(() => expect(router.state.location.pathname).toBe('/settings'))
        expect(history.length).toBe(3)
    })

    it('walks a file preview back to the file browser without growing the history', async () => {
        const { router, history } = await renderAt(['/sessions/session-1/files', '/sessions/session-1/file?path=a'], 1)
        expect(history.length).toBe(2)

        await act(async () => {
            fireEvent.click(screen.getAllByRole('button', { name: 'Back' })[0])
        })
        await waitFor(() => expect(router.state.location.pathname).toBe('/sessions/session-1/files'))
        expect(history.length).toBe(2)
    })
})
