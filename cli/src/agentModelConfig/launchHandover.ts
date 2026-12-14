import type { ChildProcess } from 'node:child_process'
import { buildHubEntryRotation } from '@/api/apiMachine'
import { logger } from '@/ui/logger'
import { BERRY_MODEL_LAUNCH_VIA_STDIN_ENV, LAUNCH_PLAN_READ_PREFIX } from './sessionLaunch'

/**
 * How the runner hands a session's wrapper the hub's launch plan.
 *
 * The plan carries the session's token for the hub's entry. It goes in over
 * the wrapper's standard input, which the runner writes and ends; it is never
 * put into the wrapper's environment: the operating system keeps a process's
 * initial environment for as long as the process lives, and any process of
 * the same user can read it (`ps -E`, `/proc/<pid>/environ`). A wrapper
 * deletes such a variable from its own view of its environment as soon as it
 * reads it, which keeps it from its children and from nobody else. That the
 * plan is on standard input is said in the environment (`launchPlanMark`),
 * which is no secret: the wrapper reads standard input only when told so.
 */

/** The standard input a session's wrapper is started with: the pipe the plan is written into, or — with no plan — nothing, as it always was. */
export function launchPlanStdio(launch: unknown): 'pipe' | 'ignore' {
    return launch === undefined ? 'ignore' : 'pipe'
}

/**
 * What the wrapper's environment says about the plan: that it is on its
 * standard input (`BERRY_MODEL_LAUNCH_VIA_STDIN=1`, no secret) — only when
 * there is one. The wrapper reads its standard input only when this is set,
 * so that nothing else that pipes into a wrapper, and no wrapper without a
 * plan, ever waits on it. It drops the mark as soon as the plan is read:
 * everything the wrapper starts inherits its environment, and a `berry-bot` the
 * session's agent runs must not take the mark for its own.
 */
export function launchPlanMark(launch: unknown): Record<string, string> {
    return launch === undefined ? {} : { [BERRY_MODEL_LAUNCH_VIA_STDIN_ENV]: '1' }
}

/**
 * Write the plan into the wrapper's standard input and end it. The wrapper
 * reads it to its end before it does anything else, so this is done at once.
 *
 * A pipe that cannot take the plan (the wrapper went already; the write
 * broke) is said in one line that quotes nothing of the plan, and the session
 * is left to start: without a plan, on what the machine has. It must not fail
 * the start of the session. The write is looked at two ways, because the
 * runtimes say it differently: Node reports a pipe whose reader is gone as
 * an `error` on the stream; Bun (1.3.14, measured) neither throws nor emits
 * one — the end callback comes at once and the write is simply not finished.
 */
export function handLaunchPlanToWrapper(
    child: Pick<ChildProcess, 'stdin' | 'stderr' | 'once'>,
    launch: unknown,
    log: Pick<typeof logger, 'warn'> = logger
): void {
    const stdin = child.stdin
    if (!stdin) return
    // Nothing of the plan is left in the pipe once this resolves; a runner that stops before waits for it (waitForLaunchHandovers).
    let written = (): void => undefined
    const flush = new Promise<void>((resolve) => { written = resolve })
    unflushedHandovers.add(flush)
    void flush.then(() => unflushedHandovers.delete(flush))
    let givenUp = false
    const giveUp = (why: string): void => {
        written()
        if (givenUp) return
        givenUp = true
        log.warn(`[RUNNER RUN] The session's launch plan could not be handed over on the session's standard input (${why}); the session starts without a plan`)
    }
    const endThePipeAnyway = (): void => {
        // The wrapper reads its standard input to its end before it does anything else, and must not be left
        // waiting for an end that never comes.
        try {
            stdin.end()
        } catch {
            // Already closed.
        }
    }
    // A stream with no listener for its error event throws on one, which would take the runner down.
    stdin.on('error', (error: NodeJS.ErrnoException) => giveUp(describe(error)))
    let text: string
    try {
        text = JSON.stringify(launch)
    } catch (error) {
        endThePipeAnyway()
        giveUp(describe(error as NodeJS.ErrnoException))
        return
    }
    // What makes this handover over: the stream says the plan went into the pipe, and the wrapper has
    // read it (its word on standard error) or gone. Without a standard error to hear that word on,
    // the stream's say is all there is.
    let inPipe = false
    let readOrGone = !child.stderr
    const settle = (): void => {
        if (inPipe && readOrGone) written()
    }
    // Whether the plan reached the wrapper is for the wrapper to say — on its standard error, which the runner
    // collects — because the stream cannot: Bun (1.3.14, measured) reports a write as finished, with no error,
    // when the wrapper went half-way through reading it. A wrapper that goes without having said it, or having
    // read less than the whole plan, is said here.
    const stderr = child.stderr
    if (stderr) {
        let read: number | 'could not be read' | null = null
        let tail = ''
        stderr.on('data', (chunk: Buffer | string) => {
            if (read !== null) return
            // The line may come in pieces: only its end has to be recognised.
            tail = (tail + String(chunk)).slice(-1024)
            const match = PLAN_READ_LINE.exec(tail)
            if (match) {
                read = match[1] === undefined ? 'could not be read' : Number(match[1])
                readOrGone = true
                settle()
            }
        })
        child.once('close', () => {
            // Whatever the stream said, a wrapper that is gone will not read the rest: nothing is left to wait for.
            written()
            if (read === null) giveUp('the wrapper went before it had read it')
            else if (read === 'could not be read') giveUp('the wrapper could not read its standard input')
            else if (read !== Buffer.byteLength(text)) giveUp(`the wrapper read ${read} of ${Buffer.byteLength(text)} bytes`)
        })
    }
    try {
        stdin.end(text, (error?: Error | null) => {
            // Node: the callback gets the error. Bun (1.3.14, measured): no error, and the write is simply not finished.
            if (error) giveUp(describe(error as NodeJS.ErrnoException))
            else if (!stdin.writableFinished) giveUp('the pipe closed before the plan was written')
            inPipe = true
            settle()
        })
    } catch (error) {
        endThePipeAnyway()
        giveUp(describe(error as NodeJS.ErrnoException))
    }
}

/**
 * How long a runner that is stopping waits, at most, for the plans it is
 * still handing to wrappers. A handover is over when the wrapper has read
 * its plan — it says so — or went; not when the stream says the plan is
 * written, which on Bun is at once for a plan that fits the pipe's buffer
 * while the wrapper has not even loaded. A runner that exits before that
 * leaves the wrapper an empty or cut plan (measured on Bun 1.3.14: nothing
 * at all when it exits at once, the first 512 KB when it exits a moment
 * later), and the session starts without one.
 */
export const DEFAULT_HANDOVER_FLUSH_WAIT_MS = 3_000

/** The handovers whose write into a wrapper's pipe has not finished. */
const unflushedHandovers = new Set<Promise<void>>()

/**
 * Wait, at most `maxWaitMs`, until every plan the runner is still writing
 * into a wrapper's pipe is written. Says which it was.
 */
export async function waitForLaunchHandovers(maxWaitMs: number = DEFAULT_HANDOVER_FLUSH_WAIT_MS): Promise<'flushed' | 'timed out'> {
    if (unflushedHandovers.size === 0) return 'flushed'
    const timeout = new Promise<'timed out'>((resolve) => {
        const timer = setTimeout(() => resolve('timed out'), maxWaitMs)
        timer.unref?.()
    })
    return Promise.race([Promise.all([...unflushedHandovers]).then(() => 'flushed' as const), timeout])
}

/** The wrapper's word that it has read its plan (`LAUNCH_PLAN_READ_PREFIX`), with how many bytes came — or that it could not read. */
const PLAN_READ_LINE = new RegExp(`${LAUNCH_PLAN_READ_PREFIX.replace(/[[\]/]/g, '\\$&')}: (?:(\\d+) bytes|could not be read)`)

/** An error's code, or its name: never its message, which may quote what was being written. */
function describe(error: NodeJS.ErrnoException): string {
    return typeof error.code === 'string' ? error.code : (error.name || 'Error')
}

/**
 * The hub's entries a session may use, in the order its proxy tries them: the
 * entry the session's plan is built on — the one the runner is on just now,
 * which may be a fallback it rotated to — first, then every other entry of
 * the runner's ring (its primary address, then `BERRY_API_FALLBACK_URLS`).
 *
 * `undefined` when the runner has the one entry: such a session's environment
 * is what it always was, and its proxy behaves as it always did. The table is
 * no secret (hub addresses) and may stay in the environment.
 */
export function hubEntriesForSession(options: { hubEntry?: string; primaryUrl: string; fallbackUrlsEnv: string | undefined }): string[] | undefined {
    const normalize = (entry: string): string => entry.trim().replace(/\/+$/, '')
    const ring = buildHubEntryRotation(options.primaryUrl, options.fallbackUrlsEnv).map(normalize).filter((entry) => entry.length > 0)
    const current = options.hubEntry ? normalize(options.hubEntry) : ''
    // The entry the session's plan is built on goes first, then the rest of the ring in the ring's order.
    const table: string[] = []
    for (const entry of [current, ...ring]) {
        if (entry && !table.includes(entry)) table.push(entry)
    }
    return table.length > 1 ? table : undefined
}
