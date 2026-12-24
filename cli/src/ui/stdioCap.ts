import { closeSync, fstatSync, ftruncateSync, openSync, readSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The standard-output descriptor a supervisor opened for us, capped.
 *
 * A launchd `StandardOutPath` (or a shell `>> file`) is opened once and appended to for the life of the process — and
 * for the life of every runner that supervisor restarts. Nothing in the logger's own rotation touches that
 * descriptor: it writes the session's log file, not the file launchd handed us, so `~/.berry-bot/logs/launchd-bootstrap.out`
 * grew to 376 MB on a machine whose runner had been restarted hundreds of times.
 *
 * This is the missing half: at start, if stdout/stderr are a known supervisor sink, take a bounded tail of it into the
 * session's own log (so nothing that was already written is silently lost), then truncate the sink to zero. From that
 * point the same descriptor is reused for the rest of the process — no relaunch, no log path change.
 *
 * Why not simply truncate: launchd may have opened the sink without `O_APPEND`, so the descriptor keeps its old file
 * offset and the next write lands past the new end, producing a sparse hole. The tail is therefore copied first, and
 * `SINK_CAP_BYTES` guarding happens on the *size* of what we can see rather than by fighting the offset: a sink that
 * jumps to an absurd size is truncated again on the next start, and the current process is never blocked by it.
 */
export const SINK_TAIL_BYTES = 64 * 1024
/** A sink larger than this is truncated even when the process is not restarted (checked on start and by the runner's heartbeat). */
export const SINK_CAP_BYTES = 8 * 1024 * 1024

/** Supervisor sinks a runner may be handed: the legacy launchd name and the one current installs write. */
export const SUPERVISOR_SINK_NAMES = ['launchd-runner.out', 'launchd-bootstrap.out'] as const

export type StdioAdoption = {
    /** Which of our streams were a supervisor sink, and what was done to it. */
    adopted: Array<{ fd: number; sink: string; copiedBytes: number; truncatedFrom: number }>
}

/** The supervisor sinks under a log directory, by absolute path. */
export function supervisorSinks(logDir: string): string[] {
    return SUPERVISOR_SINK_NAMES.map((name) => join(logDir, name))
}

function appendTail(sink: string, target: string, tailBytes: number): number {
    let size = 0
    try {
        size = statSync(sink).size
    } catch {
        return 0
    }
    if (size <= 0) return 0
    const from = Math.max(0, size - tailBytes)
    const length = size - from
    const buffer = Buffer.allocUnsafe(length)
    const fd = openSync(sink, 'r')
    try {
        readSync(fd, buffer, 0, length, from)
    } finally {
        closeSync(fd)
    }
    try {
        const out = openSync(target, 'a')
        try {
            writeSync(out, buffer)
        } finally {
            closeSync(out)
        }
    } catch {
        return 0
    }
    return length
}

/**
 * Cap the supervisor's stdout/stderr sinks for this process.
 *
 * `logDir` is where the sinks live; `sessionLogPath` receives their bounded tail. Only a descriptor that really is one
 * of the supervisor sinks is touched — a runner started from a terminal (stdout is a tty) or a pipe keeps working
 * exactly as it did.
 */
export function adoptInheritedStdio(options: {
    logDir: string
    sessionLogPath: string
    capBytes?: number
    tailBytes?: number
    /** Which descriptors to look at; 1 and 2 unless a caller (a test) has its own. */
    fds?: readonly number[]
}): StdioAdoption {
    const sinks = supervisorSinks(options.logDir)
    const cap = options.capBytes ?? SINK_CAP_BYTES
    const tail = options.tailBytes ?? SINK_TAIL_BYTES
    const adopted: StdioAdoption['adopted'] = []
    for (const fd of options.fds ?? [1, 2]) {
        let size = 0
        try {
            const stat = fstatSync(fd)
            if (!stat.isFile()) continue
            size = stat.size
        } catch {
            continue
        }
        // Which sink this descriptor is: the one whose inode matches our own fd. A file that merely shares a name is
        // not proof, so compare identity rather than trust the environment.
        const sink = sinks.find((candidate) => {
            try {
                const stat = statSync(candidate)
                const own = fstatSync(fd)
                return stat.ino === own.ino && stat.dev === own.dev
            } catch {
                return false
            }
        })
        if (!sink) continue
        if (size <= 0) {
            adopted.push({ fd, sink, copiedBytes: 0, truncatedFrom: 0 })
            continue
        }
        const copied = size > 0 ? appendTail(sink, options.sessionLogPath, tail) : 0
        if (size > cap || copied > 0) {
            try {
                ftruncateSync(fd, 0)
            } catch {
                // A descriptor we cannot truncate is reported, not hidden: the caller logs it once.
                adopted.push({ fd, sink, copiedBytes: copied, truncatedFrom: size })
                continue
            }
        }
        adopted.push({ fd, sink, copiedBytes: copied, truncatedFrom: size })
    }
    return { adopted }
}

/**
 * The same cap, applied to a sink that grew while this process was running (a long session job inherits the
 * descriptor and writes to it for hours). Returns what it truncated, so the caller can say it once.
 */
export function enforceSinkCap(options: {
    logDir: string
    sessionLogPath: string
    capBytes?: number
    tailBytes?: number
}): Array<{ sink: string; truncatedFrom: number; copiedBytes: number }> {
    const cap = options.capBytes ?? SINK_CAP_BYTES
    const tail = options.tailBytes ?? SINK_TAIL_BYTES
    const done: Array<{ sink: string; truncatedFrom: number; copiedBytes: number }> = []
    for (const sink of supervisorSinks(options.logDir)) {
        let size = 0
        try {
            size = statSync(sink).size
        } catch {
            continue
        }
        if (size <= cap) continue
        const copied = appendTail(sink, options.sessionLogPath, tail)
        try {
            writeFileSync(sink, '')
        } catch {
            continue
        }
        done.push({ sink, truncatedFrom: size, copiedBytes: copied })
    }
    return done
}

/**
 * Whether anything still needs saying about a sink: used by the runner to decide if a truncation is worth a log line.
 */
export function describeAdoption(adoption: StdioAdoption): string | null {
    const parts = adoption.adopted
        .filter((entry) => entry.truncatedFrom > 0)
        .map((entry) => `${entry.sink} (fd ${entry.fd}) ${entry.truncatedFrom} bytes → session log ${entry.copiedBytes} bytes`)
    return parts.length > 0 ? `[STDIO] capped supervisor sink: ${parts.join('; ')}` : null
}
