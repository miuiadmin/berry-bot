import { describe, expect, it } from 'bun:test'
import { ATTACHED_JOB_STALE_MS } from '@berry/protocol'
import {
    createSessionJobAudit,
    formatSessionJobAudit,
    type SessionJobAuditEntry
} from './sessionJobAudit'

/**
 * The line a `session_jobs` removal leaves (2026-12-11 audit, I-A): who erased
 * which meter, and whether its supervisor was still reporting at the time.
 *
 * What is under test is not the format for its own sake — it is that the answer
 * to "who removed the meter of the work I was watching" exists at all, that a
 * zombie row and a live row read differently in it, and that a client retrying a
 * refusal cannot turn the log into a wall.
 */

const NOW = 1_800_000_000_000

function entry(overrides: Partial<SessionJobAuditEntry> = {}): SessionJobAuditEntry {
    return {
        actor: { userId: 7, namespace: 'default' },
        via: 'delete',
        requestedSessionId: 'session-1',
        sessionId: 'session-1',
        job: {
            key: 'beets',
            status: 'running',
            runId: 'run-1',
            // Reporting now: this meter is live.
            heartbeatAt: NOW - 1_000,
            startedAt: NOW - 600_000
        },
        ...overrides
    }
}

function capture(): { lines: string[]; log: (line: string) => void } {
    const lines: string[] = []
    return { lines, log: (line: string) => { lines.push(line) } }
}

describe('the audit line of a removed meter', () => {
    it('names the actor, the row and the state that made it worth a line', () => {
        const line = formatSessionJobAudit('deleted', entry({ confirmedBy: 'confirm=live' }), NOW)

        expect(line).toContain('[session-job-audit] deleted')
        expect(line).toContain('user=7')
        expect(line).toContain('ns=default')
        expect(line).toContain('via=delete')
        expect(line).toContain('session=session-1')
        expect(line).toContain('job=beets')
        expect(line).toContain('run=run-1')
        expect(line).toContain('state=live')
        expect(line).toContain('confirmed=confirm=live')
        // One line, always: a log line that wraps is a log line that gets skipped.
        expect(line).not.toContain('\n')
    })

    it('tells a zombie row from a live one by the heartbeat, not by the status both carry', () => {
        const zombie = formatSessionJobAudit('deleted', entry({
            job: { key: 'beets', status: 'running', heartbeatAt: NOW - ATTACHED_JOB_STALE_MS - 60_000, startedAt: 1 }
        }), NOW)
        // The status is `running` in both; only the heartbeat says which of them is work.
        expect(zombie).toContain('status=running')
        expect(zombie).toContain('state=stale')
        expect(zombie).toContain('heartbeat=16min-ago')
    })

    it('says which generation and which way in, and admits when the caller named nothing', () => {
        const unconfirmed = formatSessionJobAudit('refused-live', entry(), NOW)
        expect(unconfirmed).toContain('refused-live')
        expect(unconfirmed).not.toContain('confirmed=')

        expect(formatSessionJobAudit('deleted', entry({ via: 'clear-stale', confirmedBy: 'observation' }), NOW))
            .toContain('via=clear-stale')
        expect(formatSessionJobAudit('deleted', entry({ via: 'clear-stale', confirmedBy: 'observation' }), NOW))
            .toContain('confirmed=observation')
        // A row written without a generation is one `clear-stale` cannot name.
        expect(formatSessionJobAudit('deleted', entry({
            job: { key: 'beets', status: 'completed', heartbeatAt: NOW, startedAt: NOW }
        }), NOW)).toContain('run=none')
    })

    it('shows the id the URL carried when a merge is what led the route to the row', () => {
        const line = formatSessionJobAudit('deleted', entry({ requestedSessionId: 'merged-away', sessionId: 'survivor' }), NOW)
        expect(line).toContain('session=survivor')
        // The one case where the row and the URL disagree is worth seeing.
        expect(line).toContain('requested=merged-away')
        expect(formatSessionJobAudit('deleted', entry(), NOW)).not.toContain('requested=')
    })

    it('does not invent an actor when the route ran without one', () => {
        const line = formatSessionJobAudit('deleted', entry({ actor: { userId: undefined, namespace: 'default' } }), NOW)
        expect(line).toContain('user=unknown')
    })
})

describe('how often the audit speaks', () => {
    it('writes one line per removal', () => {
        const { lines, log } = capture()
        const audit = createSessionJobAudit({ log })

        audit.deleted(entry(), NOW)
        audit.deleted(entry({ job: { key: 'other', status: 'completed', heartbeatAt: NOW, startedAt: NOW } }), NOW)

        expect(lines).toHaveLength(2)
        expect(lines[0]).toContain('job=beets')
        expect(lines[1]).toContain('job=other')
    })

    it('counts a retrying client instead of printing it, and says how many it held back', () => {
        const { lines, log } = capture()
        const audit = createSessionJobAudit({ log, quietMs: 60_000 })

        // An old client loops on `clearRunningAttachedJobs`: the same live meter, again and again.
        for (let i = 0; i < 20; i += 1) audit.refusedLive(entry(), NOW + i * 1_000)
        expect(lines).toHaveLength(1)
        expect(lines[0]).toContain('refused-live')

        // Once the window has passed the next one speaks for the nineteen it swallowed.
        audit.refusedLive(entry(), NOW + 61_000)
        expect(lines).toHaveLength(2)
        expect(lines[1]).toContain('suppressed=19')
    })

    it('keeps distinct rows distinct: quieting one meter must not hide another', () => {
        const { lines, log } = capture()
        const audit = createSessionJobAudit({ log, quietMs: 60_000 })

        audit.refusedLive(entry(), NOW)
        audit.refusedLive(entry({
            job: { key: 'exports', status: 'running', heartbeatAt: NOW - 1_000, startedAt: 1 }
        }), NOW)
        audit.refusedLive(entry({ sessionId: 'session-2', requestedSessionId: 'session-2' }), NOW)

        expect(lines.map((line) => line.match(/job=\S+/)?.[0])).toEqual(['job=beets', 'job=exports', 'job=beets'])
    })

    it('never quiets a removal, which is the receipt and not the noise', () => {
        const { lines, log } = capture()
        const audit = createSessionJobAudit({ log, quietMs: 60_000 })

        audit.deleted(entry(), NOW)
        audit.deleted(entry(), NOW + 1)

        expect(lines).toHaveLength(2)
    })
})
/**
 * The second act that can be refused: a *write* to a live meter (`PATCH`/`PUT`).
 * It reads as its own action because it costs something else — the removal of a
 * record loses it, while a terminal status on a live row fires the job's wake
 * into work that is still running and is then contradicted by the next
 * heartbeat (2026-12-11 audit, I-B).
 */
describe('the audit line of a refused write', () => {
    it('says which route tried to end the work, and which row it kept', () => {
        const line = formatSessionJobAudit('refused-live-write', entry({ via: 'update' }), NOW)

        expect(line).toContain('[session-job-audit] refused-live-write')
        expect(line).toContain('via=update')
        expect(line).toContain('job=beets')
        expect(line).toContain('run=run-1')
        expect(line).toContain('status=running')
        expect(line).toContain('state=live')
        expect(line).toContain('heartbeat=1s-ago')
        expect(line).not.toContain('confirmed=')
    })

    it('is not the removal\'s line: the two acts on one row are two lines', () => {
        const { lines, log } = capture()
        const audit = createSessionJobAudit({ log, quietMs: 60_000 })

        audit.refusedLive(entry(), NOW)
        audit.refusedLiveWrite(entry({ via: 'update' }), NOW)

        expect(lines).toHaveLength(2)
        expect(lines[0]).toContain('refused-live')
        expect(lines[0]).not.toContain('refused-live-write')
        expect(lines[1]).toContain('refused-live-write')
    })

    it('quiets a client that retries the same write, per route', () => {
        const { lines, log } = capture()
        const audit = createSessionJobAudit({ log, quietMs: 60_000 })

        for (let i = 0; i < 5; i += 1) audit.refusedLiveWrite(entry({ via: 'update' }), NOW + i)
        // A different command against the same row is a different act, and speaks.
        audit.refusedLiveWrite(entry({ via: 'set' }), NOW + 10)

        expect(lines).toHaveLength(2)
        expect(lines[0]).toContain('via=update')
        expect(lines[1]).toContain('via=set')
    })
})
