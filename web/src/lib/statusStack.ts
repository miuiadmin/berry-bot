/**
 * The top of every screen is one column of status, in flow, in a fixed priority order.
 *
 * The five strips/cards used to be six `fixed` layers that knew each other's pixel offsets: `ReconnectingBanner`
 * reported its own height, `PwaUpdateBanner` guessed `top-[calc(env(safe-area-inset-top)+3rem)]` from whether a strip
 * *might* be up, `RunnerVersionSkewBanner` guessed `top-2` / `top-10`, and `Syncing` / `Offline` / `VoiceError` guessed
 * nothing at all and simply sat on top of whatever was underneath (2026-12-11 audit, W2). Every combination of two of
 * them overlapped, and the only measured one was the connection strip.
 *
 * Now nothing floats: each source renders a block of this column, the column takes the safe-area inset once, and the
 * shell hands the routes `--route-safe-area-top: 0px` so no route header adds the inset a second time. A source cannot
 * overlap another one because a block in a column has no other place to be.
 *
 * Order, top to bottom (the reason each slot sits where it does):
 *
 * 1. `reconnecting` — the line is down; while it is down it is the only thing worth saying.
 * 2. `syncing`      — the line is back and catching up: the same strip, one step later.
 * 3. `offline`      — no network at all. Below the two above because they already say it when they are up (the strip
 *                     and the offline one are mutually exclusive, see `OfflineBanner`).
 * 4. `voice-error`  — one feature failed; short-lived, and it is information, not a call to act.
 * 5. `runner-skew`  — a machine needs a restart: an action card, but about one machine, not the whole app.
 * 6. `pwa-update`   — the whole shell is stale and the reader has to reload. Second to last, because it is the tallest
 *                     card and the least urgent of the banners; the reader decides when.
 * 7. `toast`        — a notice about something that just happened, which takes itself down. Below everything else, at
 *                     the edge of the page: the blocks above it are the ones staying up, and a block that comes and
 *                     goes must not move them (2026-12-11 audit, B — it used to be `fixed` and covered this column).
 *
 * One slot per source, by construction: the map is keyed by slot, so two cards of the same source cannot both be in the
 * column at once (the settings page used to be able to mount its own copy of the update card beside the global one).
 */
import type { ReactNode } from 'react'

export type StatusSlotKind =
    | 'reconnecting'
    | 'syncing'
    | 'offline'
    | 'voice-error'
    | 'runner-skew'
    | 'pwa-update'
    | 'toast'

/** Top to bottom. The stack renders in this order whatever order the slots were handed over in. */
export const STATUS_STACK_ORDER: readonly StatusSlotKind[] = [
    'reconnecting',
    'syncing',
    'offline',
    'voice-error',
    'runner-skew',
    'pwa-update',
    'toast'
]

export type StatusStackSlots = Partial<Record<StatusSlotKind, ReactNode>>

/**
 * The column's content, in priority order. Empty entries (`null`, `undefined`, `false`, the strings React renders
 * nothing for) are dropped so a slot that is switched off leaves no block behind.
 */
export function orderStatusSlots(slots: StatusStackSlots): Array<{ kind: StatusSlotKind; node: ReactNode }> {
    const ordered: Array<{ kind: StatusSlotKind; node: ReactNode }> = []
    for (const kind of STATUS_STACK_ORDER) {
        const node = slots[kind]
        if (node === null || node === undefined || node === false || node === '') continue
        ordered.push({ kind, node })
    }
    return ordered
}
