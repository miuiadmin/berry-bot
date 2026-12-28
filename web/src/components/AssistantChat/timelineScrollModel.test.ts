import { afterEach, describe, expect, it } from 'vitest'
import {
    DEFAULT_PAGE_LATENCY_MS,
    FORWARD_PAGE_RETRY_INTERVAL_MS,
    MAX_PRELOAD_MARGIN_PX,
    MIN_COVERAGE_PROGRESS_PX,
    ReadingAnchorTracker,
    SHORT_WINDOW_AUTO_PAGE_MAX,
    ShortWindowAutoPageBudget,
    UpwardVelocityTracker,
    forwardPageRequestAllowed,
    nextLatencyEma,
    predictivePreloadMarginPx,
    rawMessageIdFromRowId,
    readingAnchorShiftPx,
    resolveScrollAnchorTarget,
    scrollTopAtDistanceFromTail
} from './timelineScrollModel'

afterEach(() => {
    document.body.innerHTML = ''
})

describe('ReadingAnchorTracker', () => {
    it('returns no compensation before anything is recorded', () => {
        const tracker = new ReadingAnchorTracker()
        expect(tracker.anchorId).toBeNull()
        expect(tracker.compensationFor({ id: 'row', topOffset: 40 }, 100, { viewportHeight: 600 })).toBeNull()
    })

    it('compensates drift from content growth above the reading row', () => {
        const tracker = new ReadingAnchorTracker()
        tracker.record({ id: 'row-8', topOffset: 120 }, 900)
        // An image above finished loading: the row moved 300px down while the
        // reader never touched the wheel.
        expect(tracker.compensationFor({ id: 'row-8', topOffset: 420 }, 900, { viewportHeight: 600 })).toBe(300)
    })

    it('compensates shrinkage above the row with a negative delta', () => {
        const tracker = new ReadingAnchorTracker()
        tracker.record({ id: 'row-8', topOffset: 420 }, 900)
        expect(tracker.compensationFor({ id: 'row-8', topOffset: 120 }, 900, { viewportHeight: 600 })).toBe(-300)
    })

    it('takes the reader\'s own movement out: a fling still running when the rows land is not drift', () => {
        const tracker = new ReadingAnchorTracker()
        // Measured 2026-12-28 on a phone-like open: the finger had lifted, its fling still creeping
        // (5318 → 5276), when two rows landed 637 px above the row being read.
        tracker.record({ id: 'row-8', topOffset: -825 }, 5318)
        expect(tracker.compensationFor({ id: 'row-8', topOffset: -146 }, 5276, { viewportHeight: 725 })).toBe(637)
        // The reader scrolled up 250 px and an image above the row added 50 more: only the 50 is the content's.
        tracker.record({ id: 'row-8', topOffset: 120 }, 900)
        expect(tracker.compensationFor({ id: 'row-8', topOffset: 420 }, 650, { viewportHeight: 600 })).toBe(50)
    })

    it('adopts a position the reader moved to when the content did not change', () => {
        const tracker = new ReadingAnchorTracker()
        tracker.record({ id: 'row-8', topOffset: 120 }, 900)
        // Up 250 px: the row sits 250 px lower in the viewport, and nothing else moved.
        expect(tracker.compensationFor({ id: 'row-8', topOffset: 370 }, 650, { viewportHeight: 600 })).toBeNull()
    })

    it('does not compensate across more movement than a gesture accounts for', () => {
        const tracker = new ReadingAnchorTracker()
        tracker.record({ id: 'row-8', topOffset: 120 }, 900)
        // More than a viewport since the record is a scroll the thread itself made (a page restore that
        // did not record again), not the reader: guessing would move them twice.
        expect(tracker.compensationFor({ id: 'row-8', topOffset: 420 }, 200, { viewportHeight: 600 })).toBeNull()
    })

    it('ignores drift for a different row and sub-pixel noise', () => {
        const tracker = new ReadingAnchorTracker()
        tracker.record({ id: 'row-8', topOffset: 120 }, 900)
        expect(tracker.compensationFor({ id: 'row-9', topOffset: 420 }, 900, { viewportHeight: 600 })).toBeNull()
        expect(tracker.compensationFor({ id: 'row-8', topOffset: 120.4 }, 900, { viewportHeight: 600 })).toBeNull()
    })

    it('treats a drift larger than the window as a replacement, not layout churn', () => {
        const tracker = new ReadingAnchorTracker()
        tracker.record({ id: 'row-8', topOffset: 120 }, 900)
        // 4 viewports of movement with an unchanged scrollTop is a swapped
        // window; compensating would jump the reader somewhere arbitrary.
        expect(tracker.compensationFor({ id: 'row-8', topOffset: 2_600 }, 900, { viewportHeight: 600 })).toBeNull()
    })

    it('clears on a null record (tail following) and on reset', () => {
        const tracker = new ReadingAnchorTracker()
        tracker.record({ id: 'row-8', topOffset: 120 }, 900)
        tracker.record(null, 900)
        expect(tracker.anchorId).toBeNull()
        expect(tracker.peek()).toBeNull()
        tracker.record({ id: 'row-9', topOffset: 10 }, 50)
        expect(tracker.peek()).toEqual({ id: 'row-9', topOffset: 10, scrollTop: 50 })
        tracker.reset()
        expect(tracker.anchorId).toBeNull()
    })

    it('readingAnchorShiftPx: the row\'s place in the content, the viewport\'s movement taken out', () => {
        // Same numbers as the fling case above, read one way: where the row sits in the content went
        // from 5318 − 825 = 4493 to 5276 − 146 = 5130.
        expect(readingAnchorShiftPx({ topOffset: -825, scrollTop: 5318 }, -146, 5276)).toBe(637)
        // No content change, reader moved: 900 + 120 = 650 + 370.
        expect(readingAnchorShiftPx({ topOffset: 120, scrollTop: 900 }, 370, 650)).toBe(0)
        // Rows removed above the row.
        expect(readingAnchorShiftPx({ topOffset: 420, scrollTop: 900 }, 120, 900)).toBe(-300)
    })

    it('scrollTopAtDistanceFromTail: the same distance above a new tail, never above its top', () => {
        // The open's first page: 789 px of rows in a 725 px viewport, read 53 px up from its end (scrollTop 11);
        // the reconcile's window is 6355 px. The reader is put 53 px above the new tail, not at its top.
        expect(scrollTopAtDistanceFromTail(789, 725, 53)).toBe(11)
        expect(scrollTopAtDistanceFromTail(6355, 725, 53)).toBe(5577)
        expect(scrollTopAtDistanceFromTail(6355, 725, 20_000)).toBe(0)
        expect(scrollTopAtDistanceFromTail(6355, 725, -4)).toBe(5630)
    })
})

describe('UpwardVelocityTracker + predictivePreloadMarginPx', () => {
    it('measures upward velocity and reports zero for downward or stale motion', () => {
        const tracker = new UpwardVelocityTracker()
        tracker.push(1000, 0)
        tracker.push(700, 100)
        tracker.push(400, 200)
        expect(tracker.upwardVelocityPxPerMs(200)).toBe(3)
        tracker.reset()
        tracker.push(400, 0)
        tracker.push(700, 200)
        expect(tracker.upwardVelocityPxPerMs(200)).toBe(0)
        tracker.reset()
        tracker.push(1000, 0)
        tracker.push(400, 50)
        expect(tracker.upwardVelocityPxPerMs(10_000)).toBe(0)
    })

    it('returns the base margin without usable velocity or latency', () => {
        const base = predictivePreloadMarginPx({
            velocityPxPerMs: 0,
            pageLatencyMs: DEFAULT_PAGE_LATENCY_MS,
            baseMarginPx: 200,
            maxMarginPx: MAX_PRELOAD_MARGIN_PX
        })
        expect(base).toBe(200)
        expect(predictivePreloadMarginPx({
            velocityPxPerMs: 2,
            pageLatencyMs: 0,
            baseMarginPx: 200,
            maxMarginPx: MAX_PRELOAD_MARGIN_PX
        })).toBe(200)
    })

    it('grows with velocity × latency and caps at the maximum', () => {
        // 2 px/ms × 300 ms = 600 px of predicted travel.
        expect(predictivePreloadMarginPx({
            velocityPxPerMs: 2,
            pageLatencyMs: 300,
            baseMarginPx: 200,
            maxMarginPx: MAX_PRELOAD_MARGIN_PX
        })).toBe(600)
        expect(predictivePreloadMarginPx({
            velocityPxPerMs: 6,
            pageLatencyMs: 300,
            baseMarginPx: 200,
            maxMarginPx: MAX_PRELOAD_MARGIN_PX
        })).toBe(MAX_PRELOAD_MARGIN_PX)
        // Slow reader: predicted travel under the base stays at the base.
        expect(predictivePreloadMarginPx({
            velocityPxPerMs: 0.2,
            pageLatencyMs: 300,
            baseMarginPx: 200,
            maxMarginPx: MAX_PRELOAD_MARGIN_PX
        })).toBe(200)
    })
})

describe('ShortWindowAutoPageBudget', () => {
    it('fills a short window at most twice beyond the first page', () => {
        const budget = new ShortWindowAutoPageBudget()
        expect(budget.pagesLeft).toBe(SHORT_WINDOW_AUTO_PAGE_MAX)
        expect(budget.canAutoLoad(true)).toBe(true)
        budget.consume()
        budget.consume()
        expect(budget.canAutoLoad(true)).toBe(false)
        expect(budget.pagesLeft).toBe(0)
    })

    it('never auto-loads a window that is not short, and re-arms when it fills', () => {
        const budget = new ShortWindowAutoPageBudget()
        budget.consume()
        budget.consume()
        expect(budget.canAutoLoad(false)).toBe(false)
        budget.noteWindow(false)
        expect(budget.canAutoLoad(true)).toBe(true)
        // A still-short window does not silently re-arm.
        const held = new ShortWindowAutoPageBudget()
        held.consume()
        held.noteWindow(true)
        expect(held.pagesLeft).toBe(1)
    })
})

describe('forwardPageRequestAllowed', () => {
    const options = { retryIntervalMs: FORWARD_PAGE_RETRY_INTERVAL_MS }

    it('allows the first request and one that applied a page', () => {
        expect(forwardPageRequestAllowed(
            { loading: false, lastRequestedAt: 0, lastRequestedHistoryVersion: null },
            1_000, 5, options
        )).toBe(true)
        expect(forwardPageRequestAllowed(
            { loading: false, lastRequestedAt: 1_000, lastRequestedHistoryVersion: 5 },
            1_100, 6, options
        )).toBe(true)
    })

    it('blocks an in-flight request and throttles a no-progress retry', () => {
        expect(forwardPageRequestAllowed(
            { loading: true, lastRequestedAt: 1_000, lastRequestedHistoryVersion: 5 },
            1_100, 5, options
        )).toBe(false)
        expect(forwardPageRequestAllowed(
            { loading: false, lastRequestedAt: 1_000, lastRequestedHistoryVersion: 5 },
            1_100, 5, options
        )).toBe(false)
        expect(forwardPageRequestAllowed(
            { loading: false, lastRequestedAt: 1_000, lastRequestedHistoryVersion: 5 },
            1_000 + FORWARD_PAGE_RETRY_INTERVAL_MS, 5, options
        )).toBe(true)
    })
})

describe('nextLatencyEma', () => {
    it('clamps samples and blends them into the running estimate', () => {
        expect(nextLatencyEma(350, 50)).toBe(260)
        expect(nextLatencyEma(350, 60_000)).toBe(1_745)
        // A non-finite sample adopts the previous estimate unchanged.
        expect(nextLatencyEma(350, Number.NaN)).toBe(350)
        expect(nextLatencyEma(0, 400)).toBe(Math.round(DEFAULT_PAGE_LATENCY_MS * 0.7 + 400 * 0.3))
    })
})

describe('rawMessageIdFromRowId + resolveScrollAnchorTarget', () => {
    function buildThread(): { viewport: HTMLElement; list: HTMLElement } {
        const viewport = document.createElement('div')
        const list = document.createElement('div')
        list.className = 'happy-thread-messages'
        viewport.append(list)
        document.body.append(viewport)
        return { viewport, list }
    }

    it('parses the raw message id out of a rendered row id', () => {
        expect(rawMessageIdFromRowId('berry-message-user-text:raw-msg-9')).toBe('raw-msg-9')
        expect(rawMessageIdFromRowId('berry-message-tool-group:live-1')).toBe('live-1')
        expect(rawMessageIdFromRowId('berry-message-plain')).toBeNull()
        expect(rawMessageIdFromRowId('other-prefix:x')).toBeNull()
        expect(rawMessageIdFromRowId('berry-message-user-text:')).toBeNull()
    })

    it('resolves the anchor by row id first', () => {
        const { viewport, list } = buildThread()
        const row = document.createElement('div')
        row.id = 'berry-message-user-text:raw-1'
        list.append(row)
        expect(resolveScrollAnchorTarget(viewport, { id: 'berry-message-user-text:raw-1' })).toBe(row)
    })

    it('falls back to the merged row carrying the anchor source message', () => {
        // A page merged the anchored tool row into a group: the old row id
        // no longer exists in the DOM, and the group row carries every
        // source id it absorbed.
        const { viewport, list } = buildThread()
        const merged = document.createElement('div')
        merged.id = 'berry-message-tool-group:merged-7'
        merged.setAttribute('data-berry-source-message-ids', 'raw-39 raw-41 raw-42')
        list.append(merged)
        expect(resolveScrollAnchorTarget(viewport, { id: 'berry-message-tool-call:raw-41' })).toBe(merged)
    })

    it('falls back to a single-source or part-id marker inside the row', () => {
        const { viewport, list } = buildThread()
        const row = document.createElement('div')
        row.id = 'berry-message-agent:agent-3'
        const marker = document.createElement('span')
        marker.setAttribute('data-berry-source-message-id', 'raw-77')
        row.append(marker)
        list.append(row)
        // The exact marker is the block's own position inside a possibly huge row.
        expect(resolveScrollAnchorTarget(viewport, { id: 'berry-message-user-text:raw-77' })).toBe(marker)

        const partRow = document.createElement('div')
        partRow.id = 'berry-message-agent:agent-4'
        partRow.setAttribute('data-berry-source-part-message-ids', 'raw-80 raw-81')
        list.append(partRow)
        expect(resolveScrollAnchorTarget(viewport, { id: 'berry-message-user-text:raw-81' })).toBe(partRow)
    })

    it('returns null when nothing names the anchor', () => {
        const { viewport, list } = buildThread()
        const other = document.createElement('div')
        other.id = 'berry-message-user-text:raw-99'
        list.append(other)
        expect(resolveScrollAnchorTarget(viewport, { id: 'berry-message-tool-call:raw-41' })).toBeNull()
        // A row with the anchor's id outside this viewport is not this
        // viewport's to restore, and carries no source marker to match.
        const outside = document.createElement('div')
        outside.id = 'berry-message-user-text:raw-100'
        document.body.append(outside)
        expect(resolveScrollAnchorTarget(viewport, { id: 'berry-message-user-text:raw-100' })).toBeNull()
    })
})
