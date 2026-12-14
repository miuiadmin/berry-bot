// Copied into the per-run bin directory as the only Claude executable.
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'

const emit = event => console.log(JSON.stringify(event))
if (process.argv.includes('--version')) {
    console.log('2.1.223 (Claude Code)')
} else if (process.argv.includes('--print')) {
    emit({ type: 'system', subtype: 'init', tools: [], slash_commands: [] })
} else {
    const session_id = randomUUID()
    const record = data => appendFileSync(`${process.env.HOME}/events`, JSON.stringify({
        pid: process.pid, parent: process.ppid, cwd: process.cwd(), session_id, ...data
    }) + '\n')
    record({ type: 'start' })
    let turn = 0
    for await (const line of createInterface({ input: process.stdin })) {
        const event = JSON.parse(line)
        if (event.type === 'control_request') {
            emit({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id, response: {} } })
        }
        if (event.type !== 'user') continue
        const content = event.message.content
        const text = typeof content === 'string' ? content : content.map(part => part.text).join('')
        record({ type: 'execute', text })
        if (++turn === 1) emit({ type: 'system', subtype: 'init', session_id, tools: [], slash_commands: [] })
        emit({ type: 'assistant', session_id, message: { id: `msg-${turn}`, role: 'assistant', model: 'sonnet',
            content: [{ type: 'text', text: `done:${turn}:${text}` }] } })
        emit({ type: 'result', subtype: 'success', session_id, num_turns: 1, total_cost_usd: 0,
            duration_ms: 1, duration_api_ms: 1, is_error: false })
    }
}
