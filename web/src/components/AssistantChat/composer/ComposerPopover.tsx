import { useEffect, useRef, type ReactNode, type RefObject } from 'react'

const FOCUSABLE_SELECTOR = [
    'a[href]',
    'button:not([disabled])',
    'input:not([disabled]):not([type="hidden"])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
].join(',')

/**
 * Anchored popover shown above the composer card. Mirrors ZCode's panel
 * placement: `bottom-full` against the card with a small gap. Never portals —
 * it lives in the composer's stacking context so existing tests and click
 * outside handling stay simple. Dialog popovers get aria-modal and a Tab wrap
 * so keyboard users cannot escape into the page behind an open picker.
 */
export function ComposerPopover(props: {
    open: boolean
    onClose: () => void
    testId: string
    ariaLabel?: string
    role?: string
    className?: string
    anchorRefs?: Array<RefObject<HTMLElement | null>>
    children: ReactNode
}) {
    const panelRef = useRef<HTMLDivElement>(null)
    const onCloseRef = useRef(props.onClose)
    onCloseRef.current = props.onClose
    const anchorRefsRef = useRef(props.anchorRefs)
    anchorRefsRef.current = props.anchorRefs
    const roleRef = useRef(props.role)
    roleRef.current = props.role

    useEffect(() => {
        if (!props.open) return
        const onPointerDown = (event: PointerEvent) => {
            const target = event.target
            if (!(target instanceof Node)) return
            if (panelRef.current?.contains(target)) return
            for (const ref of anchorRefsRef.current ?? []) {
                if (ref.current?.contains(target)) return
            }
            onCloseRef.current()
        }
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) {
                event.preventDefault()
                event.stopPropagation()
                onCloseRef.current()
                return
            }
            if (event.key !== 'Tab' || roleRef.current !== 'dialog') return
            const panel = panelRef.current
            if (!panel) return
            const focusable = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
                .filter((node) => node.offsetParent !== null || node === document.activeElement)
            if (focusable.length === 0) return
            const first = focusable[0]!
            const last = focusable[focusable.length - 1]!
            const active = document.activeElement
            if (event.shiftKey) {
                if (active === first || !panel.contains(active)) {
                    event.preventDefault()
                    last.focus()
                }
            } else if (active === last || !panel.contains(active)) {
                event.preventDefault()
                first.focus()
            }
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        window.addEventListener('keydown', onKeyDown, true)
        return () => {
            document.removeEventListener('pointerdown', onPointerDown, true)
            window.removeEventListener('keydown', onKeyDown, true)
        }
    }, [props.open])

    if (!props.open) return null

    return (
        <div
            ref={panelRef}
            data-testid={props.testId}
            data-composer-popover="true"
            role={props.role}
            aria-modal={props.role === 'dialog' ? true : undefined}
            aria-label={props.ariaLabel}
            className={`absolute bottom-full z-30 mb-2 z-pop-in ${props.className ?? ''}`}
        >
            {props.children}
        </div>
    )
}
