import { describe, expect, it, vi } from 'vitest'
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { handLaunchPlanToWrapper, waitForLaunchHandovers } from './launchHandover'
import { LAUNCH_PLAN_READ_PREFIX } from './sessionLaunch'

type FakeStdin = EventEmitter & { writableFinished: boolean; end: (...args: unknown[]) => void }

/** A wrapper's pipe as a test holds it: the end callback is kept until the test lets the write finish (or never). */
function fakeChild(options: { finishes?: boolean } = {}): { child: { stdin: FakeStdin }; callbacks: Array<() => void>; warned: string[] } {
    const callbacks: Array<() => void> = []
    const stdin = new EventEmitter() as FakeStdin
    stdin.writableFinished = false
    stdin.end = (...args: unknown[]) => {
        const callback = args.find((arg): arg is () => void => typeof arg === 'function')
        if (!callback) return
        callbacks.push(() => {
            stdin.writableFinished = options.finishes !== false
            callback()
        })
    }
    const warned: string[] = []
    return { child: { stdin }, callbacks, warned }
}

const PLAN = { catalogRevision: 1, claude: { sourceId: 'src_aaaaaaaa', env: { ANTHROPIC_MODEL: 'made-up-model' } } }

/** A wrapper's pipe and standard error as a test holds them: the end callback comes when told, the wrapper "says" what it read on standard error when told, and "goes" (closes) when told. */
function wrapper(options: { finishes?: boolean } = {}): {
    child: { stdin: FakeStdin; stderr: EventEmitter; once: (event: string, listener: () => void) => unknown }
    saysOnStderr: (text: string) => void
    written: string[]
    warned: string[]
    /** The stream's word that the plan went into the pipe (the end callback); with `streamOnly`, the wrapper stays for now. */
    write: (streamOnly?: boolean) => void
    /** The wrapper goes (closes). */
    go: () => void
} {
    const stderr = new EventEmitter()
    const callbacks: Array<(error?: Error | null) => void> = []
    const stdin = new EventEmitter() as FakeStdin
    stdin.writableFinished = false
    stdin.end = (...args: unknown[]) => {
        const callback = args.find((arg): arg is (error?: Error | null) => void => typeof arg === 'function')
        if (callback) callbacks.push(callback)
    }
    const warned: string[] = []
    let closeListener: (() => void) | undefined
    const child = {
        stdin,
        stderr,
        once: (event: string, listener: () => void) => { if (event === 'close') closeListener = listener },
    }
    const written: string[] = []
    return {
        child,
        written,
        warned,
        saysOnStderr: (text: string) => { for (const listener of stderr.listeners('data')) (listener as (chunk: Buffer) => void)(Buffer.from(text)) },
        write: (streamOnly = false) => {
            written.push('written')
            // Bun's way when the wrapper went while the write was pending (measured, 1.3.14): the callback says finished, with no error.
            stdin.writableFinished = options.finishes !== false
            for (const callback of callbacks.splice(0)) callback(undefined)
            if (!streamOnly) closeListener?.()
        },
        go: () => { closeListener?.() },
    }
}

describe('whether the plan reached the wrapper at all', () => {
    const PLAN_TEXT = JSON.stringify(PLAN)

    it('a wrapper that read the whole plan and says so is not said anything; one that went without the plan — after reading part of it — is said in one line that quotes nothing', () => {
        // Read whole: the wrapper says on standard error what it read; when it goes, nothing is said.
        const read = wrapper()
        handLaunchPlanToWrapper(read.child as unknown as ChildProcess, PLAN, { warn: (line: string) => { read.warned.push(line) } })
        read.saysOnStderr(`noise\n${LAUNCH_PLAN_READ_PREFIX}: ${Buffer.byteLength(PLAN_TEXT)} bytes\nmore noise`)
        read.write()
        expect(read.warned).toEqual([])

        // Read part and went: Bun reports the write as finished, so the stream alone would say nothing; the wrapper never said it read.
        const cut = wrapper()
        handLaunchPlanToWrapper(cut.child as unknown as ChildProcess, PLAN, { warn: (line: string) => { cut.warned.push(line) } })
        cut.write()
        expect(cut.written).toEqual(['written'])
        expect(cut.warned).toHaveLength(1)
        expect(cut.warned[0]).toContain('launch plan could not be handed over')
        expect(cut.warned[0]).toContain('before it had read')
        expect(cut.warned[0]).not.toContain('made-up-token')
    })

    it('a wrapper that says it read fewer bytes than the plan, or that it could not read, is said so in the line; the receipt may come in pieces', () => {
        const short = wrapper()
        handLaunchPlanToWrapper(short.child as unknown as ChildProcess, PLAN, { warn: (line: string) => { short.warned.push(line) } })
        short.saysOnStderr(`${LAUNCH_PLAN_READ_PREFIX}: 5`)
        short.saysOnStderr(`0 bytes\n`)
        short.write()
        expect(short.warned).toHaveLength(1)
        expect(short.warned[0]).toContain('the wrapper read 50 of')
        expect(short.warned[0]).toContain(`${Buffer.byteLength(PLAN_TEXT)} bytes`)

        const unreadable = wrapper()
        handLaunchPlanToWrapper(unreadable.child as unknown as ChildProcess, PLAN, { warn: (line: string) => { unreadable.warned.push(line) } })
        unreadable.saysOnStderr(`${LAUNCH_PLAN_READ_PREFIX}: could not be read\n`)
        unreadable.write()
        expect(unreadable.warned).toHaveLength(1)
        expect(unreadable.warned[0]).toContain('could not read its standard input')
    })

    it('a write that already broke is said once, not once more when the wrapper goes', () => {
        const broke = wrapper({ finishes: false })
        handLaunchPlanToWrapper(broke.child as unknown as ChildProcess, PLAN, { warn: (line: string) => { broke.warned.push(line) } })
        broke.write()
        expect(broke.warned).toHaveLength(1)
        expect(broke.warned[0]).toContain('the pipe closed before the plan was written')
    })
})

describe('what the runner is still writing into a wrapper\'s pipe', () => {
    it('is waited for: a runner that exits before the write is flushed leaves the wrapper an empty or cut plan, so stopping waits until it is written', async () => {
        const { child, callbacks, warned } = fakeChild()
        handLaunchPlanToWrapper(child as unknown as ChildProcess, PLAN, { warn: (line: string) => { warned.push(line) } })
        expect(callbacks).toHaveLength(1)
        // Still being written: not flushed yet.
        let state: string | undefined
        void waitForLaunchHandovers().then((outcome) => { state = outcome })
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(state).toBeUndefined()
        // The write finishes (the wrapper read its pipe dry): flushed.
        callbacks[0]!()
        await vi.waitFor(() => { expect(state).toBe('flushed') })
        expect(warned).toEqual([])
        // Nothing left to wait for.
        expect(await waitForLaunchHandovers()).toBe('flushed')
    })

    it('lasts until the wrapper has read the plan, not only until the stream says it is written — on Bun that is at once for a plan that fits the pipe, while the wrapper has not even loaded', async () => {
        const w = wrapper()
        handLaunchPlanToWrapper(w.child as unknown as ChildProcess, PLAN, { warn: (line: string) => { w.warned.push(line) } })
        w.write(true)
        // The stream said "written"; the wrapper has not read a byte yet.
        let state: string | undefined
        void waitForLaunchHandovers().then((outcome) => { state = outcome })
        await new Promise((resolve) => setTimeout(resolve, 30))
        expect(state).toBeUndefined()
        // The wrapper reads its plan and says so: the handover is over.
        w.saysOnStderr(`${LAUNCH_PLAN_READ_PREFIX}: ${Buffer.byteLength(JSON.stringify(PLAN))} bytes\n`)
        await vi.waitFor(() => { expect(state).toBe('flushed') })
        expect(w.warned).toEqual([])
    })

    it('ends when the wrapper goes, having read or not — and says so when it went without reading', async () => {
        const gone = wrapper()
        handLaunchPlanToWrapper(gone.child as unknown as ChildProcess, PLAN, { warn: (line: string) => { gone.warned.push(line) } })
        gone.write(true)
        let state: string | undefined
        void waitForLaunchHandovers().then((outcome) => { state = outcome })
        await new Promise((resolve) => setTimeout(resolve, 30))
        expect(state).toBeUndefined()
        gone.go()
        await vi.waitFor(() => { expect(state).toBe('flushed') })
        expect(gone.warned).toHaveLength(1)
        expect(gone.warned[0]).toContain('before it had read')
    })

    it('ends when a wrapper that read the plan goes, though the stream never said the plan was written', async () => {
        const read = wrapper()
        handLaunchPlanToWrapper(read.child as unknown as ChildProcess, PLAN, { warn: (line: string) => { read.warned.push(line) } })
        read.saysOnStderr(`${LAUNCH_PLAN_READ_PREFIX}: ${Buffer.byteLength(JSON.stringify(PLAN))} bytes\n`)
        let state: string | undefined
        void waitForLaunchHandovers().then((outcome) => { state = outcome })
        await new Promise((resolve) => setTimeout(resolve, 30))
        expect(state).toBeUndefined()
        read.go()
        await vi.waitFor(() => { expect(state).toBe('flushed') })
        expect(read.warned).toEqual([])
    })

    it('is given up after the cap when the write never finishes (a wrapper that reads nothing): waiting does not hold the runner for good', async () => {
        const { child, callbacks } = fakeChild()
        handLaunchPlanToWrapper(child as unknown as ChildProcess, PLAN, { warn: () => undefined })
        const started = Date.now()
        expect(await waitForLaunchHandovers(50)).toBe('timed out')
        expect(Date.now() - started).toBeGreaterThanOrEqual(40)
        expect(Date.now() - started).toBeLessThan(2_000)
        callbacks[0]!()
        expect(await waitForLaunchHandovers(50)).toBe('flushed')
    })

    it('a write that broke is not waited for: it is said, and nothing is left pending', async () => {
        const { child, callbacks, warned } = fakeChild({ finishes: false })
        handLaunchPlanToWrapper(child as unknown as ChildProcess, PLAN, { warn: (line: string) => { warned.push(line) } })
        callbacks[0]!()
        expect(warned).toHaveLength(1)
        expect(warned[0]).toContain('could not be handed over')
        expect(await waitForLaunchHandovers(50)).toBe('flushed')
    })

    it('a pipe that errors (Node\'s way of saying its reader is gone) is said once and not waited for', async () => {
        const { child, warned } = fakeChild()
        handLaunchPlanToWrapper(child as unknown as ChildProcess, PLAN, { warn: (line: string) => { warned.push(line) } })
        child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
        child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
        expect(warned).toHaveLength(1)
        expect(warned[0]).toContain('EPIPE')
        expect(await waitForLaunchHandovers(50)).toBe('flushed')
    })
})
