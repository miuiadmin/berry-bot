import { Fragment, type CSSProperties, type ReactNode } from 'react'
import { orderStatusSlots, type StatusStackSlots } from '@/lib/statusStack'

/**
 * The top of the app: the status column, then the page.
 *
 * Why it is a layout and not a widget: `--route-safe-area-top` has to have exactly one owner, and the owner has to know
 * whether the top of the screen is the status column or a route's own header. Before this, the shell padded itself by
 * the number a `fixed` banner reported and set `--route-safe-area-top: 0px` from that same number, so the CSS variable
 * had two owners (the shell and every route's `env(safe-area-inset-top)` fallback) and a banner that did not report a
 * height — `Syncing`, `Offline`, `VoiceError`, `RunnerVersionSkew` — silently covered the route header it sat on.
 *
 * Everything the column can show is a block of it (`StatusStrip`, the two cards). Nothing in it may be a separately
 * positioned layer: a positioned layer cannot reserve its space, and this whole change exists because the last set of
 * positioned layers stacked on top of each other. If a status ever genuinely has to float over a page — a modal, not a
 * banner — it belongs outside this component.
 *
 * The column is one `fixed` overlay and the page keeps its full height, so a strip appearing never pushes the page
 * down. The blocks are still blocks of a `flex-col`, so they cannot cover *each other*. The page keeps its full height
 * and the routes take the safe-area inset themselves (`--route-safe-area-top: env(safe-area-inset-top)`) because there
 * is no in-flow band left to own it. An empty column is not rendered at all: a `fixed` box that measures nothing is
 * only a place where clicks go to die.
 */
export function StatusStack({
    slots,
    children,
}: {
    /** Which status sources are up. One entry per source, so a source cannot appear twice. */
    slots: StatusStackSlots
    /** The page. It keeps its full height and starts under the floating column. */
    children: ReactNode
}) {
    const ordered = orderStatusSlots(slots)

    // An empty column is not an overlay, it is an invisible lid over the top of every route.
    if (ordered.length === 0) {
        return (
            <div
                className="flex h-full min-h-0 w-full max-w-full min-w-0 flex-col overflow-x-hidden"
                style={{ '--route-safe-area-top': 'env(safe-area-inset-top)' } as CSSProperties}
            >
                <div className="flex min-h-0 min-w-0 w-full max-w-full flex-1 flex-col overflow-x-hidden">{children}</div>
            </div>
        )
    }

    return (
        <div
            className="flex h-full min-h-0 w-full max-w-full min-w-0 flex-col overflow-x-hidden"
            style={{ '--route-safe-area-top': 'env(safe-area-inset-top)' } as CSSProperties}
        >
            {/* No background of its own: the column floats over the page, and anything painted behind it would read as
                a band the page is pushed out of — the one thing floating was supposed to stop. Each strip carries its
                own surface, so the gap between them stays the page showing through. `z-40` keeps the column under the
                app's modals and menus (`z-50`), which are the layers allowed to cover a status line. */}
            <div
                data-testid="status-stack"
                className="pointer-events-none fixed inset-x-0 top-0 z-40 flex flex-col pt-[env(safe-area-inset-top)] [&>*]:pointer-events-auto"
            >
                {ordered.map(({ kind, node }) => (
                    <Fragment key={kind}>{node}</Fragment>
                ))}
            </div>
            <div className="flex min-h-0 min-w-0 w-full max-w-full flex-1 flex-col overflow-x-hidden">{children}</div>
        </div>
    )
}