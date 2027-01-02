import { useTranslation } from '@/lib/use-translation'
import { LoaderIcon } from '@/components/icons'
import { ArrowUpIcon, SquareIcon } from '@/components/z/icons'
import type { ComposerSendIntent } from '@/lib/messageDelivery'

/**
 * ZCode-style round send/stop button. Shows Stop while a turn is running and
 * the composer has no draft to send; with a draft the Send button stays and
 * running turns keep their draft for queue/steer semantics.
 */
export function ComposerSendButton(props: {
    canSend: boolean
    controlsDisabled: boolean
    isAborting: boolean
    abortDisabled: boolean
    scratchlistMode?: boolean
    pendingSchedule?: boolean
    onSend: (intent?: ComposerSendIntent) => void
    onAbort: () => void
}) {
    const { t } = useTranslation()
    const routesToScratchlist = (props.scratchlistMode ?? false) && !props.pendingSchedule
    const showStop = !props.canSend && !props.abortDisabled && !props.isAborting

    if (props.isAborting) {
        return (
            <button
                type="button"
                disabled
                data-testid="composer-unified-button"
                aria-label={t('composer.abort')}
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--z-brand)] text-[var(--z-fg-inverse)] opacity-60"
            >
                <LoaderIcon className="h-4 w-4 animate-spin" />
            </button>
        )
    }

    if (showStop) {
        return (
            <button
                type="button"
                data-testid="composer-unified-button"
                aria-label={t('composer.abort')}
                title={t('composer.stop')}
                onClick={props.onAbort}
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--z-secondary)] text-[var(--z-fg)] transition-colors hover:bg-[var(--z-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--z-ring)]"
            >
                <SquareIcon className="h-4 w-4" />
            </button>
        )
    }

    const enabled = props.canSend && !props.controlsDisabled
    return (
        <button
            type="button"
            data-testid="composer-unified-button"
            aria-label={routesToScratchlist ? t('scratchlist.sendToScratchlist') : t('composer.send')}
            title={routesToScratchlist ? t('scratchlist.sendToScratchlist') : t('composer.send')}
            disabled={!enabled}
            onClick={() => props.onSend('default')}
            className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--z-ring)] disabled:cursor-not-allowed disabled:opacity-50 ${
                routesToScratchlist
                    ? 'bg-amber-500 text-white hover:bg-amber-600'
                    : 'bg-[var(--z-brand)] text-[var(--z-fg-inverse)] hover:opacity-80'
            }`}
        >
            <ArrowUpIcon className="h-4 w-4" />
        </button>
    )
}