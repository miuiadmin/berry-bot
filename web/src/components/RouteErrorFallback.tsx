import { useEffect } from 'react'
import type { ErrorComponentProps } from '@tanstack/react-router'
import { useTranslation } from '@/lib/use-translation'
import { recordWebDiagnostic, flushWebDiagnostics, webDiagnosticRoute } from '@/lib/webDiagnostics'
import { runningShellEntry } from '@/lib/shellUpdate'
import { captureEvent } from '@/lib/telemetry/queue'
import { sanitizeTelemetryText } from '@/lib/telemetry/protocol'

/**
 * Route-level replacement for TanStack Router's bare default
 * "Something went wrong! / Show Error" card. TanStack's CatchBoundary catches
 * render and lazy-chunk errors below the root TelemetryErrorBoundary, so those
 * failures never reached the root boundary's telemetry sink and showed the
 * reader a raw top-left error string with no way out. This reports the error
 * through both the always-on web diagnostics uplink and the legacy telemetry
 * SDK, and offers Reload / Back to sessions plus the raw message in a
 * disclosure.
 */
export function RouteErrorFallback({ error }: ErrorComponentProps) {
    const { t } = useTranslation()
    const err = error instanceof Error ? error : new Error(String(error))
    const message = err.message || String(error)

    useEffect(() => {
        try {
            // Never send full URLs with ids: webDiagnosticRoute strips them.
            recordWebDiagnostic('route_error', 1, {
                name: err.name || 'Error',
                message,
                stack: (err.stack ?? '').split('\n').slice(0, 6).join(' | '),
                route: webDiagnosticRoute(window.location.pathname),
                entry: runningShellEntry() ?? '',
                visibility: document.visibilityState,
            })
            void flushWebDiagnostics(true)
        } catch {
            // Diagnostics must never break the fallback UI.
        }
        try {
            captureEvent('diag', 'render_error', {
                boundary: 'route',
                fatal: false,
                ...(err.name ? { name: err.name.slice(0, 128) } : {}),
                ...(message ? { messageHead: sanitizeTelemetryText(message, 200) } : {}),
                route: webDiagnosticRoute(window.location.pathname),
            })
        } catch {
            // Best-effort legacy uplink.
        }
        console.error('[route-error]', error)
    }, [error, message, err.name, err.stack])

    const base = import.meta.env.BASE_URL || '/'
    const sessionsHref = `${base.replace(/\/+$/, '')}/sessions` || '/sessions'

    return (
        <div className="flex min-h-[60vh] w-full flex-1 items-center justify-center p-6">
            <div className="w-full max-w-md rounded-2xl border border-[var(--app-border)] bg-[var(--app-bg)] p-5 text-[var(--app-fg)] shadow-sm">
                <h1 className="text-base font-semibold">{t('routeError.title')}</h1>
                <p className="mt-1 text-sm text-[var(--app-hint)]">{t('routeError.body')}</p>
                <div className="mt-4 flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        onClick={() => window.location.reload()}
                        className="rounded-lg bg-[var(--app-button)] px-4 py-1.5 text-sm font-medium text-[var(--app-button-text)] active:opacity-80"
                    >
                        {t('routeError.reload')}
                    </button>
                    <a
                        href={sessionsHref}
                        className="rounded-lg border border-[var(--app-border)] px-4 py-1.5 text-sm font-medium text-[var(--app-fg)] active:opacity-80"
                    >
                        {t('routeError.back')}
                    </a>
                </div>
                <details className="mt-4 border-t border-[var(--app-border)] pt-2">
                    <summary className="cursor-pointer text-xs text-[var(--app-hint)]">
                        {t('routeError.details')}
                    </summary>
                    <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-[var(--app-secondary-bg)] p-2 text-xs text-[var(--app-hint)]">
                        {err.name ? `${err.name}: ` : ''}{message}
                        {err.stack ? `\n\n${err.stack}` : ''}
                    </pre>
                </details>
            </div>
        </div>
    )
}