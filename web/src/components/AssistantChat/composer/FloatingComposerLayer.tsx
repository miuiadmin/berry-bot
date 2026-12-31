import { useEffect, useRef, type ReactNode, type RefObject } from 'react'

/**
 * Bottom-docked, transparent layer that lets the composer float over the
 * conversation. The thread stays full-height behind it; a measured CSS
 * variable (`--berry-composer-inset`) reserves scroll space in the thread
 * content so the newest rows can always scroll above the floating card.
 */
export function FloatingComposerLayer(props: {
    containerRef: RefObject<HTMLElement | null>
    hidden?: boolean
    testId?: string
    children: ReactNode
}) {
    const layerRef = useRef<HTMLDivElement>(null)
    const containerRef = props.containerRef

    useEffect(() => {
        const layer = layerRef.current
        const container = containerRef.current
        if (!layer || !container) return
        const apply = () => {
            const height = Math.ceil(layer.getBoundingClientRect().height)
            container.style.setProperty('--berry-composer-inset', `${Math.max(0, height)}px`)
        }
        apply()
        let observer: ResizeObserver | null = null
        if (typeof ResizeObserver !== 'undefined') {
            observer = new ResizeObserver(apply)
            observer.observe(layer)
        }
        window.addEventListener('resize', apply)
        return () => {
            observer?.disconnect()
            window.removeEventListener('resize', apply)
            container.style.removeProperty('--berry-composer-inset')
        }
    }, [containerRef])

    return (
        <div
            ref={layerRef}
            data-testid={props.testId ?? 'composer-float-layer'}
            data-floating-composer="true"
            className={`composer-float-layer absolute inset-x-0 bottom-0 z-20 pointer-events-none${props.hidden ? ' max-sm:hidden' : ''}`}
        >
            <div className="pointer-events-auto">{props.children}</div>
        </div>
    )
}
