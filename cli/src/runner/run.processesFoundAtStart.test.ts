import { describe, expect, it } from 'vitest'
import { sortProcessesFoundAtStart } from './run'

/**
 * A runner starting reads the processes the last one left on record (`resume-processes.json`). One that is gone was
 * never reported — the runner that would have watched it go was gone first — so the new runner says it to the hub.
 */

const START = 1_800_000_000_000

const record = (pid: number, extra: Record<string, unknown> = {}) => ({
    requestedSessionId: `session-${pid}`,
    pid,
    processStartMarker: `marker-${pid}`,
    ...extra,
})

describe('the processes a runner finds on record when it starts', () => {
    it('keeps a process that is provably the one on record, and hands it its session again', () => {
        const found = sortProcessesFoundAtStart([record(1, { confirmedSessionId: 'confirmed-1' })], () => 'verified', () => true, START)
        expect(found.verified).toEqual([record(1, { confirmedSessionId: 'confirmed-1' })])
        expect(found.gone).toEqual([])
        expect(found.goneForGood).toEqual([])
        expect(found.unproven).toEqual([])
    })

    it('tells the hub of a process that is gone, by the generation the hub knows it by', () => {
        const found = sortProcessesFoundAtStart(
            [record(2, { confirmedSessionId: 'confirmed-2', bootId: 'boot-a' })],
            () => 'exited',
            () => false,
            START
        )
        expect(found.gone).toEqual([{
            sid: 'confirmed-2', pid: 2, processStartMarker: 'marker-2', exitKind: 'unexpected_exit', time: START,
        }])
        // The session the hub knows the process by: the one it confirmed, not the one it was asked for.
        expect(sortProcessesFoundAtStart([record(3)], () => 'exited', () => false, START).gone[0]?.sid).toBe('session-3')
        // No pid has it now: a fact a later start can stand on, for both of its names.
        expect(found.goneForGood).toEqual(['session-2', 'confirmed-2'])
        expect(found.verified).toEqual([])
    })

    it('says a process gone whose pid is alive as something else, without making it a verified exit', () => {
        // The pid was reused between the two runners: the process of record is gone, and "pid not alive" is no fact.
        const found = sortProcessesFoundAtStart([record(4)], () => 'exited', () => true, START)
        expect(found.gone).toHaveLength(1)
        expect(found.goneForGood).toEqual([])
    })

    it('hands nothing to a process that is alive but not provably the one on record', () => {
        const found = sortProcessesFoundAtStart([record(5)], () => 'quarantined', () => true, START)
        expect(found.unproven).toEqual([record(5)])
        expect(found.verified).toEqual([])
        expect(found.gone).toEqual([])
        expect(found.goneForGood).toEqual([])
    })

    it('sorts a machine\'s whole registry, each line by what its process is now', () => {
        const pidsByGeneration: Record<string, 'verified' | 'exited' | 'quarantined'> = { 10: 'verified', 20: 'exited', 21: 'exited', 30: 'quarantined' }
        const reused = new Set([21])
        const found = sortProcessesFoundAtStart(
            [record(30), record(20), record(10), record(21)],
            pid => pidsByGeneration[String(pid)]!,
            pid => reused.has(pid)
        )
        expect(found.verified.map(entry => entry.pid)).toEqual([10])
        expect(found.gone.map(notice => notice.pid)).toEqual([20, 21])
        expect(found.goneForGood).toEqual(['session-20'])
        expect(found.unproven.map(entry => entry.pid)).toEqual([30])
        // One time for all of them: the moment the runner looked.
        expect(new Set(found.gone.map(notice => notice.time)).size).toBe(1)
    })
})
