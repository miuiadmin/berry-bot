import { usePlatform } from '@/hooks/usePlatform'
import { usePwaUpdateContext } from '@/lib/pwa-update-context'
import { useTranslation } from '@/lib/use-translation'

/**
 * The stale-shell card: a block of the top status column.
 *
 * It used to float (`fixed left-4 right-4` at one of three guessed offsets —
 * `top-[calc(env(safe-area-inset-top)+0.5rem)]`, `…+2.5rem` over the offline
 * strip, `…+3rem` over the connection strip) and report its own bottom edge so
 * the shell could reserve that band. The guesses were wrong whenever two of the
 * fixed banners were up at once, and the reserved band was the only reason a
 * route header did not end up underneath the card (2026-12-11 audit, W2). In the
 * column there is no offset to guess and nothing to report: it moves down by
 * itself when a strip appears above it.
 */
export function PwaUpdateBanner() {
    const { t } = useTranslation()
    const { needRefresh, reload } = usePwaUpdateContext()
    const { haptic } = usePlatform()

    if (!needRefresh) {
        return null
    }

    return (
        <div
            data-testid="pwa-update-banner"
            // `mx-4 mt-2 shrink-0`: a card, not a full-width strip — but still a block of the column, so the strips
            // above it and the page below it are laid out around it rather than under it. It no longer reads the
            // browser's online state to choose an offset (`+0.5rem` / `+2.5rem` / `+3rem`), because the strip above it
            // makes its own room now.
            className="shrink-0 mx-4 mt-2 bg-[var(--app-secondary-bg)] border border-[var(--app-border)] rounded-lg p-4 shadow-lg"
        >
            <div className="flex items-center justify-between gap-3">
                {/* The words are the status; the Reload button stays outside the
                    live region so the reader does not re-read the card on every
                    focus. */}
                <div role="status" aria-live="polite" className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-[var(--app-fg)]">
                        {t('pwa.update.title')}
                    </p>
                    <p className="text-xs text-[var(--app-hint)] mt-0.5">
                        {t('pwa.update.body')}
                    </p>
                </div>
                <button
                    type="button"
                    onClick={() => {
                        haptic.impact('light')
                        reload()
                    }}
                    className="shrink-0 px-4 py-2 bg-[var(--app-fg)] text-[var(--app-bg)] rounded-lg text-sm font-medium active:opacity-80"
                >
                    {t('pwa.update.reload')}
                </button>
            </div>

            <details className="mt-3 border-t border-[var(--app-border)] pt-2">
                <summary className="cursor-pointer text-xs text-[var(--app-link)] active:opacity-60 list-none [&::-webkit-details-marker]:hidden">
                    {t('pwa.update.whyToggle')}
                </summary>
                <p className="mt-2 text-xs text-[var(--app-hint)] leading-relaxed">
                    {t('pwa.update.whyBody')}
                </p>
            </details>
        </div>
    )
}
