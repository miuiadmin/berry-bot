
import { createServer, request as post } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'

export const name = 'berry-assistant-stream'
export function apply(ctx) {
    const url = process.env.BERRY_DSH_STREAM_URL
    const token = process.env.BERRY_DSH_STREAM_TOKEN
    delete process.env.BERRY_DSH_STREAM_TOKEN
    delete process.env.BERRY_DSH_STREAM_URL
    if (!url || !token) return

    // A mid-turn steer arrives from the runner on this loopback server; the
    // agent reference comes from the DSH events the plugin already observes.
    const steerToken = randomBytes(24).toString('hex')
    const agents = new Map()
    let mainSessionId = ''
    let steerPort = 0
    let steerAnnounced = false
    let steerRetryTimer = null

    function announceSteer(sessionId) {
        if (!sessionId || !steerPort || steerAnnounced || steerRetryTimer) return
        let attempts = 0
        const attempt = () => {
            steerRetryTimer = null
            if (steerAnnounced || attempts >= 150) return
            attempts += 1
            let answered = false
            const retry = () => {
                if (steerAnnounced || steerRetryTimer) return
                steerRetryTimer = setTimeout(attempt, 400)
                if (steerRetryTimer.unref) steerRetryTimer.unref()
            }
            try {
                const data = JSON.stringify({
                    type: 'steer-endpoint',
                    sessionId,
                    port: steerPort,
                    token: steerToken,
                })
                const call = post(url, {
                    method: 'POST',
                    timeout: 5000,
                    headers: {
                        'Content-Type': 'application/json',
                        'Content-Length': Buffer.byteLength(data),
                        Authorization: 'Bearer ' + token,
                    },
                }, response => {
                    answered = true
                    response.resume()
                    if (response.statusCode === 200) {
                        steerAnnounced = true
                        return
                    }
                    retry()
                })
                call.once('error', () => { if (!answered) retry() })
                call.once('timeout', () => { if (!answered) { call.destroy(); retry() } })
                call.end(data)
            } catch {
                retry()
            }
        }
        attempt()
    }

    function rememberAgent(sessionId, agent) {
        if (!sessionId || !agent) return
        if (agents.size > 128) agents.delete(agents.keys().next().value)
        agents.set(sessionId, agent)
        if (!mainSessionId) {
            mainSessionId = sessionId
            announceSteer(mainSessionId)
        }
    }

    const steerServer = createServer((req, res) => {
        if (req.method !== 'POST' || req.url !== '/steer') {
            res.writeHead(404).end()
            return
        }
        if (req.headers.authorization !== 'Bearer ' + steerToken) {
            res.writeHead(401).end()
            return
        }
        let body = ''
        req.setEncoding('utf8')
        req.on('data', chunk => {
            body += chunk
            if (body.length > 64 * 1024) req.destroy()
        })
        req.on('end', () => {
            try {
                const data = JSON.parse(body || '{}')
                const agent = agents.get(String(data.sessionId || ''))
                if (!agent || typeof agent.steer !== 'function') {
                    throw new Error('the session is no longer live')
                }
                const text = typeof data.text === 'string' ? data.text : ''
                if (!text.trim()) throw new Error('empty steering prompt')
                const message = {
                    id: randomUUID(),
                    role: 'user',
                    content: [{ type: 'text', text }],
                    source: { kind: 'user' },
                }
                agent.steer(message)
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end('{"ok":true}')
            } catch (error) {
                res.writeHead(409, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ ok: false, error: String(error && error.message ? error.message : error) }))
            }
        })
    })
    steerServer.on('error', () => {})
    steerServer.listen(0, '127.0.0.1', () => {
        const address = steerServer.address()
        if (address && typeof address === 'object') steerPort = address.port
        if (mainSessionId) announceSteer(mainSessionId)
    })
    if (steerServer.unref) steerServer.unref()
    try {
        ctx.on('agent/created', ({ agent }) => {
            const id = String(agent && agent.session && agent.session.id ? agent.session.id : '')
            rememberAgent(id, agent)
        })
    } catch {}

    const INTERVAL_MS = 200
    // Matches `SNAPSHOT_MAX` in dsh_bridges.rs: 256K UTF-16 units per field.
    // A snapshot carrying both text and reasoning at this limit still fits
    // the bridge body limit and the hub's 2 MiB event payload limit.
    const MAX_CHARS = 256 * 1024
    // Matches `SUBAGENT_SNAPSHOT_MAX` in dsh_bridges.rs: a subagent's live
    // text and reasoning ride the parent's record, so each field is bounded
    // to keep those updates light.
    const SUBAGENT_MAX_CHARS = 64 * 1024
    // Text on the wire is measured and cut in UTF-16 code units (`String.length`
    // and `slice`), as the runner also validates it; never leave half of a
    // surrogate pair at the cut.
    function clip(value, max = MAX_CHARS) {
        if (value.length <= max) return value
        let cut = value.slice(0, max)
        const last = cut.charCodeAt(cut.length - 1)
        if (last >= 0xD800 && last <= 0xDBFF) cut = cut.slice(0, -1)
        return cut
    }
    // A tool-call argument stream never produces visible text, so a large or
    // degenerate one would otherwise be minutes of silence in Berry Bot while
    // DSH itself is still streaming. Speak once after it has been generating
    // for a while, then sparsely while it continues.
    const TOOL_NOTICE_MS = 3000
    const TOOL_NOTICE_REPEAT_MS = 30000
    // A tool that has started (a long bash command, a job wait) produces no
    // assistant text while it runs. Say so after a few seconds and sparsely
    // until its result arrives.
    const TOOL_RUNNING_MS = 5000
    const TOOL_RUNNING_REPEAT_MS = 30000
    const runningTools = new Map()
    // A model-issued job_output(wait:true) call blocks without ACP updates;
    // observe the selected job's output ring and forward its tail to Berry so
    // the running tool card shows live progress instead of silence.
    const JOB_OUTPUT_FLUSH_MS = 1000
    const JOB_OUTPUT_TAIL_CHARS = 2000
    const waitingJobs = new Map()
    let jobRegistry = null
    function jobOutputKey(sessionId, jobId) {
        return sessionId + '\n' + jobId
    }
    function jobIdOfArguments(value) {
        if (value === undefined || value === null) return ''
        let args = value
        if (typeof value === 'string') {
            try { args = JSON.parse(value) } catch { return '' }
        }
        if (!args || typeof args !== 'object') return ''
        const id = args.job_id !== undefined ? args.job_id : (args.jobId !== undefined ? args.jobId : args.jobID)
        return typeof id === 'string' ? id : ''
    }
    function flushJobOutput(entry) {
        if (!entry || entry.timer) return
        entry.timer = setTimeout(() => {
            entry.timer = null
            if (waitingJobs.get(entry.key) !== entry || !jobRegistry) return
            let read
            try {
                read = jobRegistry.readAt(entry.jobId, entry.offset, entry.sessionId)
            } catch {
                waitingJobs.delete(entry.key)
                return
            }
            if (!read || !Array.isArray(read.chunks)) return
            entry.offset = typeof read.next === 'number' ? read.next : entry.offset
            let added = ''
            for (const chunk of read.chunks) {
                if (chunk && typeof chunk.text === 'string') added += chunk.text
            }
            if (!added) return
            entry.tail = (entry.tail + added).slice(-JOB_OUTPUT_TAIL_CHARS)
            enqueue({
                type: 'notice',
                sessionId: entry.sessionId,
                notice: {
                    kind: 'job-output',
                    jobId: entry.jobId,
                    callId: entry.callId,
                    text: entry.tail,
                    elapsedMs: Date.now() - entry.startedAt,
                },
            })
        }, JOB_OUTPUT_FLUSH_MS)
        if (entry.timer && entry.timer.unref) entry.timer.unref()
    }
    function stopWaitingJob(sessionId, callId, jobId) {
        const key = jobOutputKey(sessionId, jobId || '')
        const entry = jobId ? waitingJobs.get(key) : [...waitingJobs.values()].find((item) => item.sessionId === sessionId && item.callId === callId)
        if (!entry) return
        if (entry.timer) clearTimeout(entry.timer)
        waitingJobs.delete(entry.key)
    }
    function maybeStartWaitingJob(tool, callId, argumentsValue) {
        if (!tool || tool.name !== 'job_output') return
        const jobId = jobIdOfArguments(argumentsValue)
        if (!jobId) return
        tool.callId = callId
        tool.jobId = jobId
        const key = jobOutputKey(tool.sessionId, jobId)
        const entry = {
            key,
            sessionId: tool.sessionId,
            callId,
            jobId,
            offset: 0,
            tail: '',
            startedAt: Date.now(),
            timer: null,
        }
        waitingJobs.set(key, entry)
        if (jobRegistry) flushJobOutput(entry)
    }
    // Subagent child sessions announced in the parent's subagent/catalog:
    // their assistant stream is not the parent's answer. Their cumulative
    // snapshots ride a `subagent-snapshot` addressed to the parent (with the
    // child's id), which the runner turns into the child record's live text.
    const subagentChildren = new Map()
    // DSH registers a job for every tool process it starts (a bash command is a
    // job too). A job only matters to Berry as a background task when its tool
    // call returns while the job is still running (`run_in_background`, or a
    // foreground timeout promoted to the background); a quick foreground job
    // settles before its tool result and is already covered by the tool card.
    function callIdOf(data) {
        const message = data && typeof data.message === 'object' ? data.message : null
        const source = message && typeof message.source === 'object' ? message.source : null
        const value = data.callId || data.call_id || data.toolCallId
            || (message && message.toolCallId)
            || (source && source.callId)
        return typeof value === 'string' ? value : ''
    }

    const jobs = new Map()
    const commands = new Map()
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
            } else if (item.type === 'subagent-snapshot' && tail && tail.type === 'subagent-snapshot'
                && tail.sessionId === item.sessionId && tail.childId === item.childId
                && tail.attemptId === item.attemptId) {
                queue[queue.length - 1] = item
            } else {
                if (queue.length > 256) queue.splice(0, queue.length - 200)
                queue.push(item)
            }
            pump()
        } catch {}
    }

    // Every session/attempt keeps its own accumulator: a subagent runs in
    // the same process and emits its own assistant-stream frames, and must
    // never wipe the main conversation's half-said text or its tool timer.
    const active = new Map()
    const keyOf = (sessionId, attemptId) => sessionId + '\n' + attemptId

    function emitSnapshot(item) {
        if (!item) return
        const child = subagentChildren.get(item.sessionId)
        const payload = child
            ? {
                type: 'subagent-snapshot',
                sessionId: child.parentSessionId,
                childId: item.sessionId,
                attemptId: item.attemptId,
            }
            : { type: 'snapshot', sessionId: item.sessionId, attemptId: item.attemptId }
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

    function scheduleSnapshot(item, force) {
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
                item.timer = null
                if (active.get(keyOf(item.sessionId, item.attemptId)) !== item) return
                emitSnapshot(item)
            }, Math.max(1, INTERVAL_MS - (now - item.lastSentAt)))
        }
    }

    function clearItem(item) {
        if (!item) return
        const key = keyOf(item.sessionId, item.attemptId)
        if (active.get(key) === item) active.delete(key)
        if (item.timer) clearTimeout(item.timer)
        if (item.tools) {
            for (const tool of item.tools.values()) {
                if (tool.timer) clearTimeout(tool.timer)
            }
            item.tools.clear()
        }
    }

    function clearOtherAttempts(sessionId, attemptId) {
        for (const item of [...active.values()]) {
            if (item.sessionId === sessionId && item.attemptId !== attemptId) clearItem(item)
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

    function ensureToolCall(item, index) {
        if (!item) return { index, id: null, name: null, chars: 0, startedAt: Date.now(), timer: null }
        let tool = item.tools.get(index)
        if (!tool) {
            tool = { index, id: null, name: null, chars: 0, startedAt: Date.now(), timer: null }
            item.tools.set(index, tool)
            armToolNotice(item, tool, TOOL_NOTICE_MS)
        }
        return tool
    }

    function endToolCall(item, index) {
        const tool = item && item.tools ? item.tools.get(index) : null
        if (!tool) return
        if (tool.timer) clearTimeout(tool.timer)
        item.tools.delete(index)
    }

    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
        try {
            if (!frame || typeof frame !== 'object') return
            const sessionId = String(agent && agent.session && agent.session.id ? agent.session.id : '')
            if (sessionId) rememberAgent(sessionId, agent)
            const attemptId = typeof frame.attemptId === 'string' ? frame.attemptId : String(frame.attemptId || '')
            if (!sessionId || !attemptId) return
            const key = keyOf(sessionId, attemptId)
            if (frame.type === 'start') {
                clearOtherAttempts(sessionId, attemptId)
                return
            }
            if (frame.type === 'chunk') {
                const chunk = frame.chunk
                if (!chunk || typeof chunk !== 'object') return
                let item = active.get(key)
                if (!item) {
                    clearOtherAttempts(sessionId, attemptId)
                    item = {
                        sessionId,
                        attemptId,
                        reasoning: '',
                        text: '',
                        sentReasoning: '',
                        sentText: '',
                        lastSentAt: 0,
                        startedAt: Date.now(),
                        timer: null,
                        tools: new Map(),
                    }
                    active.set(key, item)
                }
                const child = subagentChildren.get(sessionId)
                const limit = child ? SUBAGENT_MAX_CHARS : MAX_CHARS
                let touched = false
                if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text) {
                    if (item.reasoning.length < limit) {
                        item.reasoning = clip(item.reasoning + chunk.text, limit)
                    }
                    touched = true
                } else if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text) {
                    if (item.text.length < limit) {
                        item.text = clip(item.text + chunk.text, limit)
                    }
                    touched = true
                } else if (chunk.type === 'block-end') {
                    endToolCall(item, chunk.index)
                    touched = true
                } else if (chunk.type === 'block-start' && chunk.blockType === 'tool-call') {
                    ensureToolCall(item, chunk.index)
                } else if (chunk.type === 'tool-call-delta') {
                    const tool = ensureToolCall(item, chunk.index)
                    if (typeof chunk.name === 'string' && chunk.name) tool.name = chunk.name
                    if (typeof chunk.id === 'string' && chunk.id) tool.id = chunk.id
                    if (typeof chunk.argumentsDelta === 'string') tool.chars += chunk.argumentsDelta.length
                }
                if (touched) {
                    scheduleSnapshot(item, false)
                }
                return
            }
            if (frame.type === 'end') {
                const item = active.get(key)
                const child = subagentChildren.get(sessionId)
                if (item) {
                    if (child) {
                        // The last snapshot first: the runner has the full
                        // text in hand when the end notice settles the record.
                        emitSnapshot(item)
                        enqueue({
                            type: 'notice',
                            sessionId: child.parentSessionId,
                            notice: {
                                kind: 'subagent-end',
                                childId: item.sessionId,
                                label: child.label || '',
                                text: clip(subagentText(item)).slice(-2000),
                                elapsedMs: Math.max(0, Date.now() - item.startedAt),
                            },
                        })
                    } else {
                        emitSnapshot(item)
                    }
                    clearItem(item)
                }
                if (child) return
                const outcome = frame.outcome && frame.outcome.kind === 'committed'
                    && frame.outcome.eventType === 'assistant/message' ? 'committed' : 'abandoned'
                enqueue({ type: 'end', sessionId, attemptId, outcome })
            }
        } catch {}
    })

    function subagentText(item) {
        const text = (item && item.text ? item.text : '') || (item && item.reasoning ? item.reasoning : '')
        return clip(text).slice(-500).trim()
    }

    function armRunningTool(sessionId, tool, delay) {
        tool.timer = setTimeout(() => {
            tool.timer = null
            if (runningTools.get(tool.key) !== tool) return
            enqueue({
                type: 'notice',
                sessionId,
                notice: {
                    kind: 'tool-running',
                    ...(tool.name ? { name: tool.name } : {}),
                    elapsedMs: Date.now() - tool.startedAt,
                },
            })
            armRunningTool(sessionId, tool, TOOL_RUNNING_REPEAT_MS)
        }, delay)
        if (tool.timer && tool.timer.unref) tool.timer.unref()
    }

    function clearRunningTool(key) {
        const tool = runningTools.get(key)
        if (!tool) return
        if (tool.timer) clearTimeout(tool.timer)
        runningTools.delete(key)
    }

    function finite(value, max) {
        return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : undefined
    }

    function shortText(value, max) {
        return typeof value === 'string' ? value.slice(0, max) : undefined
    }

    function boundedJson(value, maxChars) {
        if (value === undefined || value === null) return undefined
        try {
            const text = JSON.stringify(value)
            if (typeof text !== 'string' || text.length > maxChars) return undefined
            return value
        } catch {
            return undefined
        }
    }

    // The tool call's input as the trace renders it: DSH sends arguments as a
    // JSON string; keep it parseable and bounded.
    function toolArguments(value) {
        if (value === undefined || value === null) return {}
        if (typeof value === 'string') {
            try {
                const parsed = JSON.parse(value)
                if (parsed && typeof parsed === 'object') {
                    return boundedJson(parsed, 8000) ?? { raw: value.slice(0, 8000) }
                }
            } catch {}
            return { raw: value.slice(0, 8000) }
        }
        if (typeof value === 'object') return boundedJson(value, 8000) ?? {}
        return { value: String(value).slice(0, 2000) }
    }

    function contentText(value) {
        if (typeof value === 'string') return value
        if (Array.isArray(value)) {
            return value.map((block) => {
                if (typeof block === 'string') return block
                if (block && typeof block === 'object') {
                    if (typeof block.text === 'string') return block.text
                    if (block.content) return contentText(block.content)
                }
                return ''
            }).join('')
        }
        if (value && typeof value === 'object') {
            if (typeof value.text === 'string') return value.text
            if (value.content) return contentText(value.content)
        }
        return ''
    }

    ctx.on('session/event', (session, event) => {
        try {
            const sessionId = String(session && session.id ? session.id : '')
            if (!sessionId || !event || typeof event !== 'object') return
            if (!mainSessionId) mainSessionId = sessionId
            if (sessionId === mainSessionId) announceSteer(mainSessionId)
            const data = event.data && typeof event.data === 'object' ? event.data : {}
            if (event.type === 'assistant/message') {
                const usage = data.usage && typeof data.usage === 'object' ? data.usage : null
                if (usage) {
                    enqueue({
                        type: 'notice',
                        sessionId,
                        notice: {
                            kind: 'usage',
                            inputTokens: finite(usage.inputTokens, 1e12),
                            outputTokens: finite(usage.outputTokens, 1e12),
                            totalTokens: finite(usage.totalTokens, 1e12),
                            cacheReadTokens: finite(usage.cacheReadTokens, 1e12),
                            cacheWriteTokens: finite(usage.cacheWriteTokens, 1e12),
                            reasoningTokens: finite(usage.reasoningTokens, 1e12),
                            turn: finite(data.turn, 1e9),
                            step: finite(data.step, 1e9),
                            model: shortText(data.model, 200) || shortText(data.message && data.message.model, 200),
                        },
                    })
                }
            } else if (event.type === 'subagent/catalog' || event.type === 'tool-workflow/agent-start') {
                const childId = typeof data.childId === 'string' ? data.childId : String(data.childId || '')
                if (childId) {
                    const label = shortText(data.label, 200) || shortText(data.name, 200) || childId.slice(0, 8)
                    if (subagentChildren.size > 256) subagentChildren.delete(subagentChildren.keys().next().value)
                    subagentChildren.set(childId, { parentSessionId: sessionId, label })
                    enqueue({
                        type: 'notice',
                        sessionId,
                        notice: {
                            kind: 'subagent-start',
                            childId,
                            label,
                            mode: shortText(data.mode, 64),
                            name: shortText(data.name, 200),
                            elapsedMs: 0,
                        },
                    })
                }
            } else if (event.type === 'subagent/end') {
                const childId = typeof data.childId === 'string' ? data.childId : String(data.childId || data.runId || '')
                if (childId) {
                    const result = data.result && typeof data.result === 'object' ? data.result : data
                    enqueue({
                        type: 'notice',
                        sessionId,
                        notice: {
                            kind: 'subagent-end',
                            childId,
                            label: shortText(data.label, 200),
                            text: shortText(contentText(result.output !== undefined ? result.output : result.result), 2000),
                            outcome: shortText(result.stopReason, 64) || shortText(data.outcome, 64),
                        },
                    })
                }
            } else if (event.type === 'user/message') {
                const sourceKind = data.source && typeof data.source.kind === 'string' ? data.source.kind : ''
                if (sourceKind && sourceKind !== 'user') {
                    const text = shortText(contentText(data.content), 2000)
                    if (text) {
                        enqueue({
                            type: 'notice',
                            sessionId,
                            notice: {
                                kind: 'injected-message',
                                sourceKind: shortText(sourceKind, 64),
                                text,
                                turn: finite(data.turn, 1e9),
                            },
                        })
                    }
                }
            } else if (event.type === 'tool/call') {
                const callId = callIdOf(data)
                const child = subagentChildren.get(sessionId)
                if (callId && child) {
                    // A child's tool call is the child's trace, not the
                    // parent's: addressed to the parent, marked with the child.
                    enqueue({
                        type: 'subagent-tool',
                        sessionId: child.parentSessionId,
                        childId: sessionId,
                        callId,
                        name: shortText(data.name, 120) || '',
                        input: toolArguments(data.arguments),
                    })
                } else if (callId && !runningTools.has(sessionId + '\n' + callId)) {
                    const key = sessionId + '\n' + callId
                    const tool = {
                        key,
                        sessionId,
                        callId,
                        name: typeof data.name === 'string' ? data.name.slice(0, 120) : '',
                        startedAt: Date.now(),
                        timer: null,
                    }
                    runningTools.set(key, tool)
                    armRunningTool(sessionId, tool, TOOL_RUNNING_MS)
                    maybeStartWaitingJob(tool, callId, data.arguments)
                }
            } else if (event.type === 'tool/result') {
                const callId = callIdOf(data)
                const child = subagentChildren.get(sessionId)
                if (callId && child) {
                    const message = data.message && typeof data.message === 'object' ? data.message : data
                    const isError = message.isError === true || data.isError === true
                        || Boolean(data.error && typeof data.error === 'object')
                    const output = shortText(contentText(message.content ?? data.content), 8000) || ''
                    enqueue({
                        type: 'subagent-tool-result',
                        sessionId: child.parentSessionId,
                        childId: sessionId,
                        callId,
                        isError,
                        output,
                    })
                    stopWaitingJob(sessionId, callId)
                    clearRunningTool(sessionId + '\n' + callId)
                } else if (callId) {
                    const meta = boundedJson(data.meta, 4000)
                    const err = data.error && typeof data.error === 'object' ? data.error : null
                    if (meta !== undefined || err) {
                        enqueue({
                            type: 'notice',
                            sessionId,
                            notice: {
                                kind: 'tool-result-meta',
                                callId,
                                meta,
                                errorName: shortText(err && err.name, 120),
                                errorCode: shortText(err && err.code, 120),
                                errorReason: shortText(err && err.reason, 400),
                            },
                        })
                    }
                    stopWaitingJob(sessionId, callId)
                    clearRunningTool(sessionId + '\n' + callId)
                    // The call returned while its job is still registered: the
                    // command outlives the tool call (background / promoted).
                    for (const job of jobs.values()) {
                        if (job.sessionId === sessionId && job.callId === callId && !job.settled && !job.emitted) {
                            job.emitted = true
                            enqueue({ type: 'notice', sessionId, notice: job.started })
                        }
                    }
                }
            } else if (event.type === 'turn/end') {
                for (const tool of [...runningTools.values()]) {
                    if (tool.key.startsWith(sessionId + '\n')) clearRunningTool(tool.key)
                }
                const reason = data.reason && typeof data.reason === 'object' ? data.reason : {}
                const failure = reason.error && typeof reason.error === 'object' ? reason.error : {}
                enqueue({
                    type: 'notice',
                    sessionId,
                    notice: {
                        kind: 'turn-end',
                        reasonKind: shortText(reason.kind, 32) || 'completed',
                        reasonCode: shortText(failure.code, 120),
                        reasonMessage: shortText(failure.message, 400),
                        abortReason: shortText(reason.reason && reason.reason.kind, 64),
                        failureStatus: finite(failure.status, 1e6),
                        failureRetryAfterMs: finite(failure.providerRetryAfterMs, 1e6),
                        failureRequestId: shortText(failure.requestId, 128),
                        turn: finite(data.turn, 1e9),
                    },
                })
            } else if (event.type === 'llm/retry') {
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
                const retryId = shortText(data.retryId, 128)
                if (retryId) notice.retryId = retryId
                const provider = shortText(data.provider, 128)
                if (provider) notice.provider = provider
                const mode = shortText(data.mode, 32)
                if (mode) notice.mode = mode
                const retryable = failure.retryable
                if (typeof retryable === 'boolean') notice.retryable = retryable
                // Installed DSH `LlmFailure` carries `status` (not `statusCode`);
                // keep reading the old spelling too for older harnesses.
                const statusCode = finite(failure.status, 1e6) ?? finite(failure.statusCode, 1e6)
                if (statusCode !== undefined) notice.statusCode = statusCode
                const retryAfterMs = finite(failure.providerRetryAfterMs, 1e6)
                if (retryAfterMs !== undefined) notice.retryAfterMs = retryAfterMs
                const requestId = shortText(failure.requestId, 128)
                if (requestId) notice.requestId = requestId
                enqueue({ type: 'notice', sessionId, notice })
            } else if (event.type === 'llm/retry-started') {
                const retryId = shortText(data.retryId, 128)
                if (retryId) {
                    enqueue({
                        type: 'notice',
                        sessionId,
                        notice: { kind: 'retry-started', retryId, retry: finite(data.retry, 1e6) },
                    })
                }
            } else if (event.type === 'compaction/start') {
                const compactionId = shortText(data.compactionId, 128)
                enqueue({
                    type: 'notice',
                    sessionId,
                    notice: {
                        kind: 'compaction-start',
                        compactionId,
                        turn: data.turn === null || data.turn === undefined ? null : finite(data.turn, 1e9),
                        sourceCommandId: shortText(data.sourceCommandId, 128),
                        trigger: shortText(data.trigger, 64),
                    },
                })
            } else if (event.type === 'compaction/summary') {
                const compactionId = shortText(data.compactionId, 128)
                const summary = shortText(contentText(data.summary), 8000)
                if (summary) {
                    enqueue({
                        type: 'notice',
                        sessionId,
                        notice: {
                            kind: 'compaction-summary',
                            compactionId,
                            summary,
                            tokensBefore: finite(data.shadowedTokenCount, 1e12),
                            model: shortText(data.model, 200),
                            provider: shortText(data.provider, 200),
                            usage: boundedJson(data.usage, 4000),
                            maxTokens: finite(data.maxTokens, 1e12),
                            shadowedRange: boundedJson(data.shadowedRange, 2000),
                            shadowedSeqs: Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs.slice(0, 2000) : undefined,
                            sourceCommandId: shortText(data.sourceCommandId, 128),
                        },
                    })
                }
            } else if (event.type === 'compaction/end') {
                const error = data.error === undefined || data.error === null
                    ? ''
                    : String(data.error && data.error.message ? data.error.message : data.error).slice(0, 400)
                // Always said: an empty error means the compaction finished
                // (the runner turns it into context.compaction.completed).
                enqueue({
                    type: 'notice',
                    sessionId,
                    notice: {
                        kind: 'compaction-end',
                        error,
                        compactionId: shortText(data.compactionId, 128),
                        turn: data.turn === null || data.turn === undefined ? null : finite(data.turn, 1e9),
                        sourceCommandId: shortText(data.sourceCommandId, 128),
                    },
                })
            } else if (event.type === 'goal/change') {
                const operation = shortText(data.operation, 32)
                if (operation === 'clear') {
                    const cleared = data.cleared && typeof data.cleared === 'object' ? data.cleared : {}
                    enqueue({
                        type: 'notice',
                        sessionId,
                        notice: {
                            kind: 'goal-change',
                            operation: 'clear',
                            goalId: shortText(cleared.id, 128) || '',
                            revision: finite(cleared.revision, 1e9),
                        },
                    })
                } else if (operation) {
                    const goal = data.goal && typeof data.goal === 'object' ? data.goal : null
                    if (goal) {
                        const notice = {
                            kind: 'goal-change',
                            operation,
                            goalId: shortText(goal.id, 128) || '',
                            objective: shortText(goal.objective, 2000),
                            phase: shortText(goal.phase, 32),
                            revision: finite(goal.revision, 1e9),
                            maxGoalRounds: finite(goal.maxGoalRounds, 1e6),
                            roundsStarted: finite(goal.roundsStarted, 1e6),
                            goalCreatedAt: finite(goal.createdAt, 4102444800000),
                            goalUpdatedAt: finite(goal.updatedAt, 4102444800000),
                        }
                        const blocked = goal.blockedReason && typeof goal.blockedReason === 'object'
                            ? goal.blockedReason : null
                        if (blocked) {
                            notice.blockedCode = shortText(blocked.code, 64)
                            notice.blockedMessage = shortText(blocked.message, 400)
                        }
                        if (notice.goalId && notice.objective) {
                            enqueue({ type: 'notice', sessionId, notice })
                        }
                    }
                }
            } else if (event.type === 'command/run') {
                const commandId = String(data.commandId || '')
                if (commandId) {
                    const name = shortText(data.name, 80) || 'command'
                    commands.set(sessionId + '\n' + commandId, { name })
                    enqueue({
                        type: 'notice',
                        sessionId,
                        notice: {
                            kind: 'command-start',
                            commandId,
                            name,
                            args: shortText(data.args, 1000),
                            source: shortText(data.source, 64),
                        },
                    })
                }
            } else if (event.type === 'command/done') {
                const commandId = String(data.commandId || '')
                const key = sessionId + '\n' + commandId
                const info = commands.get(key)
                commands.delete(key)
                enqueue({
                    type: 'notice',
                    sessionId,
                    notice: {
                        kind: 'command-done',
                        commandId,
                        name: (info && info.name) || 'command',
                        outcome: data.kind === 'success' ? 'success' : 'error',
                        text: shortText(data.text, 400),
                        sourceEventSeq: finite(data.sourceEventSeq, 1e15),
                    },
                })
            } else if (event.type === 'session/title') {
                const title = shortText(data.title, 200)
                if (title && title.trim()) {
                    enqueue({
                        type: 'notice',
                        sessionId,
                        notice: { kind: 'session-title', title: title.trim() },
                    })
                }
            } else if (event.type === 'todo/write') {
                const todos = Array.isArray(data.todos)
                    ? data.todos.slice(0, 200).map((entry) => ({
                        content: typeof entry?.content === 'string' ? entry.content.slice(0, 500) : '',
                        status: typeof entry?.status === 'string' ? entry.status.slice(0, 32) : undefined,
                    })).filter((entry) => entry.content)
                    : []
                enqueue({ type: 'notice', sessionId, notice: { kind: 'todo-list', todos } })
            } else if (event.type === 'plan/mode') {
                const active = data.active === true
                enqueue({ type: 'notice', sessionId, notice: { kind: 'plan-mode', active } })
            } else if (event.type === 'job/registered') {
                const jobId = typeof data.jobId === 'string' ? data.jobId : String(data.jobId || '')
                if (jobId) {
                    const toolCall = data.toolCall && typeof data.toolCall === 'object' ? data.toolCall : {}
                    const started = {
                        kind: 'job-started',
                        jobId: jobId.slice(0, 128),
                        jobKind: shortText(data.kind, 64),
                        label: shortText(data.label, 200),
                        startedAtMs: finite(data.startedAt, 4102444800000),
                        toolCallId: shortText(toolCall.callId, 128),
                        rootCallId: shortText(toolCall.rootCallId, 128),
                        owner: shortText(data.owner, 128),
                    }
                    if (jobs.size > 512) {
                        for (const [key, job] of jobs) {
                            if (job.settled) jobs.delete(key)
                        }
                        if (jobs.size > 512) jobs.delete(jobs.keys().next().value)
                    }
                    jobs.set(sessionId + '\n' + jobId.slice(0, 128), {
                        sessionId,
                        callId: started.toolCallId || '',
                        started,
                        settled: false,
                        emitted: false,
                    })
                }
            } else if (event.type === 'job/settled') {
                const jobId = typeof data.jobId === 'string' ? data.jobId : String(data.jobId || '')
                if (jobId) {
                    const key = sessionId + '\n' + jobId.slice(0, 128)
                    const job = jobs.get(key)
                    jobs.delete(key)
                    // Only a job the model saw return while running is a
                    // background task in Berry's background axis.
                    if (job && job.emitted) {
                        const notice = {
                            kind: 'job-settled',
                            jobId: jobId.slice(0, 128),
                            status: shortText(data.status, 32),
                            detail: shortText(data.detail, 400),
                            exitCode: finite(data.exitCode, 1e6),
                            finishedAtMs: finite(data.finishedAt, 4102444800000),
                            cause: shortText(data.cause, 64),
                            producerReported: typeof data.producerReported === 'boolean' ? data.producerReported : undefined,
                            result: shortText(contentText(data.result), 400),
                        }
                        enqueue({ type: 'notice', sessionId, notice })
                    }
                }
            }
        } catch {}
    })

    // The model's blocking `job_output(wait:true)` gets no ACP tool updates
    // while the job runs. Observe the job registry's output ring (the same
    // source the DSH UI's job panel follows) and forward a bounded tail to the
    // active tool call, so Berry shows live progress and hub visible-progress
    // never mistakes a long tool wait for silence.
    try {
        if (typeof ctx.inject === 'function') {
            ctx.inject(['jobs'], (jobCtx) => {
                try {
                    const registry = jobCtx.jobs || (typeof jobCtx.get === 'function' ? jobCtx.get('jobs') : null)
                    if (!registry || !registry.events || typeof registry.events.subscribe !== 'function'
                        || typeof registry.readAt !== 'function') return
                    jobRegistry = registry
                    const unsubscribe = registry.events.subscribe({ owners: 'all' }, (event) => {
                        try {
                            if (!event || typeof event !== 'object') return
                            let id = ''
                            let owner = ''
                            if (event.type === 'output') {
                                id = String(event.id || '')
                                owner = String(event.owner || '')
                            } else if (event.job && typeof event.job === 'object') {
                                id = String(event.job.id || '')
                                owner = String(event.job.owner || '')
                            }
                            if (!id) return
                            if (owner) {
                                const entry = waitingJobs.get(jobOutputKey(owner, id))
                                if (entry) flushJobOutput(entry)
                                else if (event.type === 'settled' || event.type === 'removed') {
                                    // no active waiter on this job
                                }
                            } else if (event.job && event.job.owner) {
                                const entry = waitingJobs.get(jobOutputKey(String(event.job.owner), id))
                                if (entry) flushJobOutput(entry)
                            }
                            if (event.type === 'settled' || event.type === 'removed') {
                                for (const [key, entry] of [...waitingJobs.entries()]) {
                                    if (entry.jobId === id) {
                                        if (event.type === 'removed' && entry.timer) {
                                            clearTimeout(entry.timer)
                                            waitingJobs.delete(key)
                                        }
                                    }
                                }
                            }
                        } catch {}
                    })
                    if (typeof jobCtx.effect === 'function') {
                        jobCtx.effect(() => () => {
                            try { unsubscribe() } catch {}
                            for (const entry of waitingJobs.values()) {
                                if (entry.timer) clearTimeout(entry.timer)
                            }
                            waitingJobs.clear()
                            jobRegistry = null
                        })
                    }
                    for (const entry of waitingJobs.values()) flushJobOutput(entry)
                } catch {}
            })
        }
    } catch {}
}
