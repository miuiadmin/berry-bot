import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appendFileSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { adoptInheritedStdio, describeAdoption, enforceSinkCap, supervisorSinks, SINK_TAIL_BYTES } from './stdioCap'

/**
 * The supervisor hands a runner a file descriptor opened once, appended to for the life of every runner it restarts.
 * `~/.hapi/logs/launchd-runner.out` reached 376 MB that way while the logger's own rotation kept its own files small.
 * These pin the cap: the tail survives into the session log, the sink goes back to zero, and a descriptor that is not
 * a sink is never touched.
 */
describe('supervisor stdio cap', () => {
    let dir: string
    let sessionLog: string

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'berry-stdio-'))
        sessionLog = join(dir, 'session.log')
        writeFileSync(sessionLog, '')
    })

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true })
    })

    it('names the sinks it is willing to cap, and nothing else', () => {
        expect(supervisorSinks(dir)).toEqual([join(dir, 'launchd-runner.out'), join(dir, 'launchd-bootstrap.out')])
    })

    it('copies a bounded tail into the session log and truncates the sink', () => {
        const sink = join(dir, 'launchd-runner.out')
        const line = 'x'.repeat(1024) + '\n'
        for (let i = 0; i < 200; i += 1) appendFileSync(sink, line)
        const before = readFileSync(sink).length
        expect(before).toBeGreaterThan(200 * 1024)

        // A real descriptor on the sink, the way a supervisor hands one over.
        const fd = openSync(sink, 'a')
        const adoption = adoptInheritedStdio({ logDir: dir, sessionLogPath: sessionLog, fds: [fd] })
        const entry = adoption.adopted.find((candidate) => candidate.sink === sink)
        expect(statSync(sink).size).toBe(0)
        closeSync(fd)
        expect(entry?.truncatedFrom).toBe(before)
        expect(entry?.copiedBytes).toBe(SINK_TAIL_BYTES)
        // The tail is what survived: the session log ends with the same bytes the sink ended with.
        const session = readFileSync(sessionLog)
        expect(session.length).toBe(SINK_TAIL_BYTES)
        expect(session.subarray(-3).toString()).toBe('xx\n')
    })

    it('leaves a descriptor that is not a supervisor sink alone', () => {
        const stranger = join(dir, 'somebody-elses.log')
        writeFileSync(stranger, 'keep me\n')
        const adoption = adoptInheritedStdio({ logDir: dir, sessionLogPath: sessionLog })
        // fd 1/2 are a tty or a pipe under the test runner: nothing matches a sink, so nothing is reported or touched.
        expect(adoption.adopted.every((entry) => existsSync(entry.sink))).toBe(true)
        expect(readFileSync(stranger, 'utf8')).toBe('keep me\n')
    })

    it('caps a sink that grew while the process was running', () => {
        const sink = join(dir, 'launchd-bootstrap.out')
        writeFileSync(sink, 'y'.repeat(64 * 1024))
        const capped = enforceSinkCap({ logDir: dir, sessionLogPath: sessionLog, capBytes: 32 * 1024 })
        expect(capped).toHaveLength(1)
        expect(capped[0]?.truncatedFrom).toBe(64 * 1024)
        expect(readFileSync(sink, 'utf8')).toBe('')
        expect(readFileSync(sessionLog).length).toBe(64 * 1024)
    })

    it('says nothing when there was nothing to cap', () => {
        expect(describeAdoption({ adopted: [] })).toBeNull()
        truncateSync(sessionLog, 0)
        writeFileSync(join(dir, 'launchd-runner.out'), '')
        const quiet = adoptInheritedStdio({ logDir: dir, sessionLogPath: sessionLog })
        expect(describeAdoption(quiet)).toBeNull()
    })
})
