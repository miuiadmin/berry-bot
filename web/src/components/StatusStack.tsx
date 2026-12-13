import { Fragment, type CSSProperties, type ReactNode } from 'react'
import { orderStatusSlots, type StatusStackSlots } from '@/lib/statusStack'
import type { StatusStackMode } from '@/hooks/useStatusStackMode'

/**
 * The top of the app: the status column, then the page.
 *
 * Why it is a layout and not a widget: `--route-safe-area-top` has to have exactly one owner, and the owner has to know
 * whether the top of the screen is the status column or a route's own header. Before this, the shell padded itself by
 * the number a `fixed` banner reported and set `--route-safe-area-top: 0px` from that same number, so the CSS variable
 * had two owners (the shell and every route's `env(safe-area-inset-top)` fallback) and a banner that did not report a
 * height — `Syncing`, `Offline`, `VoiceError`, `RunnerVersionSkew` — silently covered the route header it sat on.
 *
 * Everything the column can show is a block of it (`StatusStrip`, the two cards). Nothing in it may be `fixed`: a
 * positioned layer cannot reserve its space, and this whole change exists because the last set of positioned layers
 * stacked on top of each other. If a status ever genuinely has to float over a page — a modal, not a banner — it
 * belongs outside this component, and `StatusStack.test.tsx` fails when one appears here.
 *
 * Two ways to sit on the page, and the reader picks (`useStatusStackMode`):
 *
 * - `inline` (default) — the column is the first block of the column layout and it takes the safe-area inset itself.
 *   An empty padded block is exactly the band the route headers used to reserve for themselves, so routes always get
 *   `0px` and never add the inset twice. Nothing ever covers anything.
 * - `float` — the column is one `fixed` overlay and the page keeps its full height, so a strip appearing does not push
 *   the page down. The blocks are still blocks of a `flex-col`, so they cannot cover *each other* — that part of the
 *   fix is not up for negotiation. What the reader trades for it is the first few lines of the open route, and the
 *   routes take the inset themselves (`--route-safe-area-top: env(safe-area-inset-top)`) because there is no in-flow
 *   band left to own it. An empty column is not rendered at all in this mode: a `fixed` box that measures nothing is
 *   only a place where clicks go to die.
 */
export function StatusStack({
    slots,
    mode = 'inline',
    children,
}: {
    /** Which status sources are up. One entry per source, so a source cannot appear twice. */
    slots: StatusStackSlots
    /** Where the column sits. See the note above; `inline` is the safe default. */
    mode?: StatusStackMode
    /** The page. It starts below the column, or under it when the column floats. */
    children: ReactNode
}) {
    const ordered = orderStatusSlots(slots)
    const floating = mode === 'float'

    // A floating column with nothing in it is not an overlay, it is an invisible lid over the top of every route.
    if (floating && ordered.length === 0) {
        return (
            <div
                className="h-full min-h-0 flex flex-col"
                style={{ '--route-safe-area-top': 'env(safe-area-inset-top)' } as CSSProperties}
                data-status-stack-mode={mode}
            >
                <div className="flex min-h-0 flex-1 flex-col">{children}</div>
            </div>
        )
    }

    return (
        <div
            className="h-full min-h-0 flex flex-col"
            style={{ '--route-safe-area-top': floating ? 'env(safe-area-inset-top)' : '0px' } as CSSProperties}
            data-status-stack-mode={mode}
        >
            {/* The single owner of the top inset, and of nothing else: `bg-[var(--app-bg)]` so the inset band is the
                same colour whether or not a strip is in it. `z-40` keeps it under the app's modals and menus
                (`z-50`), which are the layers that are allowed to cover a status line. */}
            <div
                data-testid="status-stack"
                className={floating
                    ? 'fixed inset-x-0 top-0 z-40 flex flex-col bg-[var(--app-bg)] pt-[env(safe-area-inset-top)]'
                    : 'shrink-0 flex flex-col bg-[var(--app-bg)] pt-[env(safe-area-inset-top)]'}
            >
                {ordered.map(({ kind, node }) => (
                    <Fragment key={kind}>{node}</Fragment>
                ))}
            </div>
            <div className="flex min-h-0 flex-1 flex-col">{children}</div>
        </div>
    )
}
