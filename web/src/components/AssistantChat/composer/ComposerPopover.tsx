import { useEffect, useRef, type ReactNode, type RefObject } from 'react'

/**
 * Anchored popover shown above the composer card. Mirrors ZCode's panel
 * placement: `bottom-full` against the card with a small gap. Never portals —
 * it lives in the composer's stacking context so existing tests and click
 * outside handling stay simple.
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
            if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
            event.preventDefault()
            event.stopPropagation()
            onCloseRef.current()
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
            aria-label={props.ariaLabel}
            className={`absolute bottom-full z-30 mb-2 z-pop-in ${props.className ?? ''}`}
        >
            {props.children}
        </div>
    )
}