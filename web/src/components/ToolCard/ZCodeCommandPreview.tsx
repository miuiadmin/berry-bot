import { useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from '@/lib/use-translation'
import { cn } from '@/lib/utils'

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
        <div className="min-w-0 flex-1 grid grid-cols-[1ch_minmax(0,1fr)] gap-x-2 gap-y-1 font-mono text-ui-base">
            <div
                id={id}
                ref={contentRef}
                data-testid="zcode-command-preview"
                tabIndex={expanded ? 0 : undefined}
                className={`col-span-2 -mr-3 min-w-0 max-w-full pr-3 leading-5 ${expanded ? 'max-h-[10lh] overflow-y-auto' : 'max-h-[3lh] overflow-hidden'}`}
            >
                <div className="flex items-start gap-2">
                    <span aria-hidden="true" className="shrink-0 text-[var(--app-fg-subtle)]">$</span>
                    <pre className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[var(--app-fg)]">{command}</pre>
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
                    className="col-start-2 inline-flex items-center gap-1 justify-self-start border-0 px-0 font-sans text-ui-sm font-normal text-[var(--app-fg-subtle)] hover:text-[var(--app-fg)] focus-visible:underline focus-visible:outline-none"
                >
                    {t(expanded ? 'chat.toolCall.execute.collapseCommand' : 'chat.toolCall.execute.expandCommand')}
                    <svg
                        aria-hidden="true"
                        viewBox="0 0 24 24"
                        fill="none"
                        className={cn('h-3 w-3 shrink-0 transition-transform duration-200', expanded && 'rotate-180')}
                    >
                        <path d="m6 9 6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                </button>
            ) : null}
        </div>
    )
}
