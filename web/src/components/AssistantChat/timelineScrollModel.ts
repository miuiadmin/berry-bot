/**
 * Pure scroll/anchor models for the chat timeline viewport (V3 Web M3).
 *
 * Everything here is framework-free and DOM-light so the reading-position
 * invariants can be unit-tested directly; the React glue lives in
 * `HappyThread.tsx` and only measures and applies what these decide.
 *
 * Three independent concerns, deliberately not one state machine:
 *  - `ReadingAnchorTracker`: keeps the row the user is reading at a fixed
 *    viewport offset while content above it resizes asynchronously (Shiki
 *    highlighting, images, math, tool groups folding open).
 *  - `UpwardVelocityTracker` + `predictivePreloadMarginPx`: how far ahead of
 *    the top edge an older page should be requested, from measured scroll
 *    velocity and measured page latency, instead of a fixed 200px.
 *  - `ShortWindowAutoPageBudget` / `forwardPageRequestAllowed`: bounded and
 *    de-duplicated demand for automatic page fills.
 */

/** Minimum |px| a reading-anchor drift must reach before compensating. */
export const READING_ANCHOR_COMPENSATE_MIN_PX = 1
/** Drift larger than this many viewport heights is a replaced window, not layout churn. */
export const READING_ANCHOR_COMPENSATE_MAX_VIEWPORTS = 4
/**
 * Viewport movement since the record that still reads as the reader's own (the tail of a released finger's
 * fling, a wheel tick still arriving). More is a scroll the thread itself made or a swapped window, and the
 * record says nothing about it.
 */
export const READING_ANCHOR_MOVE_MAX_VIEWPORTS = 1
/** Base preload margin (the previous fixed trigger distance). */
export const HISTORY_PRELOAD_MARGIN_PX = 200
/** Cap for the predictive preload margin: roughly one screen. */
export const MAX_PRELOAD_MARGIN_PX = 900
/** First latency estimate before any older page has been measured. */
export const DEFAULT_PAGE_LATENCY_MS = 350
/** New upward progress required before an auto-paused coverage run may continue. */
export const MIN_COVERAGE_PROGRESS_PX = 50
/** Auto pages a short window may fill beyond the first one (V3: "最多再取两页"). */
export const SHORT_WINDOW_AUTO_PAGE_MAX = 2
/** Minimum spacing between forward-page requests that made no progress. */
export const FORWARD_PAGE_RETRY_INTERVAL_MS = 800

export type ReadingAnchorSample = { id: string; topOffset: number } | null

/**
 * Holds the last reading anchor (the row the reader is looking at, and its
 * offset from the viewport top) together with the scrollTop it was captured
 * at. `compensationFor` then tells how far the row's own place in the
 * content moved — what appeared above it — with the reader's movement
 * since taken out, so that the reader is kept on their row whether or not
 * a fling of theirs was still running when the content changed.
 */
export class ReadingAnchorTracker {
    private sample: { id: string; topOffset: number; scrollTop: number } | null = null

    /** The row currently pinned, or null while the tail is being followed. */
    get anchorId(): string | null {
        return this.sample?.id ?? null
    }

    /** The last record as it stands: the row, its offset and the scrollTop it was read at. */
    peek(): { id: string; topOffset: number; scrollTop: number } | null {
        return this.sample
    }

    record(anchor: ReadingAnchorSample, scrollTop: number): void {
        if (!anchor) {
            this.sample = null
            return
        }
        this.sample = { id: anchor.id, topOffset: anchor.topOffset, scrollTop }
    }

    reset(): void {
        this.sample = null
    }

    /**
     * The scrollTop delta that keeps the recorded row where the reader's
     * own movement since the record leaves it, or null when the change must
     * not be compensated: no recorded anchor, another row is the one being
     * read now, the viewport moved more than a gesture accounts for since
     * the record, the row did not move in the content, or it moved too far
     * to be layout churn (the window was replaced; guessing would jump the
     * reader).
     */
    compensationFor(
        measured: ReadingAnchorSample,
        currentScrollTop: number,
        options: { viewportHeight: number }
    ): number | null {
        const sample = this.sample
        if (!sample || !measured || measured.id !== sample.id) return null
        const moved = currentScrollTop - sample.scrollTop
        if (Math.abs(moved) > Math.max(1, options.viewportHeight) * READING_ANCHOR_MOVE_MAX_VIEWPORTS) return null
        const delta = readingAnchorShiftPx(sample, measured.topOffset, currentScrollTop)
        if (Math.abs(delta) < READING_ANCHOR_COMPENSATE_MIN_PX) return null
        if (Math.abs(delta) > Math.max(1, options.viewportHeight) * READING_ANCHOR_COMPENSATE_MAX_VIEWPORTS) return null
        return delta
    }
}

/**
 * How far a row's own place in the content moved since it was recorded:
 * what appeared or vanished above its top, with the viewport's movement
 * since (the reader's scroll) taken out. Adding it to scrollTop keeps
 * whatever the reader had scrolled to on that row.
 */
export function readingAnchorShiftPx(
    sample: { topOffset: number; scrollTop: number },
    rowTopOffset: number,
    currentScrollTop: number
): number {
    return (currentScrollTop - sample.scrollTop) + (rowTopOffset - sample.topOffset)
}

/**
 * The scrollTop that puts a viewport `fromTail` px above the end of a
 * window: a reader who left the tail by that much is kept that far from
 * the next window's tail.
 */
export function scrollTopAtDistanceFromTail(
    scrollHeight: number,
    clientHeight: number,
    fromTail: number
): number {
    return Math.max(0, scrollHeight - clientHeight - Math.max(0, fromTail))
}

/** Tracks recent scrollTop samples to estimate upward scroll velocity. */
export class UpwardVelocityTracker {
    private samples: Array<{ scrollTop: number; at: number }> = []

    constructor(
        private readonly windowMs: number = 320,
        private readonly maxSamples: number = 24
    ) {}

    push(scrollTop: number, at: number): void {
        this.samples.push({ scrollTop, at })
        while (this.samples.length > this.maxSamples) this.samples.shift()
        const cutoff = at - this.windowMs
        while (this.samples.length > 2 && this.samples[0]!.at < cutoff) {
            this.samples.shift()
        }
    }

    /** Positive px/ms while the reader is moving up, else 0. */
    upwardVelocityPxPerMs(now: number): number {
        const recent = this.samples.filter((sample) => now - sample.at <= this.windowMs)
        if (recent.length < 2) return 0
        const first = recent[0]!
        const last = recent[recent.length - 1]!
        const dt = last.at - first.at
        if (dt <= 0) return 0
        const velocity = (first.scrollTop - last.scrollTop) / dt
        return velocity > 0 ? velocity : 0
    }

    reset(): void {
        this.samples = []
    }
}

/**
 * The distance ahead of the top edge at which an older page should be
 * requested: at least the base margin, and as far ahead as the reader will
 * travel during one measured page latency while scrolling at the current
 * velocity, capped so one fast fling cannot arm several screens at once.
 */
export function predictivePreloadMarginPx(options: {
    velocityPxPerMs: number
    pageLatencyMs: number
    baseMarginPx: number
    maxMarginPx: number
}): number {
    const { velocityPxPerMs, pageLatencyMs, baseMarginPx, maxMarginPx } = options
    if (
        !Number.isFinite(velocityPxPerMs) || velocityPxPerMs <= 0
        || !Number.isFinite(pageLatencyMs) || pageLatencyMs <= 0
    ) {
        return baseMarginPx
    }
    const predicted = velocityPxPerMs * pageLatencyMs
    return Math.min(maxMarginPx, Math.max(baseMarginPx, predicted))
}

/**
 * A short window (content shorter than the viewport) may keep filling
 * automatically while budget remains; anything else requires renewed reader
 * progress. The budget resets once the window is no longer short, so a later
 * collapse back to short starts a fresh, bounded episode.
 */
export class ShortWindowAutoPageBudget {
    private remaining: number

    constructor(
        private readonly maxPages: number = SHORT_WINDOW_AUTO_PAGE_MAX
    ) {
        this.remaining = maxPages
    }

    canAutoLoad(isShortWindow: boolean): boolean {
        return isShortWindow && this.remaining > 0
    }

    consume(): void {
        if (this.remaining > 0) this.remaining -= 1
    }

    noteWindow(isShortWindow: boolean): void {
        if (!isShortWindow) this.reset()
    }

    reset(): void {
        this.remaining = this.maxPages
    }

    get pagesLeft(): number {
        return this.remaining
    }
}

/**
 * Forward-page demand de-duplication: a request that produced no applied
 * page (same history version) is only retried after the interval, so a
 * synchronous local fill keeps advancing page by page while a failing fill
 * cannot spin the request loop.
 */
export function forwardPageRequestAllowed(
    state: {
        loading: boolean
        lastRequestedAt: number
        lastRequestedHistoryVersion: number | null
    },
    now: number,
    historyVersion: number,
    options: { retryIntervalMs: number }
): boolean {
    if (state.loading) return false
    if (state.lastRequestedHistoryVersion === null) return true
    if (historyVersion !== state.lastRequestedHistoryVersion) return true
    return now - state.lastRequestedAt >= options.retryIntervalMs
}

/** Exponential moving average of older-page request latency, clamped to sane bounds. */
export function nextLatencyEma(previousMs: number, sampleMs: number): number {
    const clamped = Math.min(5_000, Math.max(50, Number.isFinite(sampleMs) ? sampleMs : previousMs))
    const previous = Number.isFinite(previousMs) && previousMs > 0 ? previousMs : DEFAULT_PAGE_LATENCY_MS
    return Math.round(previous * 0.7 + clamped * 0.3)
}

const ROW_ID_PREFIX = /^berry-message-(.+)$/

/**
 * The raw message id behind a rendered row id (`berry-message-<kind>:<rawId>`),
 * mirroring how `anchorMessageIdFromAnchor` parses the DOM id.
 */
export function rawMessageIdFromRowId(rowId: string): string | null {
    const match = ROW_ID_PREFIX.exec(rowId)
    if (!match) return null
    const kindAndRaw = match[1]!
    const separator = kindAndRaw.indexOf(':')
    if (separator < 0) return null
    const raw = kindAndRaw.slice(separator + 1)
    return raw.length > 0 ? raw : null
}

function cssEscapeValue(value: string): string {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
        return CSS.escape(value)
    }
    return value.replace(/[^a-zA-Z0-9_-]/g, (character) => `\\${character}`)
}

/**
 * Resolve the element a scroll anchor points at. The primary path is the row
 * id; when a page that merges tool rows into one group rewrote that id, the
 * merged card still carries the source ids of every row it absorbed, so the
 * anchor's source message names the card that now holds its row.
 */
export function resolveScrollAnchorTarget(
    viewport: HTMLElement,
    anchor: { id: string }
): HTMLElement | null {
    const byId = document.getElementById(anchor.id)
    if (byId && viewport.contains(byId)) {
        return byId
    }
    if (!anchor.id.startsWith('berry-message-')) return null
    const rowMessageId = anchor.id.slice('berry-message-'.length)
    const rawId = rawMessageIdFromRowId(anchor.id)
    const candidates: string[] = [rowMessageId]
    if (rawId) candidates.push(rawId)
    // A group row's id carries a kind prefix of its own
    // (`berry-message-tool-group:tool-group:<callId>`): the call id a
    // regrouped row lists as its source is the part after the last colon.
    const nested = rowMessageId.slice(rowMessageId.lastIndexOf(':') + 1)
    if (nested && !candidates.includes(nested)) candidates.push(nested)
    // A thinking block's store row is `live-stream:<stream id>`: a joined
    // card lists that id among its sources.
    if (rawId && !candidates.includes(`live-stream:${rawId}`)) candidates.push(`live-stream:${rawId}`)
    if (nested && !candidates.includes(`live-stream:${nested}`)) candidates.push(`live-stream:${nested}`)
    // A tool-group anchor names its boundary call; the ToolCard inside the
    // group carries `data-berry-source-message-id="tool-call:<callId>"`.
    for (const id of [nested, rawId]) {
        if (!id) continue
        for (const prefix of ['tool-call:', 'tool-result:']) {
            const candidate = `${prefix}${id}`
            if (!candidates.includes(candidate)) candidates.push(candidate)
        }
    }

    // The block itself, when a joined or regrouped row still renders the
    // anchored message with its exact source id: its top is the anchored
    // position even when the row around it grew by prepended blocks.
    for (const candidate of candidates) {
        const exact = viewport.querySelector<HTMLElement>(
            `[data-berry-source-message-id="${cssEscapeValue(candidate)}"]`
        )
        if (exact) return exact
    }

    // A row that lists the id among the sources it represents (a merged card
    // or a regrouped tool group). Joined assistant cards share the union of
    // their blocks' ids, so prefer the row whose own id names the call.
    const unionSelector = candidates.flatMap((candidate) => {
        const escaped = cssEscapeValue(candidate)
        return [
            `[data-berry-source-message-ids~="${escaped}"]`,
            `[data-berry-source-part-message-ids~="${escaped}"]`
        ]
    }).join(',')
    const hits = Array.from(viewport.querySelectorAll<HTMLElement>(unionSelector))
    if (hits.length === 0) return null
    const rows = hits.map((hit) => hit.closest<HTMLElement>('.happy-thread-messages > [id]') ?? hit)
    for (const candidate of candidates) {
        const own = rows.find((row) => row.id.includes(candidate))
        if (own) return own
    }
    return rows[0]!
}
