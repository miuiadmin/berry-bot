import { useCallback } from 'react'
import { useLocation, useNavigate, useRouter } from '@tanstack/react-router'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'

export function getSettingsBackTarget(pathname: string): string | null {
    if (pathname === '/settings') return '/sessions'
    if (pathname === '/settings/voice/advanced' || pathname === '/settings/voice/voices') return '/settings/voice'
    if (pathname.startsWith('/settings/')) return '/settings'
    return null
}

export function getSessionFilesBackSearch(search: unknown): {
    tab?: 'directories'
    query?: string
} {
    if (!search || typeof search !== 'object') return {}

    const currentSearch = search as { tab?: unknown; query?: unknown }
    return {
        ...(currentSearch.tab === 'directories' ? { tab: 'directories' as const } : {}),
        ...(typeof currentSearch.query === 'string' && currentSearch.query.length > 0
            ? { query: currentSearch.query }
            : {}),
    }
}

export function useAppGoBack(): () => void {
    const navigate = useNavigate()
    const router = useRouter()
    const pathname = useLocation({ select: (location) => location.pathname })
    const search = useLocation({ select: (location) => location.search })

    return useCallback(() => {
        // Every branch below goes *back*: the destination is the page the
        // current one was reached from, or its deterministic parent when the
        // history entry is not the parent (a deep link, a notification). Both
        // are places the reader has already been, so all of them replace the
        // current entry — a push here would leave the page just left sitting in
        // front of them in the history, and Back would walk forward again.
        // Use explicit path navigation for consistent behavior across all environments
        if (pathname === '/sessions/new') {
            navigate({
                to: '/sessions',
                replace: true,
                ...PRESERVE_SESSION_SIDEBAR_SCROLL,
            })
            return
        }

        // Settings uses explicit parent routes so mobile drill-down remains predictable.
        const settingsBackTarget = getSettingsBackTarget(pathname)
        if (settingsBackTarget) {
            navigate({ to: settingsBackTarget, replace: true })
            return
        }

        // Chat file links return to the conversation; file-browser previews
        // retain their deterministic parent route and browsing context.
        if (pathname.match(/^\/sessions\/[^/]+\/file$/)) {
            const origin = search && typeof search === 'object' && 'origin' in search
                ? (search as { origin?: unknown }).origin
                : undefined
            if (origin === 'chat') {
                navigate({
                    to: pathname.replace(/\/file$/, ''),
                    replace: true,
                    ...PRESERVE_SESSION_SIDEBAR_SCROLL,
                })
                return
            }

            const filesPath = pathname.replace(/\/file$/, '/files')
            navigate({
                to: filesPath,
                search: getSessionFilesBackSearch(search),
                replace: true,
                ...PRESERVE_SESSION_SIDEBAR_SCROLL,
            })
            return
        }

        // For session routes, navigate to parent path
        if (pathname.startsWith('/sessions/')) {
            const parentPath = pathname.replace(/\/[^/]+$/, '') || '/sessions'
            navigate({
                to: parentPath,
                replace: true,
                ...PRESERVE_SESSION_SIDEBAR_SCROLL,
            })
            return
        }

        // Fallback to history.back() for other cases
        router.history.back()
    }, [navigate, pathname, router, search])
}
