import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isObject } from '@berry/protocol'
import { isOfficialDshAcpProfile } from './dshQuestionBridge'

// Loaded by Cordis in the DSH child, not in Berry Bot. It rides the public
// in-process `agent/assistant-stream` feed (start / chunk / end, with
// text-delta / reasoning-delta / tool-call-delta chunks) and the durable
// `session/event` log (llm/retry*, compaction/*), which `dsh-acp` deliberately
// keeps off the ACP wire (its README: "Standard semantic updates only ... raw
// provider deltas, retry attempts ... stay off the wire").
//
// Snapshots are cumulative per attempt (text + reasoning so far), throttled
// inside this plugin; the Berry wrapper applies them into AcpMessageHandler's
// existing live-snapshot / same-stream-id settle protocol. The wire is local
// HTTP with a one-run bearer token read from the child env (deleted after use),
// the same sidecar shape as the native question bridge.
const streamer = String.raw`
import { request as post } from 'node:http'

export const name = 'berry-assistant-stream'
export function apply(ctx) {
    const url = process.env.BERRY_DSH_STREAM_URL
    const token = process.env.BERRY_DSH_STREAM_TOKEN
    delete process.env.BERRY_DSH_STREAM_TOKEN
    delete process.env.BERRY_DSH_STREAM_URL
    if (!url || !token) return

    const INTERVAL_MS = 200
    const MAX_CHARS = 64 * 1024
    // A tool-call argument stream never produces visible text, so a large or
    // degenerate one would otherwise be minutes of silence in Berry Bot while
    // DSH itself is still streaming. Speak once after it has been generating
    // for a while, then sparsely while it continues.
    const TOOL_NOTICE_MS = 3000
    const TOOL_NOTICE_REPEAT_MS = 30000
    const queue = []
    let sending = false

    function pump() {
        if (sending) return
        const item = queue.shift()
        if (!item) return
        sending = true
        let finished = false
        const done = () => {
            if (finished) return
            finished = true
            sending = false
            pump()
        }
        try {
            const data = JSON.stringify(item)
            const req = post(url, {
                method: 'POST',
                timeout: 5000,
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(data),
                    Authorization: 'Bearer ' + token,
                },
            }, response => {
                response.resume()
                response.once('end', done)
                response.once('error', done)
            })
            req.once('error', done)
            req.once('timeout', () => { req.destroy(); done() })
            req.end(data)
        } catch {
            done()
        }
    }

    function enqueue(item) {
        try {
            const tail = queue[queue.length - 1]
            if (item.type === 'snapshot' && tail && tail.type === 'snapshot'
                && tail.sessionId === item.sessionId && tail.attemptId === item.attemptId) {
                queue[queue.length - 1] = item
            } else {
                if (queue.length > 256) queue.splice(0, queue.length - 200)
                queue.push(item)
            }
            pump()
        } catch {}
    }

    let current = null

    function emitSnapshot(item) {
        if (!item) return
        const payload = { type: 'snapshot', sessionId: item.sessionId, attemptId: item.attemptId }
        let changed = false
        if (item.reasoning !== item.sentReasoning) {
            payload.reasoning = item.reasoning
            changed = true
        }
        if (item.text !== item.sentText) {
            payload.text = item.text
            changed = true
        }
        if (!changed) return
        item.sentReasoning = item.reasoning
        item.sentText = item.text
        item.lastSentAt = Date.now()
        enqueue(payload)
    }

    function scheduleSnapshot(force) {
        const item = current
        if (!item) return
        const now = Date.now()
        if (force || now - item.lastSentAt >= INTERVAL_MS) {
            if (item.timer) {
                clearTimeout(item.timer)
                item.timer = null
            }
            emitSnapshot(item)
            return
        }
        if (!item.timer) {
            item.timer = setTimeout(() => {
                if (!current || current !== item) return
                item.timer = null
                emitSnapshot(item)
            }, Math.max(1, INTERVAL_MS - (now - item.lastSentAt)))
        }
    }

    function clearCurrent() {
        const item = current
        if (!item) return
        current = null
        if (item.timer) clearTimeout(item.timer)
        if (item.tools) {
            for (const tool of item.tools.values()) {
                if (tool.timer) clearTimeout(tool.timer)
            }
            item.tools.clear()
        }
    }

    function armToolNotice(item, tool, delay) {
        tool.timer = setTimeout(() => {
            tool.timer = null
            if (!item.tools || item.tools.get(tool.index) !== tool) return
            enqueue({
                type: 'notice',
                sessionId: item.sessionId,
                notice: {
                    kind: 'tool-call-preparing',
                    ...(tool.name ? { name: tool.name } : {}),
                    chars: tool.chars,
                    elapsedMs: Date.now() - tool.startedAt,
                },
            })
            armToolNotice(item, tool, TOOL_NOTICE_REPEAT_MS)
        }, delay)
        if (tool.timer && tool.timer.unref) tool.timer.unref()
    }

    function ensureToolCall(index) {
        if (!current) return { index, id: null, name: null, chars: 0, startedAt: Date.now(), timer: null }
        let tool = current.tools.get(index)
        if (!tool) {
            tool = { index, id: null, name: null, chars: 0, startedAt: Date.now(), timer: null }
            current.tools.set(index, tool)
            armToolNotice(current, tool, TOOL_NOTICE_MS)
        }
        return tool
    }

    function endToolCall(index) {
        const tool = current && current.tools ? current.tools.get(index) : null
        if (!tool) return
        if (tool.timer) clearTimeout(tool.timer)
        current.tools.delete(index)
    }

    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
        try {
            if (!frame || typeof frame !== 'object') return
            const sessionId = String(agent && agent.session && agent.session.id ? agent.session.id : '')
            const attemptId = typeof frame.attemptId === 'string' ? frame.attemptId : String(frame.attemptId || '')
            if (!sessionId || !attemptId) return
            if (frame.type === 'start') {
                if (current && (current.attemptId !== attemptId || current.sessionId !== sessionId)) {
                    clearCurrent()
                }
                return
            }
            if (frame.type === 'chunk') {
                const chunk = frame.chunk
                if (!chunk || typeof chunk !== 'object') return
                if (!current || current.attemptId !== attemptId || current.sessionId !== sessionId) {
                    if (current) clearCurrent()
                    current = {
                        sessionId,
                        attemptId,
                        reasoning: '',
                        text: '',
                        sentReasoning: '',
                        sentText: '',
                        lastSentAt: 0,
                        timer: null,
                        tools: new Map(),
                    }
                }
                let touched = false
                if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text) {
                    if (current.reasoning.length < MAX_CHARS) {
                        current.reasoning = (current.reasoning + chunk.text).slice(0, MAX_CHARS)
                    }
                    touched = true
                } else if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text) {
                    if (current.text.length < MAX_CHARS) {
                        current.text = (current.text + chunk.text).slice(0, MAX_CHARS)
                    }
                    touched = true
                } else if (chunk.type === 'block-end') {
                    endToolCall(chunk.index)
                    touched = true
                } else if (chunk.type === 'block-start' && chunk.blockType === 'tool-call') {
                    ensureToolCall(chunk.index)
                } else if (chunk.type === 'tool-call-delta') {
                    const tool = ensureToolCall(chunk.index)
                    if (typeof chunk.name === 'string' && chunk.name) tool.name = chunk.name
                    if (typeof chunk.id === 'string' && chunk.id) tool.id = chunk.id
                    if (typeof chunk.argumentsDelta === 'string') tool.chars += chunk.argumentsDelta.length
                }
                if (touched) scheduleSnapshot(false)
                return
            }
            if (frame.type === 'end') {
                if (current && current.attemptId === attemptId && current.sessionId === sessionId) {
                    if (current.timer) {
                        clearTimeout(current.timer)
                        current.timer = null
                    }
                    emitSnapshot(current)
                    clearCurrent()
                }
                const outcome = frame.outcome && frame.outcome.kind === 'committed'
                    && frame.outcome.eventType === 'assistant/message' ? 'committed' : 'abandoned'
                enqueue({ type: 'end', sessionId, attemptId, outcome })
            }
        } catch {}
    })

    function finite(value, max) {
        return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : undefined
    }

    function shortText(value, max) {
        return typeof value === 'string' ? value.slice(0, max) : undefined
    }

    ctx.on('session/event', (session, event) => {
        try {
            const sessionId = String(session && session.id ? session.id : '')
            if (!sessionId || !event || typeof event !== 'object') return
            const data = event.data && typeof event.data === 'object' ? event.data : {}
            if (event.type === 'llm/retry') {
                const notice = {
                    kind: 'model-retry',
                    retry: finite(data.retry, 1e6) || 1,
                    maxRetries: finite(data.maxRetries, 1e6) || 0,
                    delayMs: finite(data.delayMs, 3600000) || 0,
                }
                const failure = data.failure && typeof data.failure === 'object' ? data.failure : {}
                const code = shortText(failure.code, 120)
                const message = shortText(failure.message, 400)
                if (code) notice.code = code
                if (message) notice.message = message
                enqueue({ type: 'notice', sessionId, notice })
            } else if (event.type === 'compaction/start') {
                enqueue({ type: 'notice', sessionId, notice: { kind: 'compaction-start' } })
            } else if (event.type === 'compaction/end') {
                const error = data.error === undefined ? '' : String(data.error && data.error.message ? data.error.message : data.error).slice(0, 400)
                if (error) enqueue({ type: 'notice', sessionId, notice: { kind: 'compaction-end', error } })
            }
        } catch {}
    })
}
`

/** One observable model request attempt: snapshots are cumulative text so far. */
export type DshAssistantStreamSnapshot = {
    type: 'snapshot'
    sessionId: string
    attemptId: string
    reasoning?: string
    text?: string
}

/** The attempt settled durably (committed) or failed/cancelled (abandoned). */
export type DshAssistantStreamEnd = {
    type: 'end'
    sessionId: string
    attemptId: string
    outcome: 'committed' | 'abandoned'
}

/** Durable progress events `dsh-acp` leaves off the wire (retry / compaction). */
export type DshAssistantStreamNotice =
    | { kind: 'model-retry'; retry: number; maxRetries: number; delayMs: number; code?: string; message?: string }
    | { kind: 'compaction-start' }
    | { kind: 'compaction-end'; error: string }
    | { kind: 'tool-call-preparing'; name?: string; chars: number; elapsedMs: number }

export type DshAssistantStreamEvent =
    | DshAssistantStreamSnapshot
    | DshAssistantStreamEnd
    | { type: 'notice'; sessionId: string; notice: DshAssistantStreamNotice }

export interface DshAssistantStreamBridge {
    patchPath: string
    url: string
    stop(): Promise<void>
    /** Re-create `patch.yml` / `streamer.mjs` if external cleanup removed them. */
    ensure(): Promise<void>
}

/**
 * Whether the assistant-stream sidecar bridge should ride this launch. The
 * stock official `dsh --profile acp` CLI is the default; other adapters opt in
 * with `BERRY_DSH_STREAM_BRIDGE=1` (or opt out with `=0`).
 */
export function shouldUseDshAssistantStream(env: NodeJS.ProcessEnv): boolean {
    const preference = env.BERRY_DSH_STREAM_BRIDGE?.trim()
    if (preference === '1') return true
    if (preference === '0') return false
    return isOfficialDshAcpProfile(env)
}

const MAX_BODY_BYTES = 1024 * 1024
const MAX_SESSION_ID_CHARS = 256
const MAX_ATTEMPT_ID_CHARS = 256
const MAX_SNAPSHOT_CHARS = 64 * 1024
const MAX_NOTICE_TEXT_CHARS = 400

function boundedString(value: unknown, max: number): string | null {
    return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null
}

function optionalBoundedString(value: unknown, max: number): string | undefined | null {
    if (value === undefined) return undefined
    return typeof value === 'string' && value.length <= max ? value : null
}

function finiteInRange(value: unknown, max: number): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : null
}

function parseNotice(raw: unknown): DshAssistantStreamNotice | null {
    if (!isObject(raw) || typeof raw.kind !== 'string') return null
    if (raw.kind === 'compaction-start') return { kind: 'compaction-start' }
    if (raw.kind === 'compaction-end') {
        const error = optionalBoundedString(raw.error, MAX_NOTICE_TEXT_CHARS)
        if (error === undefined || error === null) return null
        return { kind: 'compaction-end', error }
    }
    if (raw.kind === 'tool-call-preparing') {
        const chars = finiteInRange(raw.chars, 100_000_000)
        const elapsedMs = finiteInRange(raw.elapsedMs, 86_400_000)
        const name = optionalBoundedString(raw.name, 120)
        if (chars === null || elapsedMs === null || name === null) return null
        return { kind: 'tool-call-preparing', chars, elapsedMs, ...(name === undefined ? {} : { name }) }
    }
    if (raw.kind === 'model-retry') {
        const retry = finiteInRange(raw.retry, 1_000_000)
        const maxRetries = finiteInRange(raw.maxRetries, 1_000_000)
        const delayMs = finiteInRange(raw.delayMs, 3_600_000)
        const code = optionalBoundedString(raw.code, 120)
        const message = optionalBoundedString(raw.message, MAX_NOTICE_TEXT_CHARS)
        if (retry === null || maxRetries === null || delayMs === null || code === null || message === null) return null
        return {
            kind: 'model-retry',
            retry,
            maxRetries,
            delayMs,
            ...(code === undefined ? {} : { code }),
            ...(message === undefined ? {} : { message }),
        }
    }
    return null
}

/** Parse and validate one wire frame; returns null for anything unexpected. */
export function parseDshAssistantStreamEvent(raw: unknown): DshAssistantStreamEvent | null {
    if (!isObject(raw) || Array.isArray(raw) || typeof raw.type !== 'string') return null
    const sessionId = boundedString(raw.sessionId, MAX_SESSION_ID_CHARS)
    if (sessionId === null) return null
    if (raw.type === 'snapshot') {
        const attemptId = boundedString(raw.attemptId, MAX_ATTEMPT_ID_CHARS)
        const reasoning = optionalBoundedString(raw.reasoning, MAX_SNAPSHOT_CHARS)
        const text = optionalBoundedString(raw.text, MAX_SNAPSHOT_CHARS)
        if (attemptId === null || reasoning === null || text === null) return null
        if (reasoning === undefined && text === undefined) return null
        return {
            type: 'snapshot',
            sessionId,
            attemptId,
            ...(reasoning === undefined ? {} : { reasoning }),
            ...(text === undefined ? {} : { text }),
        }
    }
    if (raw.type === 'end') {
        const attemptId = boundedString(raw.attemptId, MAX_ATTEMPT_ID_CHARS)
        if (attemptId === null || (raw.outcome !== 'committed' && raw.outcome !== 'abandoned')) return null
        return { type: 'end', sessionId, attemptId, outcome: raw.outcome }
    }
    if (raw.type === 'notice') {
        const notice = parseNotice(raw.notice)
        if (notice === null) return null
        return { type: 'notice', sessionId, notice }
    }
    return null
}

export async function startDshAssistantStreamBridge(handlers: {
    authorize(token: string, sessionId?: string): boolean
    onEvent(event: DshAssistantStreamEvent): void
}, options: { baseDir?: string } = {}): Promise<DshAssistantStreamBridge> {
    // A stable runner-state directory (same lesson as the question bridge:
    // tmpdir cleanup otherwise deletes patch.yml and DSH cannot recover).
    const baseDir = options.baseDir ?? tmpdir()
    if (options.baseDir) await mkdir(baseDir, { recursive: true })
    const directory = await mkdtemp(join(baseDir, 'berry-bot-dsh-stream-'))
    const patchPath = join(directory, 'patch.yml')
    const modulePath = join(directory, 'streamer.mjs')
    const stopSignal = new AbortController()
    const server = createServer(async (request, response) => {
        const token = request.headers.authorization?.match(/^Bearer ([0-9a-f-]+)$/)?.[1]
        if (request.method !== 'POST' || request.url !== '/stream' || !token || !handlers.authorize(token)) {
            response.writeHead(404).end()
            return
        }
        const requestAbort = new AbortController()
        response.once('close', () => requestAbort.abort())
        const signal = AbortSignal.any([stopSignal.signal, requestAbort.signal])
        try {
            const chunks: Buffer[] = []
            let size = 0
            for await (const chunk of request) {
                size += chunk.length
                if (size > MAX_BODY_BYTES) {
                    response.writeHead(413).end()
                    return
                }
                chunks.push(Buffer.from(chunk))
            }
            const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            const event = parseDshAssistantStreamEvent(body)
            if (event === null || !handlers.authorize(token, event.sessionId)) {
                response.writeHead(400).end()
                return
            }
            signal.throwIfAborted()
            try {
                handlers.onEvent(event)
            } catch {
                // A listener failure must not turn a live frame into a plugin retry storm.
            }
            if (!response.destroyed) response.writeHead(200).end()
        } catch {
            if (!response.destroyed) response.writeHead(400).end()
        }
    })
    const patchSource = [
        '- insert:',
        '    - id: berry-assistant-stream',
        `      name: ${JSON.stringify(modulePath)}`,
        '',
    ].join('\n')
    const writeFiles = async (onlyMissing: boolean) => {
        if (!onlyMissing || !existsSync(modulePath)) await writeFile(modulePath, streamer, { mode: 0o600 })
        if (!onlyMissing || !existsSync(patchPath)) await writeFile(patchPath, patchSource, { mode: 0o600 })
    }
    try {
        await writeFiles(false)
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject)
            server.listen(0, '127.0.0.1', () => {
                server.removeListener('error', reject)
                resolve()
            })
        })
        const address = server.address()
        if (!address || typeof address === 'string') throw new Error('DSH assistant-stream bridge did not bind')
        server.setTimeout(0)
        return {
            patchPath,
            url: `http://127.0.0.1:${address.port}/stream`,
            async ensure() {
                await mkdir(directory, { recursive: true })
                await writeFiles(true)
            },
            async stop() {
                stopSignal.abort()
                server.close()
                server.closeAllConnections()
                await Promise.all(['streamer.mjs', 'patch.yml'].map(name => rm(join(directory, name), { force: true })))
                await rmdir(directory)
            }
        }
    } catch (error) {
        server.close()
        await Promise.all(['streamer.mjs', 'patch.yml'].map(name => rm(join(directory, name), { force: true })))
        await rmdir(directory)
        throw error
    }
}
