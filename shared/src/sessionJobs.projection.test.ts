import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
    ATTACHED_JOB_STALE_MS,
    attachedJobLiveUntil,
    attachedJobPrimaryState,
    attachedJobStateHolds,
    attachedJobStateProjection,
    type AttachedJobPrimaryState,
} from './sessionJobs'

/**
 * The opt-in **list** verdict (`?jobStates=true`, 2026-12-11 audit, A).
 *
 * The hub sends two things to a list client: the word (`live` / `stale` /
 * `none`, the same one `GET /sessions/:id/jobs` sends as `primaryState`) and,
 * when the word is `live`, the instant it stops being true on the hub's clock.
 * A client holding a cached row ages the answer by comparing that instant to the
 * hub clock — never by measuring a heartbeat against its own clock, which is how
 * a laptop five minutes fast turned a live meter into a zombie.
 *
 * These assertions run against the same `sessionJobs.fixtures.json` the liveness
 * predicate and the iOS port read, so the list can never answer a fixture case
 * differently from the route it mirrors.
 */

interface FixtureJob {
    key: string
    label: string
    status: string
    heartbeatAt: number
    latestRunningHeartbeatAt?: number
    startedAt: number
    updatedAt: number
}

interface FixtureCase {
    name: string
    job: FixtureJob | null
    expected: {
        rowIsStale: boolean | null
        isLive: boolean
        primaryState: AttachedJobPrimaryState
    }
}

interface FixtureFile {
    now: number
    staleAfterMs: number
    cases: FixtureCase[]
}

function loadFixture(): FixtureFile {
    const path = fileURLToPath(new URL('./sessionJobs.fixtures.json', import.meta.url))
    return JSON.parse(readFileSync(path, 'utf8')) as FixtureFile
}

const fixture = loadFixture()

/** Where the window ends for a row: the newest heartbeat the projection carries. */
function boundaryOf(job: FixtureJob): number {
    return (job.latestRunningHeartbeatAt ?? job.heartbeatAt) + fixture.staleAfterMs
}

describe('list job verdict projection (opt-in)', () => {
    it('says what the jobs route says, on every fixture case', () => {
        for (const testCase of fixture.cases) {
            const projection = attachedJobStateProjection(testCase.job, fixture.now)
            expect(projection.state, `${testCase.name}: state`).toBe(testCase.expected.primaryState)
        }
    })

    it('gives a live row the instant its verdict expires, and a record none', () => {
        for (const testCase of fixture.cases) {
            const projection = attachedJobStateProjection(testCase.job, fixture.now)
            if (projection.state === 'live') {
                expect(projection.liveUntil, `${testCase.name}: live until`).toBe(boundaryOf(testCase.job!))
            } else {
                expect(projection.liveUntil, `${testCase.name}: nothing to age`).toBeNull()
            }
        }
        // Same boundary as the predicate, read the other way round: the window is
        // `now - heartbeatAt > 15min`, so exactly fifteen minutes is live.
        const exactly = fixture.cases.find((c) => c.name === 'exactly-fifteen-minutes-is-still-a-report')
        expect(exactly).toBeDefined()
        const exactlyUntil = attachedJobLiveUntil(exactly!.job)
        expect(exactlyUntil).toBe(fixture.now)
        expect(attachedJobStateHolds({ state: 'live', liveUntil: exactlyUntil }, fixture.now)).toBe('live')
        expect(attachedJobStateHolds({ state: 'live', liveUntil: exactlyUntil }, fixture.now + 1)).toBe('stale')
    })

    it('never disagrees with the predicate it was computed from, at any later instant', () => {
        // The whole point of sending a deadline instead of a rule: a cached row
        // can be aged forward in time and still say exactly what the hub would
        // say about the same row at that instant. A disagreement here is a
        // second liveness implementation growing back.
        for (const testCase of fixture.cases) {
            const projection = attachedJobStateProjection(testCase.job, fixture.now)
            // Forward only: a snapshot cannot be un-aged. A verdict read at T is
            // the hub's answer from T on, and the deadline is how it stays true.
            const probes = [
                fixture.now,
                fixture.now + 1,
                fixture.now + 60_000,
                ...(testCase.job === null
                    ? []
                    : [
                        boundaryOf(testCase.job) - 1,
                        boundaryOf(testCase.job),
                        boundaryOf(testCase.job) + 1,
                        boundaryOf(testCase.job) + ATTACHED_JOB_STALE_MS,
                    ]),
            ].filter((t) => t >= fixture.now)
            for (const t of probes) {
                expect(
                    attachedJobStateHolds(projection, t),
                    `${testCase.name}: cached verdict at +${t - fixture.now}ms`
                ).toBe(attachedJobPrimaryState(testCase.job, t))
            }
        }
    })

    it('leaves a stale record stale and an absent row absent, forever', () => {
        const far = fixture.now + 30 * 24 * 60 * 60 * 1000
        for (const testCase of fixture.cases) {
            const projection = attachedJobStateProjection(testCase.job, fixture.now)
            if (projection.state === 'none') {
                expect(testCase.job === null || testCase.job.status !== 'running').toBe(true)
                expect(attachedJobStateHolds(projection, far)).toBe('none')
            }
            if (projection.state === 'stale') {
                expect(attachedJobStateHolds(projection, far)).toBe('stale')
            }
        }
    })

    it('still reads a live deadline that arrives without a state as live', () => {
        // Defensive: a hub that sent `live` without a deadline is wrong, but a
        // client must not invent `stale` out of a missing field.
        expect(attachedJobStateHolds({ state: 'live', liveUntil: null }, fixture.now + 1)).toBe('live')
    })
})
