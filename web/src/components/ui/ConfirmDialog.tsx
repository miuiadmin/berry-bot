import { useState, useEffect, useRef, type ReactNode } from 'react'
import {
    Dialog,
    DialogContent,
    DialogHeader,
    DialogTitle,
    DialogDescription
} from '@/components/ui/dialog'
import { apiErrorMessage } from '@/api/client'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/lib/use-translation'

type ConfirmDialogProps = {
    isOpen: boolean
    onClose: () => void
    title: string
    description: string
    confirmLabel: string
    confirmingLabel: string
    onConfirm: () => Promise<void>
    isPending: boolean
    isConfirmDisabled?: boolean
    allowDismissWhilePending?: boolean
    /**
     * Nothing closes the dialog while the confirm is on its way — not the
     * Cancel button (as `isPending` already does), and not Esc, the backdrop or
     * the X either.
     *
     * For a confirm whose work outlives it: a page that closed here left the
     * run it had just asked for going with no way back to it, and the click
     * then read as "cancelled" a restart nobody had cancelled (2026-12-11
     * audit). A dialog that merely waits for an answer the caller reports
     * elsewhere (a delete that fails into the page's own alert) is left
     * dismissable: getting out of the way is exactly what its reader wants.
     */
    blockDismissWhilePending?: boolean
    /** Error-dialog mode: a single Retry action, dismissed via Esc/backdrop/X. */
    hideCancel?: boolean
    /** A settled receipt has no further request to confirm. */
    hideConfirm?: boolean
    /** Stay open after a successful confirm (the caller unmounts or swaps the
     * dialog when the follow-up work completes). */
    keepOpenAfterConfirm?: boolean
    /**
     * What the secondary button says instead of "Cancel", once the work it asked
     * for is done: a dialog kept open after its confirm has nothing left to
     * cancel, and a button that still reads "Cancel" says it has (2026-12-11
     * audit, C12).
     */
    cancelLabel?: string
    onBackgroundError?: (message: string) => void
    destructive?: boolean
    centerTitle?: boolean
    /** Something to decide inside the dialog itself, under what it says. */
    children?: ReactNode
}

export function ConfirmDialog(props: ConfirmDialogProps) {
    const { t } = useTranslation()
    const {
        isOpen,
        onClose,
        title,
        description,
        confirmLabel,
        confirmingLabel,
        onConfirm,
        isPending,
        isConfirmDisabled = false,
        allowDismissWhilePending = false,
        blockDismissWhilePending = false,
        hideCancel = false,
        keepOpenAfterConfirm = false,
        onBackgroundError,
        destructive = false,
        centerTitle = false
    } = props

    const [error, setError] = useState<string | null>(null)
    const openRef = useRef(isOpen)
    openRef.current = isOpen
    // Each time the dialog is opened is one sitting. An answer that comes back after the dialog was
    // closed (and maybe opened again for something else) belongs to the sitting it was asked in, not
    // to what is on the screen now.
    const sittingRef = useRef(0)
    useEffect(() => {
        openRef.current = isOpen
        if (isOpen) sittingRef.current += 1
        return () => { openRef.current = false }
    }, [isOpen])

    // Clear error when dialog opens/closes
    useEffect(() => {
        if (isOpen) {
            setError(null)
        }
    }, [isOpen])

    const actionClass = 'h-auto min-h-9 min-w-0 max-w-full whitespace-normal max-sm:min-h-11'
    const handleConfirm = async () => {
        setError(null)
        const sitting = sittingRef.current
        try {
            await onConfirm()
            // Closing is for the sitting that asked; a dialog opened again in the meantime is left to its owner.
            if (!keepOpenAfterConfirm && openRef.current && sittingRef.current === sitting) onClose()
        } catch (err) {
            // The hub's reason when it gave one; never the HTTP status line with the raw body.
            const message = apiErrorMessage(err, t('dialog.error.default'))
            if (openRef.current && sittingRef.current === sitting) {
                setError(message)
            } else if (onBackgroundError) {
                onBackgroundError(message)
            } else if (openRef.current) {
                // Nowhere else to say it: the dialog that is open is told, as before.
                setError(message)
            }
        }
    }

    return (
        <Dialog
            open={isOpen}
            onOpenChange={(open) => {
                if (!open && blockDismissWhilePending && isPending) return
                if (!open) onClose()
            }}
        >
            <DialogContent
                className="max-w-sm max-h-[calc(100dvh-24px)] overflow-y-auto [overflow-wrap:anywhere]"
                onEscapeKeyDown={(event) => {
                    if (blockDismissWhilePending && isPending) event.preventDefault()
                }}
                onPointerDownOutside={(event) => {
                    if (blockDismissWhilePending && isPending) event.preventDefault()
                }}
            >
                <DialogHeader className={centerTitle ? 'pr-0' : undefined}>
                    <DialogTitle
                        className={centerTitle
                            ? 'min-h-6 px-10 text-center leading-6'
                            : undefined}
                    >
                        {title}
                    </DialogTitle>
                    <DialogDescription className="mt-2 whitespace-pre-line text-left">
                        {description}
                    </DialogDescription>
                </DialogHeader>

                {props.children ? <div className="mt-3">{props.children}</div> : null}

                {error ? (
                    <div className="mt-3 rounded-md bg-red-50 p-3 text-sm text-red-600 dark:bg-red-900/20 dark:text-red-400">
                        {error}
                    </div>
                ) : null}

                <div className="mt-4 flex flex-wrap gap-2 justify-end max-sm:flex-col">
                    {hideCancel ? null : (
                        <Button
                            type="button"
                            variant="secondary"
                            className={actionClass}
                            onClick={onClose}
                            disabled={isPending && !allowDismissWhilePending}
                        >
                            {props.cancelLabel ?? t(isPending && allowDismissWhilePending ? 'button.close' : 'button.cancel')}
                        </Button>
                    )}
                    {props.hideConfirm ? null : (
                        <Button
                            type="button"
                            className={actionClass}
                            variant={destructive ? 'destructive' : 'secondary'}
                            onClick={handleConfirm}
                            disabled={isPending || isConfirmDisabled}
                        >
                            {isPending ? confirmingLabel : confirmLabel}
                        </Button>
                    )}
                </div>
            </DialogContent>
        </Dialog>
    )
}
