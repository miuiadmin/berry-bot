import type { SyntaxHighlighterProps } from '@assistant-ui/react-markdown'
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useShikiHighlightedLines, splitCodeLines } from '@/lib/shiki'
import { getCodeGutterTrack } from '@/lib/code-gutter'
import { useCodeWrap } from '@/hooks/useCodeWrap'
import { useRenderTiming } from '@/hooks/useRenderTiming'
import { useTranslation } from '@/lib/use-translation'

// Assistant messages often carry a fenced code block of hundreds of lines.
// Mounting every line as two spans is pure DOM/layout cost on open, while the
// header still copies the full text: render a readable prefix until expanded.
const COLLAPSED_RENDER_LINES = 200
function syntaxCodeLineCount(code: string): number {
    const trimmed = code.endsWith('\n') ? code.slice(0, -1) : code
    let lines = 1
    for (let at = trimmed.indexOf('\n'); at >= 0; at = trimmed.indexOf('\n', at + 1)) lines += 1
    return lines
}
function syntaxCodeLinePrefix(code: string, maxLines: number): string {
    const trimmed = code.endsWith('\n') ? code.slice(0, -1) : code
    let lines = 0
    let pos = 0
    while (lines < maxLines) {
        const next = trimmed.indexOf('\n', pos)
        if (next < 0) return trimmed
        lines += 1
        pos = next + 1
    }
    return trimmed.slice(0, Math.max(0, pos - 1))
}

// `@assistant-ui/react-markdown`'s DefaultCodeBlock renders this component
// (not `Pre`) for every fenced code block that declares a language — i.e.
// almost every real assistant-message code block. `Pre` only covers the
// languageless fallback path. Uses the same per-line row layout as
// CodeBlock: a line-number cell and a code cell share each grid row, so the
// number stays aligned with its line even when the code cell wraps.
export function SyntaxHighlighter(props: SyntaxHighlighterProps) {
    // The block's own element: highlighting waits until it is near the thread viewport.
    const hostRef = useRef<HTMLDivElement>(null)
    const { t } = useTranslation()
    const { codeWrap } = useCodeWrap()
    const [expanded, setExpanded] = useState(false)
    useEffect(() => { setExpanded(false) }, [props.code])
    const totalLines = syntaxCodeLineCount(props.code)
    const isTruncated = !expanded && totalLines > COLLAPSED_RENDER_LINES
    const visibleCode = isTruncated ? syntaxCodeLinePrefix(props.code, COLLAPSED_RENDER_LINES) : props.code
    const highlightedLines = useShikiHighlightedLines(visibleCode, props.language, hostRef)
    const codeLines: ReactNode[] = highlightedLines ?? splitCodeLines(visibleCode)
    const lineNumberWidth = Math.max(String(isTruncated ? totalLines : codeLines.length).length, 3)
    const codeGridStyle = {
        gridTemplateColumns: `${getCodeGutterTrack(lineNumberWidth)} ${codeWrap ? 'minmax(0, 1fr)' : 'max-content'}`
    } satisfies CSSProperties
    // Inline style, not a Tailwind class: `.aui-md :where(pre)
    // { white-space: pre }` in index.css is unlayered CSS that outranks any
    // `@layer` regardless of specificity. The grid container below is a <pre>
    // (so it matches that rule), but an element's own inline style always wins
    // over a stylesheet rule, so the code cells' inline whiteSpace controls
    // wrapping regardless.
    const codeCellStyle = codeWrap
        ? { whiteSpace: 'pre-wrap' as const, wordBreak: 'break-word' as const }
        : { whiteSpace: 'pre' as const }
    useRenderTiming(
        'syntax_highlighter_render',
        `${props.code.length}:${props.language ?? ''}:${isTruncated}`,
        () => ({ chars: props.code.length, lines: totalLines, shown: codeLines.length, collapsed: isTruncated }),
    )

    return (
        <div ref={hostRef} data-berry-code-body="true" className={`aui-md-codeblock min-w-0 w-full max-w-full overflow-y-hidden rounded-b-xl bg-[var(--app-code-bg)] ${codeWrap ? '' : 'overflow-x-auto'}`}>
            <pre
                data-berry-code-grid="true"
                className={`shiki m-0 grid ${codeWrap ? 'w-full' : 'w-max min-w-full'} text-sm font-mono`}
                style={codeGridStyle}
            >
                {codeLines.map((line, index) => {
                    // py lives on the first/last row cells (not the container)
                    // so the gutter background reaches the top and bottom edges.
                    const rowPad = `${index === 0 ? 'pt-3' : ''} ${index === codeLines.length - 1 ? 'pb-3' : ''}`
                    return (
                        <span key={index} className="contents">
                            <span
                                data-line-number
                                aria-hidden="true"
                                className={`select-none bg-[var(--app-code-header-bg)] px-3 text-right text-[var(--app-hint)]/70 ${rowPad}`}
                            >
                                {index + 1}
                            </span>
                            <span data-code-cell className={`pl-4 pr-4 ${rowPad}`} style={codeCellStyle}>
                                {line}
                            </span>
                        </span>
                    )
                })}
            </pre>
            {totalLines > COLLAPSED_RENDER_LINES ? (
                <button
                    type="button"
                    data-berry-code-expand="true"
                    onClick={(event) => {
                        event.stopPropagation()
                        setExpanded((previous) => !previous)
                    }}
                    className="block w-full border-t border-[var(--app-border)] px-3 py-2 text-center text-xs text-[var(--app-hint)] transition-colors hover:bg-[var(--app-code-copy-hover-bg)] hover:text-[var(--app-fg)]"
                >
                    {isTruncated
                        ? t('code.showAllLines', { count: totalLines })
                        : t('code.showFewerLines')}
                </button>
            ) : null}
        </div>
    )
}
