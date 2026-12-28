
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
    // Text on the wire is measured and cut in UTF-16 code units (`String.length`
    // and `slice`), as the runner also validates it; never leave half of a
    // surrogate pair at the cut.
    function clip(value) {
        if (value.length <= MAX_CHARS) return value
        let cut = value.slice(0, MAX_CHARS)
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
                        current.reasoning = clip(current.reasoning + chunk.text)
                    }
                    touched = true
                } else if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text) {
                    if (current.text.length < MAX_CHARS) {
                        current.text = clip(current.text + chunk.text)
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
                const error = data.error === undefined || data.error === null
                    ? ''
                    : String(data.error && data.error.message ? data.error.message : data.error).slice(0, 400)
                // Always said: an empty error means the compaction finished
                // (the runner turns it into context.compaction.completed).
                enqueue({ type: 'notice', sessionId, notice: { kind: 'compaction-end', error } })
            }
        } catch {}
    })
}
