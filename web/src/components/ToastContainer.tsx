import { useNavigate } from '@tanstack/react-router'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { Toast } from '@/components/ui/Toast'
import { useToast } from '@/lib/toast-context'

/**
 * The toasts: blocks of the app's status column, in flow — never a layer over it.
 *
 * It used to be `fixed inset-x-0 top-[calc(env(safe-area-inset-top)+1rem)] z-50`, which is the last
 * piece of chrome in the app that measured nothing and covered whatever it was on: the first line of
 * `StatusStack` sat underneath it for as long as a toast was up, and the offset was a guess at a
 * height the stack owns (2026-12-11 audit, B). A `fixed` element cannot reserve its space, so there
 * is no offset of it that can be right — the same reason all six banners became blocks of the column.
 *
 * It is the column's last entry: a toast answers something that just happened and takes itself down
 * after a few seconds, so putting it at the page's edge means the strips above it — the ones the
 * reader is in the middle of reading — do not move when one appears.
 */
export function ToastContainer() {
    const navigate = useNavigate()
    const { toasts, removeToast } = useToast()

    if (toasts.length === 0) {
        return null
    }

    return (
        <div
            data-testid="toast-container"
            className="shrink-0 flex flex-col items-center gap-2 border-b border-[var(--app-divider)] bg-[var(--app-bg)] px-3 py-2"
            aria-live="polite"
        >
            {toasts.map((toast) => (
                <Toast
                    key={toast.id}
                    title={toast.title}
                    body={toast.body}
                    action={toast.action ? {
                        label: toast.action.label,
                        onClick: () => {
                            removeToast(toast.id)
                            toast.action?.onClick()
                        }
                    } : undefined}
                    className="cursor-pointer"
                    onClick={() => {
                        removeToast(toast.id)
                        if (toast.sessionId) {
                            void navigate({
                                to: '/sessions/$sessionId',
                                params: { sessionId: toast.sessionId },
                                ...PRESERVE_SESSION_SIDEBAR_SCROLL,
                            })
                            return
                        }
                        if (toast.url) {
                            void navigate({ to: toast.url })
                        }
                    }}
                    onClose={() => removeToast(toast.id)}
                />
            ))}
        </div>
    )
}
