import { useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from '@/lib/use-translation'

/**
 * ZCode-style command preview: `$ command` fits in three lines; when the
 * command overflows, a "Show full command" link expands it to ten lines.
 */
export function ZCodeCommandPreview({ command }: { command: string }) {
    const { t } = useTranslation()
    const id = useId()
    const contentRef = useRef<HTMLDivElement>(null)
    const [expanded, setExpanded] = useState(false)
    const [overflowing, setOverflowing] = useState(false)

    useLayoutEffect(() => {
        const element = contentRef.current
        if (!element || expanded) return
        const measure = () => setOverflowing(element.scrollHeight > element.clientHeight + 1)
        measure()
        if (typeof ResizeObserver === 'undefined') return
        const observer = new ResizeObserver(measure)
        observer.observe(element)
        return () => observer.disconnect()
    }, [command, expanded])

    return (
        <div className="min-w-0 flex-1 grid grid-cols-[1ch_minmax(0,1fr)] gap-x-2 gap-y-1 font-mono">
            <div
                id={id}
                ref={contentRef}
                data-testid="zcode-command-preview"
                className={`col-span-2 min-w-0 max-w-full leading-5 ${expanded ? 'max-h-[10lh] overflow-y-auto' : 'max-h-[3lh] overflow-hidden'}`}
            >
                <div className="flex items-start gap-2">
                    <span aria-hidden="true" className="shrink-0 text-[var(--app-hint)]">$</span>
                    <pre className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[13px] text-[var(--app-fg)]">{command}</pre>
                </div>
            </div>
            {overflowing || expanded ? (
                <button
                    type="button"
                    aria-expanded={expanded}
                    aria-controls={id}
                    onClick={() => {
                        if (contentRef.current) contentRef.current.scrollTop = 0
                        setExpanded((value) => !value)
                    }}
                    className="col-start-2 justify-self-start border-0 px-0 font-sans text-xs font-normal text-[var(--app-hint)] hover:text-[var(--app-fg)] focus-visible:underline focus-visible:outline-none"
                >
                    {t(expanded ? 'chat.toolCall.execute.collapseCommand' : 'chat.toolCall.execute.expandCommand')}
                    <span aria-hidden="true" className={`ml-1 inline-block text-[10px] ${expanded ? 'rotate-180' : ''}`}>▾</span>
                </button>
            ) : null}
        </div>
    )
}
