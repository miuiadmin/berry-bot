/**
 * Toolbar label that rolls the new text in when it changes (200ms, matching
 * the ZCode toolbar recipe). Reduced-motion renders static via the shared
 * media query on `.z-rolling-label`.
 */
export function RollingToolbarLabel(props: {
    text: string
    className?: string
}) {
    return (
        <span
            key={props.text}
            data-testid="rolling-toolbar-label"
            className={`z-rolling-label min-w-0 truncate ${props.className ?? ''}`}
        >
            {props.text}
        </span>
    )
}
