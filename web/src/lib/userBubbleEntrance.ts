/**
 * How a message just sent arrives in the thread.
 *
 * The window keeps a sent message out of the thread proper until the agent has it; until then it is
 * drawn after the thread, in the same list, by PendingUserMessages. That row is what animates.
 */
/** How long a sent message takes to fade in: a short, quiet arrival. */
export const SEND_ENTRANCE_MS = 160
const SEND_ENTRANCE_EASING = 'cubic-bezier(0.2, 0.8, 0.2, 1)'

/**
 * Plays the arrival of a row that was just sent: the row fades in, where it already stands.
 *
 * The tail has followed the row before this runs (HappyThread scrolls it into view), so the row is
 * laid out in its place and nothing of the thread moves for it: no list translation, no scale, no
 * offset. That is the point — a message being taken replaces the row's footer content where the row
 * stands, and no transform in flight can be caught mid-motion by that swap: only opacity runs, and
 * opacity moves nothing.
 *
 * Returns whether anything was played. Nothing is where the page cannot animate or asks not to
 * (reduced motion): the row is painted as it is.
 */
export function playUserBubbleEntrance(options: {
    row: HTMLElement
    reduceMotion: boolean
}): boolean {
    const { row } = options
    if (options.reduceMotion || typeof row.animate !== 'function') return false
    row.animate(
        [
            { opacity: 0 },
            { opacity: 1 },
        ],
        { duration: SEND_ENTRANCE_MS, easing: SEND_ENTRANCE_EASING },
    )
    return true
}
