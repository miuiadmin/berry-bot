/**
 * Where the transcript of each session last changed, per bridge.
 *
 * The old Web marks a session unread while its content revision is past the
 * read watermark, and takes a page served at the tail as read through the
 * session's head. The hub's head (`lastSeq`) moves on every journal event,
 * status-only ones included — a turn ending, a prompt settling — so a session
 * read to its last row would turn unread again the moment its turn ended.
 * The bridge therefore remembers the journal position of the latest transcript
 * event (a message, a tool call, a notice…) and the session list takes its
 * content revision from there.
 *
 * Kept apart from the bridge and the event hub so that neither owns the other:
 * the hub notes positions as events pass, the bridge stamps its cached
 * sessions with them. Keyed by the owner they belong to, so two bridges (or a
 * test's stand-in) never see each other's sessions.
 */

/** Events that put or change the session's visible transcript (a settled message, a notice/error/plan/goal card,
 *  a permission or question card, a background/subagent/workflow update, an artifact). Streaming deltas, tool
 *  ticks, usage and status events are not new reading; the hub's `transcriptSeq` uses the same set. */
export const TRANSCRIPT_EVENT_TYPE = /^(?:message\.settled|notice|artifact\.|error\.|context\.compaction\.|plan\.|goal\.|background\.(?:started|updated|finished|lost|attention)|subagent\.|workflow\.|permission\.|question\.)/

interface TranscriptPosition {
    epoch: number
    seq: number
}

const positions = new WeakMap<object, Map<string, TranscriptPosition>>()

function positionsOf(owner: object): Map<string, TranscriptPosition> {
    let map = positions.get(owner)
    if (!map) {
        map = new Map()
        positions.set(owner, map)
    }
    return map
}

/** A transcript event of a session reached the bridge, at the journal's (`epoch`, `seq`). */
export function noteTranscriptEvent(owner: object, sessionId: string, epoch: number, seq: number): void {
    if (!sessionId || !Number.isFinite(epoch) || !Number.isFinite(seq) || seq < 0) return
    const previous = positionsOf(owner).get(sessionId)
    // A new epoch numbers the journal again (a rewind, a fork), so positions
    // are kept per epoch and never compared across them.
    if (previous && previous.epoch === epoch && previous.seq >= seq) return
    positionsOf(owner).set(sessionId, { epoch, seq })
}

/** The transcript position last seen in a session (`null` when none was seen). */
export function transcriptSeqOf(owner: object, sessionId: string): number | null {
    return positions.get(owner)?.get(sessionId)?.seq ?? null
}

/** The same, only when it belongs to the session's current epoch (`null` otherwise). */
export function transcriptSeqIn(owner: object, sessionId: string, epoch: number): number | null {
    const seen = positions.get(owner)?.get(sessionId)
    return seen && seen.epoch === epoch ? seen.seq : null
}

/** Note the latest transcript position among a snapshot's `recentEvents`
 *  (their payload type and journal coordinates). */
export function noteTranscriptEventsFromSnapshot(owner: object, sessionId: string, events: readonly unknown[]): void {
    for (const entry of events) {
        if (typeof entry !== 'object' || entry === null) continue
        const event = entry as { epoch?: unknown; seq?: unknown; payload?: unknown }
        const payload = event.payload
        if (typeof payload !== 'object' || payload === null) continue
        const type = (payload as { type?: unknown }).type
        if (typeof type !== 'string' || !TRANSCRIPT_EVENT_TYPE.test(type)) continue
        if (typeof event.epoch === 'number' && typeof event.seq === 'number') {
            noteTranscriptEvent(owner, sessionId, event.epoch, event.seq)
        }
    }
}
