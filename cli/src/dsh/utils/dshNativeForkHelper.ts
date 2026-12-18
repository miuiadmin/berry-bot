import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type { DshHistoricalForkRequest, DshHistoricalForkResponse } from '@berry/protocol/apiTypes'
import { configuration } from '@/configuration'
import { projectDshNativeForkTurns, proveDshCompletedTurn } from './dshForkTurnProof'
import { resolveDshHistoricalToolchain } from './dshHistoricalForkSupport'

const HELPER_TIMEOUT_MS = 18_000
const HELPER_PREVIEW_TOTAL_BUDGET_MS = 32_000
const HELPER_FORK_TOTAL_BUDGET_MS = 35_000
const MAX_SNAPSHOT_BYTES = 24 * 1024 * 1024
const nativeIdPattern = /^(?:session-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

type ForkResult = Extract<DshHistoricalForkResponse, { type: 'fork' }>
type Journal = { binding: string; result?: ForkResult }

// Embed the worker in the Berry Bot executable. It runs under Node, like the stock
// DSH CLI; loading DSH's native addons inside Bun is not supported. stdin stays
// open for the ACP profile. Dedicated private pipes keep its ACP stdout and
// diagnostics separate. No native event or prompt goes back to the hub.
/** Pause between two fork attempts. */
const DSH_FORK_RETRY_MS = 1_000
/** Bounded wait for read-only DSH preview worker shutdown before returning proof. */
const DSH_PREVIEW_STOP_GRACE_MS = 1_500

const workerSource = String.raw`
import { createReadStream, createWriteStream } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const [bin, patch, sourceId, cwd] = process.argv.slice(2)
const localRequire = createRequire(bin)
const { runProfile } = await import(pathToFileURL(join(dirname(bin), 'profile-boot.js')).href)
const { loadLayeredEnv } = await import(pathToFileURL(localRequire.resolve('@deepseek-ai/dsh-app-boot')).href)
const commands = createInterface({ input: createReadStream(null, { fd: 3 }), crlfDelay: Infinity })
const command = commands[Symbol.asyncIterator]().next()
const output = createWriteStream(null, { fd: 4 })
const emit = (data) => new Promise((ok, fail) => output.write(JSON.stringify(data) + '\n', error => error ? fail(error) : ok()))
const { ctx, shutdown } = await runProfile({ profile: 'acp', environment: loadLayeredEnv('dsh'), patchFiles: [patch], args: [] })
let status = 1
try {
    if (!ctx.sessionController || !ctx.sessionQuery) throw new Error('unavailable')
    using source = await ctx.sessionQuery.observeSession(sourceId)
    if (source.header.id !== sourceId || source.header.origin === 'subagent'
        || !source.header.cwd || await realpath(source.header.cwd) !== cwd) throw new Error('unavailable')
    const events = source.events
    await emit({ type: 'snapshot', events })
    const next = await command
    if (next.done) throw new Error('abandoned')
    const action = JSON.parse(next.value)
    if (action.type === 'stop') {
        status = 0
    } else if (action.type === 'fork' && Number.isSafeInteger(action.atSeq) && action.atSeq >= 0
        && events[action.atSeq]?.seq === action.atSeq && events[action.atSeq]?.type === 'turn/end') {
        const prefix = events.slice(0, action.atSeq + 1)
        const child = await ctx.sessionController.fork({ sessionId: sourceId, atSeq: action.atSeq, allowMigration: false })
        const live = ctx.sessions.get(child.sessionId)
        const childEvents = live?.snapshotEvents(0)
        if (child.sessionId === sourceId || !live?.header.cwd || await realpath(live.header.cwd) !== cwd
            || live.inheritedEventCount !== prefix.length || !childEvents
            || !isDeepStrictEqual(childEvents.slice(0, prefix.length), prefix)
            || childEvents[prefix.length]?.type !== 'session/end-seed'
            || childEvents[prefix.length]?.data?.inherited !== true
            || !await ctx.sessions.flush(live)) throw new Error('unconfirmed')
        const persisted = (await ctx.sessionPersistence.stat(child.sessionId))?.header
        if (persisted?.id !== child.sessionId || !persisted.cwd || await realpath(persisted.cwd) !== cwd) throw new Error('unconfirmed')
        await emit({ type: 'fork', nativeSessionId: child.sessionId, endSeq: action.atSeq })
        status = 0
    } else if (action.type === 'fork') {
        await emit({ type: 'error', code: 'boundary_moved', message: 'Invalid fork boundary' })
    }
} catch (error) {
    try {
        await emit({ type: 'error', message: error instanceof Error ? error.message : String(error) })
    } catch {}
} finally {
    commands.close()
    await shutdown.shutdown(status)
    process.exit(status)
}
`

const patchSource = [
    '- insert:',
    "    - { id: workspace, name: '@deepseek-ai/dsh-workspace' }",
    "    - { id: connection, name: '@deepseek-ai/dsh-client-connection' }",
    "    - { id: file-upload, name: '@deepseek-ai/dsh-client-file-upload' }",
    "    - id: session-controller",
    "      name: '@deepseek-ai/dsh-api-session-controller'",
    '      config: { nativeOpen: false }',
    ''
].join('\n')

function hash(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

async function* readLines(stream: Readable): AsyncGenerator<unknown> {
    let parts: Buffer[] = []
    let size = 0
    for await (const part of stream) {
        let chunk = Buffer.isBuffer(part) ? part : Buffer.from(part)
        while (chunk.length) {
            const end = chunk.indexOf(10)
            const piece = end < 0 ? chunk : chunk.subarray(0, end)
            size += piece.byteLength
            if (size > MAX_SNAPSHOT_BYTES) throw new Error('DSH snapshot too large')
            if (piece.length) parts.push(piece)
            if (end < 0) break
            yield JSON.parse(Buffer.concat(parts, size).toString('utf8')) as unknown
            parts = []
            size = 0
            chunk = chunk.subarray(end + 1)
        }
    }
    if (size) throw new Error('Incomplete DSH worker output')
}

function record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid DSH worker reply')
    return value as Record<string, unknown>
}

async function putFile(path: string, value: Journal): Promise<void> {
    const file = await open(path, 'wx', 0o600)
    try {
        await file.writeFile(JSON.stringify(value))
        await file.sync()
    } finally {
        await file.close()
    }
}

async function reserve(path: string, binding: string): Promise<'new' | Journal> {
    try {
        await putFile(path, { binding })
        return 'new'
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        // Never recreate a corrupt/incomplete or in-progress operation.
        const previous = record(JSON.parse(await readFile(path, 'utf8')))
        if (previous.binding !== binding) throw new Error('Conflicting DSH operation receipt')
        return previous as unknown as Journal
    }
}

/** Only the machine RPC invokes this; its selector derives from Hub-owned history. */
export async function runDshHistoricalFork(
    request: DshHistoricalForkRequest,
    options: { signal?: AbortSignal } = {}
): Promise<DshHistoricalForkResponse> {
    let dir: string | undefined
    let child: ReturnType<typeof spawn> | undefined
    let exited: Promise<number | null> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let input: Writable | undefined
    let output: Readable | undefined
    let interrupted = false
    let stage: 'startup' | 'proof' | 'mutation' = 'startup'
    const terminate = () => { if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') }
    const interrupt = () => {
        interrupted = true
        input?.destroy()
        output?.destroy()
        child?.stdin?.destroy()
        terminate()
    }
    try {
        if (options.signal?.aborted) return { type: 'error', code: 'unavailable' }
        const toolchain = resolveDshHistoricalToolchain()
        if (!toolchain) return { type: 'error', code: 'unavailable' }
        const { node, bin } = toolchain
        const cwd = await realpath(request.directory)
        dir = await mkdtemp(join(tmpdir(), 'berry-bot-dsh-fork-'))
        const runner = join(dir, 'worker.mjs')
        const patch = join(dir, 'patch.yml')
        await Promise.all([writeFile(runner, workerSource, { mode: 0o600 }), writeFile(patch, patchSource, { mode: 0o600 })])
        options.signal?.throwIfAborted()
        options.signal?.addEventListener('abort', interrupt, { once: true })
        let lines: AsyncGenerator<unknown, unknown, undefined> | undefined
        let snapshot: Record<string, unknown> | undefined
        // The stock connection plugin can briefly lose the credentials writer
        // lock race to the primary DSH runtime refreshing the same file. The
        // worker is side-effect free until it receives the fork command, so
        // starting it again is safe; only the startup stage retries.
        const totalBudgetMs = request.action === 'preview' ? HELPER_PREVIEW_TOTAL_BUDGET_MS : HELPER_FORK_TOTAL_BUDGET_MS
        const deadlineAt = Date.now() + totalBudgetMs
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const remainingMs = deadlineAt - Date.now()
            if (options.signal?.aborted || interrupted || remainingMs <= 1_000) return { type: 'error', code: 'unavailable' }
            child = spawn(node, [runner, bin, patch, request.nativeSessionId, cwd], {
                cwd, stdio: ['pipe', 'ignore', 'ignore', 'pipe', 'pipe']
            })
            exited = new Promise<number | null>(resolve => {
                child!.once('error', () => resolve(null))
                child!.once('exit', resolve)
            })
            input = child.stdio[3] as Writable
            output = child.stdio[4] as Readable
            timer = setTimeout(interrupt, Math.min(HELPER_TIMEOUT_MS, remainingMs))
            input.on('error', () => {})
            child.stdin?.on('error', () => {})
            lines = readLines(output)
            try {
                const first = record((await lines.next()).value)
                if (first.type === 'snapshot' && Array.isArray(first.events)) {
                    snapshot = first
                    if (timer) {
                        clearTimeout(timer)
                        timer = undefined
                    }
                    break
                }
                if (first.type === 'error' && typeof first.message === 'string' && first.message) {
                    throw new Error(first.message)
                }
                throw new Error('DSH snapshot unavailable')
            } catch (error) {
                if (attempt === 2 || stage !== 'startup' || deadlineAt - Date.now() <= DSH_FORK_RETRY_MS + 1_000) throw error
                interrupt()
                await exited
                if (timer) clearTimeout(timer)
                child = undefined; exited = undefined; input = undefined; output = undefined; timer = undefined
                interrupted = false
                await new Promise(resolve => setTimeout(resolve, DSH_FORK_RETRY_MS))
            }
        }
        if (!snapshot || !lines || !input || !Array.isArray(snapshot.events)) throw new Error('DSH snapshot unavailable')
        const postStartupRemainingMs = deadlineAt - Date.now()
        if (options.signal?.aborted || interrupted || postStartupRemainingMs <= 500) {
            return { type: 'error', code: 'unavailable' }
        }
        timer = setTimeout(interrupt, postStartupRemainingMs)
        const events: readonly unknown[] = snapshot.events
        stage = 'proof'
        const anchorMode = request.anchorMode ?? 'full'
        const endSeq = proveDshCompletedTurn(
            request.turns,
            projectDshNativeForkTurns(events, { anchorMode }),
            request.keptTurnCount,
            anchorMode
        )
        if (request.action === 'preview') {
            // Read-only preview already proved endSeq against the immutable snapshot; do not block
            // the Hub RPC waiting up to 15s+ for DSH plugin shutdown cleanup.
            input.end('{"type":"stop"}\n')
            let graceTimer: ReturnType<typeof setTimeout> | undefined
            await Promise.race([
                exited,
                new Promise<void>(resolve => { graceTimer = setTimeout(resolve, DSH_PREVIEW_STOP_GRACE_MS) })
            ])
            if (graceTimer) clearTimeout(graceTimer)
            return { type: 'preview', endSeq }
        }
        if (endSeq !== request.expectedEndSeq) return { type: 'error', code: 'boundary_moved' }
        // If a deletion surfaceOp appended after endSeq shadowed turns <= endSeq, cloning events[0..endSeq]
        // alone would resurrect those deleted turns in the child's native context.
        for (const trailing of events.slice(endSeq + 1)) {
            if (typeof trailing !== 'object' || trailing === null) continue
            const surfaceOp = (trailing as Record<string, unknown>).surfaceOp
            if (typeof surfaceOp !== 'object' || surfaceOp === null) continue
            const op = surfaceOp as Record<string, unknown>
            if (op.op === 'replace' && typeof op.startSeq === 'number' && Number.isSafeInteger(op.startSeq) && op.startSeq <= endSeq) {
                return { type: 'error', code: 'unverified' }
            }
        }
        const binding = hash([request.nativeSessionId, cwd, endSeq, hash(events.slice(0, endSeq + 1))])
        const journalDir = join(configuration.happyHomeDir, 'dsh-forks')
        await mkdir(journalDir, { recursive: true, mode: 0o700 })
        const path = join(journalDir, `${request.operationId}.json`)
        if (interrupted) return { type: 'error', code: 'unavailable' }
        stage = 'mutation'
        const prior = await reserve(path, binding)
        if (prior !== 'new') {
            if (prior.result?.type !== 'fork' || prior.result.operationId !== request.operationId
                || prior.result.endSeq !== endSeq || prior.result.nativeSessionId === request.nativeSessionId
                || !nativeIdPattern.test(prior.result.nativeSessionId)) return { type: 'error', code: 'indeterminate' }
            input.end('{"type":"stop"}\n')
            await exited
            return prior.result
        }
        if (interrupted || options.signal?.aborted) {
            await rm(path)
            return { type: 'error', code: 'unavailable' }
        }
        input.end(JSON.stringify({ type: 'fork', atSeq: endSeq }) + '\n')
        const receipt = record((await lines.next()).value)
        if (receipt.type === 'error' && receipt.code === 'boundary_moved') {
            return { type: 'error', code: 'boundary_moved' }
        }
        if (receipt.type !== 'fork' || receipt.endSeq !== endSeq
            || typeof receipt.nativeSessionId !== 'string' || !nativeIdPattern.test(receipt.nativeSessionId)
            || receipt.nativeSessionId === request.nativeSessionId) return { type: 'error', code: 'indeterminate' }
        const result = { type: 'fork' as const, nativeSessionId: receipt.nativeSessionId, operationId: request.operationId, endSeq }
        const completedPath = join(journalDir, `${request.operationId}.${randomUUID()}.tmp`)
        try {
            await putFile(completedPath, { binding, result })
            await rename(completedPath, path)
        } finally {
            await rm(completedPath, { force: true }).catch(() => undefined)
        }
        // The official writer flushed the verified child before emitting this
        // receipt. Record that fact now. Shutdown may fail independently; still
        // wait for process exit (bounded by the worker timer) to release the lease.
        await exited
        return result
    } catch {
        return { type: 'error', code: stage === 'mutation' ? 'indeterminate' : stage === 'proof' ? 'unverified' : 'unavailable' }
    } finally {
        options.signal?.removeEventListener('abort', interrupt)
        if (timer) clearTimeout(timer)
        interrupt()
        await exited
        if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
}
