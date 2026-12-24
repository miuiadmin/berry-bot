// POSIX, Node >=22.13, Bun and installed workspaces, and a Claude Code binary: node e2e/continuity/delivery.mjs <claude binary>
//
// What became of a prompt when the process carrying it died at the worst moment — with the real hub, the real runner,
// both from source, and the real Claude Code binary (answering a model API that is faked here, so nothing leaves the
// machine and nothing is spent). The hub sits behind a line of the exercise's own, which can be cut: every connection
// on it drops that instant, whatever was in flight. Each case is a prompt's journey through the write-ahead record
// (DispatchJournal), the agent's own record (deliveryEvidence.ts) and the hub's settling of a row, checked against all
// three, and against what the model was asked:
//
//   1. a prompt delivered in the open: taken once, told once, nothing left to prove;
//   2. the agent took the prompt, and the process died before the hub was told (the line went down in between): the
//      process that comes after finds it on the agent's record — told, and not asked of the model again;
//   3. the prompt never left the process (the agent was busy): the record proves it — the hub sends it again, and it
//      is asked of the model once;
//   4. the process died the instant the prompt was written down as about to go out. It is on the agent's record once
//      and settled once wherever the kill lands: settled without being sent again if the agent had taken it, sent
//      again if it had not — including the few milliseconds in which the agent had asked the model but not yet
//      written the prompt down, an attempt that died before it had output a word and so left nothing behind.
//
// Nothing is done by hand anywhere. In every case but the first the session's process is gone at the end, with prompts
// unsettled; the runner that comes after says so, and the hub opens the session again for them — until 2026-12-24 it
// left that to a person, because opening a session on a guess could run a prompt twice, and what is written down
// before every send is what made it no longer a guess.

import assert from 'node:assert/strict'
import { request } from './client.mjs'
import { execFileSync, fork, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect, createServer as createTcpServer } from 'node:net'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const claude = process.argv[2]
assert(claude && existsSync(claude), 'usage: bun e2e/continuity/delivery.mjs <path to the claude binary>')
const root = resolve(import.meta.dirname, '../..')
const host = '127.0.0.1'
const token = randomBytes(32).toString('hex')
const home = realpathSync(mkdtempSync('/tmp/berry-delivery-'))
const work = `${home}/work`
const bun = `${home}/bin/bun`
const agentHome = `${home}/agent`
const children = new Set()
let core, agent, base, env, hubPort, port, wire
/** Processes this exercise means to end, whose going is not news. */
const expectedEnd = new Set()
const log = (...parts) => console.log(...parts)

async function listen(server) {
    server.listen(0, host)
    await once(server, 'listening')
    return server.address().port
}

// ---- the model API, faked: answers at once, or holds its answers while `stalled` is set ---------------------
const stalled = { on: false, release: null }
const modelRequests = [] // { text }: the last user message of each request
function modelApi() {
    const server = createServer(async (req, res) => {
        let body = ''
        for await (const chunk of req) body += chunk
        let parsed = {}
        try { parsed = JSON.parse(body) } catch { /* not JSON: answered like a message anyway */ }
        // The runner's own probe of what the endpoint offers, and Claude Code's token counts — many small requests, the
        // system prompt and each tool on their own — are not the model being asked anything. Answered, and not counted.
        if (req.method !== 'POST' || req.url.includes('/models')) {
            res.setHeader('content-type', 'application/json')
            return void res.end('{"data":[{"id":"claude-sonnet-5-6"},{"id":"claude-opus-5-6"}]}')
        }
        if (req.url.includes('count_tokens') || parsed.max_tokens === undefined) {
            res.setHeader('content-type', 'application/json')
            return void res.end('{"input_tokens":10}')
        }
        const users = (parsed.messages ?? []).filter(message => message.role === 'user')
        const last = users.at(-1)?.content
        const text = typeof last === 'string' ? last : Array.isArray(last) ? last.filter(part => part.type === 'text').map(part => part.text).join('\n') : ''
        modelRequests.push({ at: Date.now(), tools: (parsed.tools ?? []).length, text })
        if (stalled.on) await new Promise(release => { stalled.release = release })
        const events = [
            ['message_start', { type: 'message_start', message: { id: 'msg_fake', type: 'message', role: 'assistant', model: parsed.model ?? 'fake', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }],
            ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
            ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }],
            ['content_block_stop', { type: 'content_block_stop', index: 0 }],
            ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }],
            ['message_stop', { type: 'message_stop' }],
        ]
        // The process that asked may have died while the answer was held.
        res.on('error', () => undefined)
        if (res.destroyed) return
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        for (const [event, data] of events) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        res.end()
    })
    return listen(server)
}
/** The line between the session's machine and the hub: everything is forwarded through it, and it can be cut. */
function line(hubPort) {
    const server = createTcpServer()
    const connections = new Set()
    let up = true
    server.on('connection', (client) => {
        if (!up) return void client.destroy()
        const hub = connect(hubPort, host)
        const pair = [client, hub]
        connections.add(pair)
        // Whichever end goes first takes the other with it: nothing is held for a connection that is no longer there.
        const down = () => {
            connections.delete(pair)
            client.destroy()
            hub.destroy()
        }
        client.on('error', down)
        hub.on('error', down)
        client.on('close', down)
        hub.on('close', down)
        client.pipe(hub).pipe(client)
    })
    return {
        listen: () => listen(server),
        /** The line goes down: every connection on it is dropped that instant, whatever was in flight. */
        cut() {
            up = false
            for (const [client, hub] of connections) {
                client.destroy()
                hub.destroy()
            }
            connections.clear()
        },
        restore() { up = true },
    }
}

const stall = () => { stalled.on = true }
const unstall = () => { stalled.on = false; stalled.release?.(); stalled.release = null }

// ---- the three records the exercise is checked against ------------------------------------------------
const sha256 = value => createHash('sha256').update(value).digest('hex')
/** What this process wrote down about a prompt, if anything (`DispatchJournal`). */
function dispatchRecord(localId) {
    const place = `${agentHome}/pending-dispatch`
    if (!existsSync(place)) return null
    for (const scope of readdirSync(place)) {
        const file = `${place}/${scope}/${sha256(localId)}.json`
        if (!existsSync(file)) continue
        try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
    }
    return null
}
/** The prompts on the agent's own record (Claude Code's transcript), as often as each is on it. */
function agentRecord() {
    const place = `${home}/.claude/projects`
    const texts = []
    if (!existsSync(place)) return texts
    const walk = dir => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, entry.name)
            if (entry.isDirectory()) { walk(path); continue }
            if (!entry.name.endsWith('.jsonl')) continue
            for (const line of readFileSync(path, 'utf8').split('\n')) {
                if (!line.includes('"type":"user"')) continue
                try {
                    const row = JSON.parse(line)
                    const content = row.message?.content
                    if (row.type === 'user' && !row.isMeta && typeof content === 'string') texts.push(content)
                } catch { /* a torn last line */ }
            }
        }
    }
    walk(place)
    return texts
}
async function readHubDatabase(sid, sql) {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(`${home}/core/db.sqlite`, { readOnly: true })
    try {
        return db.prepare(sql).all(sid)
    } finally { db.close() }
}
/** The hub's rows for the prompts of a session. */
const hubRows = sid => readHubDatabase(sid, 'SELECT local_id, invoked_at, delivery_state FROM messages WHERE session_id=? AND local_id IS NOT NULL ORDER BY seq')

// ---- the processes -------------------------------------------------------------------------------------
async function setup() {
    for (const name of ['bin', 'work', 'tmp', 'agent', 'core']) mkdirSync(`${home}/${name}`)
    const runtime = execFileSync('/usr/bin/which', ['bun'], { encoding: 'utf8' }).trim()
    writeFileSync(bun, readFileSync(runtime), { mode: 0o700 })
    for (const file of ['.env', '.env.local', '.env.test', '.env.test.local']) assert(!existsSync(`${root}/cli/${file}`), `use a clean checkout without cli/${file}`)
    port = await modelApi()
    const probe = createServer()
    hubPort = await listen(probe)
    await new Promise(done => probe.close(done))
    // Nothing reaches the hub except through the line, the exercise's own requests included.
    wire = line(hubPort)
    base = `http://${host}:${await wire.listen()}`
    env = {
        HOME: home, TMPDIR: `${home}/tmp`, TMP: `${home}/tmp`, TEMP: `${home}/tmp`,
        PATH: `${home}/bin:/usr/bin:/bin`, SHELL: '/bin/sh', LANG: 'en_US.UTF-8', NODE_ENV: 'test',
        BUN_CONFIG_NO_INSTALL: '1', GIT_CONFIG_NOSYSTEM: '1', BERRY_RUNNER_WATCHDOG: '0',
        CLI_API_TOKEN: token, BERRY_API_URL: base, BERRY_CLAUDE_PATH: claude,
        BERRY_DISABLE_VERSION_HANDOFF: '1', BERRY_RUNNER_HEARTBEAT_INTERVAL: '2000', BERRY_HOSTNAME: 'delivery',
        // Claude Code answers the model API faked above, and nothing else.
        ANTHROPIC_BASE_URL: `http://${host}:${port}`, ANTHROPIC_API_KEY: 'sk-ant-not-a-real-key',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1'
    }
}
function launch(entry, args, overrides) {
    const child = spawn(bun, ['--no-env-file', '--no-install', `${root}/${entry}/src/index.ts`, ...args], {
        cwd: work, env: { ...env, ...overrides }, stdio: ['ignore', 'ignore', 'pipe']
    })
    // What a launched process says on stderr is kept with the run, read when a run is kept to be looked at.
    const diagnostics = `${home}/${entry}-${children.size + 1}.log`
    child.stderr.pipe(createWriteStream(diagnostics, { mode: 0o600 }))
    children.add(child)
    child.on('exit', (code, signal) => {
        children.delete(child)
        if (!child.killed && !expectedEnd.has(child)) console.error(entry, 'exited', code, signal, 'see', diagnostics)
    })
    return child
}
/** The processes of this run, by what they are: the runner, and each session wrapper with the agent process under it. */
function tree() {
    const rows = execFileSync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' })
        .split('\n').flatMap(line => {
            const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line)
            return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: `${match[3]} ${match[4]}` }] : []
        })
    const own = rows.filter(row => row.command.startsWith(`${bun} `))
    const runner = own.find(row => row.command.includes('runner start-sync'))
    // The hooks the agent runs on Berry's behalf are started with the same bun, and live for a moment: not sessions. A
    // session's process names the Berry session it serves, or — opened again after its process died — the one it continues.
    const wrappers = own.filter(row => row !== runner
        && (row.command.includes('--berry-session-id') || row.command.includes('--existing-session-id')))
    const under = pid => rows.filter(row => row.ppid === pid)
    return {
        runner,
        wrappers: wrappers.map(wrapper => ({ ...wrapper, agents: under(wrapper.pid) })),
        all: [...own, ...wrappers.flatMap(wrapper => under(wrapper.pid))]
    }
}
function killPids(pids) {
    for (const pid of pids) { try { process.kill(pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error } }
}
let failed = false
function cleanup() {
    for (const child of children) child.kill('SIGKILL')
    // Everything started for this run: what runs on its copy of bun, what runs under a session's process, and anything
    // else whose command names the run's directory — an agent's own child that outlived it, for one.
    const mentionsHome = execFileSync('/bin/ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' })
        .split('\n').filter(line => line.includes(home)).map(line => Number(line.trim().split(/\s+/)[0])).filter(pid => pid !== process.pid)
    killPids([...new Set([...tree().all.map(row => row.pid), ...mentionsHome])])
    // A failed run is left where it is, to be looked at: `BERRY_E2E_KEEP` says where.
    if (failed ? Boolean(process.env.BERRY_E2E_KEEP) : process.env.BERRY_E2E_KEEP === 'always') return console.error(`kept ${home}`)
    rmSync(home, { recursive: true, force: true })
}
process.on('exit', cleanup)
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(1))

async function until(name, test, timeout = 30000) {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
        const result = await test()
        if (result) return result
        await delay(100)
    }
    throw Error(`timeout: ${name}`)
}
/** Like `until`, polling every millisecond: for a moment that lasts as long as a write to disk. */
async function untilFast(name, test, timeout = 30000) {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
        const result = await test()
        if (result) return result
        await delay(1)
    }
    throw Error(`timeout: ${name}`)
}

async function startCore() {
    core = launch('hub', [], { BERRY_HOME: `${home}/core`, DB_PATH: `${home}/core/db.sqlite`,
        BERRY_LISTEN_HOST: host, BERRY_LISTEN_PORT: String(hubPort), BERRY_PUBLIC_URL: base })
    await until('Core', () => fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) }).then(r => r.ok, () => false))
}
async function startAgent() {
    agent = launch('cli', ['runner', 'start-sync', '--workspace-root', work], { BERRY_HOME: agentHome, BERRY_RUNNER_SUPERVISED: '0' })
    return until('runner registered', async () => {
        const state = `${agentHome}/runner.state.json`
        if (!existsSync(state)) return
        const { startedWithMachineId: id, pid } = JSON.parse(readFileSync(state))
        if (pid !== agent.pid || !id) return
        const response = await fetch(`${base}/cli/machines/${id}`, {
            headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(2500), redirect: 'error'
        })
        if (response.status === 404) return
        assert.equal(response.status, 200)
        const { machine } = await response.json()
        if (machine?.active && machine.runnerState?.status === 'running' && machine.runnerState.pid === pid) return id
    })
}
async function client() {
    const { token: jwt } = await request('/api/auth', null, { accessToken: token }, base)
    assert(jwt)
    const child = fork(new URL('./client.mjs', import.meta.url), ['client'], {
        execArgv: [], cwd: work, env: { HOME: home, TMPDIR: env.TMPDIR, PATH: env.PATH }
    })
    children.add(child)
    child.once('exit', () => children.delete(child))
    child.send(jwt)
    const api = async (path, body) => {
        const reply = once(child, 'message', { signal: AbortSignal.timeout(27000) })
        child.send({ path, body, origin: base })
        const [{ data, error }] = await reply
        if (error) throw Error(error)
        return data
    }
    return api
}

// ---- the exercise --------------------------------------------------------------------------------------
async function run() {
    await setup()
    await startCore()
    const id = await startAgent()
    const api = await client()
    const creation = { requestId: randomUUID(), directory: work, agent: 'claude', startingMode: 'remote', model: 'sonnet' }
    const receipt = (await api(`/machines/${id}/spawn`, creation)).sessionId
    assert(receipt)
    const sid = (await api(`/machines/${id}/spawn/${creation.requestId}`)).sessionId
    assert.equal(sid, receipt)
    const messages = `/sessions/${sid}/messages`
    const prompts = []
    /** The hub shows the session as running. It does not take a prompt for one it does not. */
    const running = async () => (await api(`/sessions/${sid}`)).session.active === true
    /** Send a prompt and wait for the hub to say it has it, as a client does: once the session is running. */
    const send = async (text) => {
        await until('the hub shows the session as running', running)
        const input = { text, localId: randomUUID() }
        prompts.push(input)
        await api(messages, input)
        return input
    }
    /** Send a prompt and not wait for the hub: for when the line is about to go down. */
    const offer = (text) => {
        const input = { text, localId: randomUUID() }
        prompts.push(input)
        void api(messages, input).catch(() => undefined)
        return input
    }
    // A prompt is on a line of its own wherever it is: in what is asked of the model (Claude Code puts reminders of its
    // own around a person's words, and counts tokens in small requests that ask nothing) and on the agent's record.
    const times = (text, where) => where.split('\n').filter(line => line.trim() === text).length
    const modelRuns = text => modelRequests.reduce((count, request) => count + times(text, request.text), 0)
    const onTheRecord = text => agentRecord().reduce((count, entry) => count + times(text, entry), 0)
    const hubRowsCache = new Map()
    const readHub = async () => { for (const row of await hubRows(sid)) hubRowsCache.set(row.local_id, row) }
    /** What the three records say right now. */
    function view(label) {
        const promptOf = (row) => prompts.find(input => input.localId === row.local_id)?.text
        return `${label}
  hub: ${JSON.stringify([...hubRowsCache.values()].map(row => ({ prompt: promptOf(row), state: row.delivery_state, invoked: Boolean(row.invoked_at) })))}
  dispatch: ${JSON.stringify(prompts.map(input => ({ prompt: input.text, hop: dispatchRecord(input.localId)?.hop })))}
  model requests: ${JSON.stringify(modelRequests.map(request => ({ tools: request.tools, last: request.text.slice(-40) })))}
  agent record: ${JSON.stringify(agentRecord())}
  processes: ${JSON.stringify(tree().wrappers.map(wrapper => ({ pid: wrapper.pid, agents: wrapper.agents.length })))}`
    }
    /** The end state of a prompt, read from the three records: told once, run `runs` times, on the agent's record `entries` times. */
    function settled(input, { runs = 1, entries = 1 } = {}) {
        const row = hubRowsCache.get(input.localId)
        assert(row?.invoked_at, `${input.text}: the hub was not told the prompt was taken (${JSON.stringify(row)})`)
        assert.equal(row.delivery_state, 'invoked', `${input.text}: ${row.delivery_state}`)
        assert.equal(dispatchRecord(input.localId), null, `${input.text}: a dispatch record is left behind`)
        assert.equal(modelRuns(input.text), runs, `${input.text}: times asked of the model`)
        assert.equal(onTheRecord(input.text), entries, `${input.text}: times on the agent's record`)
    }
    /** Waits until every prompt given is settled as taken, and each is as expected in the other two records. */
    const waitSettled = (inputs, options) => {
        const list = Array.isArray(inputs) ? inputs : [inputs]
        let last = ''
        return until(`settled: ${list.map(input => input.text).join(', ')}`, async () => {
            await readHub()
            try {
                for (const input of list) settled(input, options)
                return true
            } catch (error) {
                last = view(error.message)
                return false
            }
        }, 90000).catch(error => { console.error(last); throw error })
    }
    /**
     * The process carrying the session dies as a machine would take it — the agent under it too, and the runner with
     * it — and the runner comes back. Nothing else is done: the runner says what it found gone, and the hub opens the
     * session again for the prompts that were left unsettled. `pids` are the processes to take, found beforehand when
     * the moment matters.
     */
    async function crash({ restoreLine = false, pids } = {}) {
        const before = tree()
        assert.equal(before.wrappers.length, 1, `one session wrapper expected: ${JSON.stringify(before.wrappers.map(wrapper => wrapper.command.slice(0, 120)))}`)
        const take = pids ?? [before.runner.pid, before.wrappers[0].pid, ...before.wrappers[0].agents.map(row => row.pid)]
        assert(take.length >= 3, 'the runner, the wrapper and the agent process under it')
        const exited = once(agent, 'exit')
        expectedEnd.add(agent)
        killPids(take)
        await exited
        if (restoreLine) wire.restore()
        // What was written down and what the agent had on its record the instant the processes were gone.
        const state = {
            dispatch: Object.fromEntries(prompts.map(input => [input.text, dispatchRecord(input.localId)?.hop])),
            record: agentRecord(),
            askedOfTheModel: Object.fromEntries(prompts.map(input => [input.text, modelRuns(input.text)])),
        }
        assert.equal(await startAgent(), id)
        // Nothing is asked of the hub by the exercise here: the session is watched for, and it has to come back by itself.
        await until('the hub opened the session again by itself', running, 120000)
        return state
    }
    // 1. In the open.
    const first = await send('case one: in the open')
    await waitSettled(first)
    log('PASS 1: delivered in the open — taken once, told once, nothing left to prove')

    // 2. Taken by the agent, and the process died before the hub could be told: the line went down in between. It is
    //    cut the instant the session writes the prompt down as about to go out, which is before anything it could say
    //    about it.
    const second = offer('case two: taken, and then the line went down')
    await untilFast('case two written down', () => dispatchRecord(second.localId)?.hop === 'written')
    wire.cut()
    await until('case two on the agent\'s record, and still written down', () => onTheRecord(second.text) === 1
        && dispatchRecord(second.localId)?.hop === 'written', 30000)
    await delay(500)
    const taken = await crash({ restoreLine: true })
    assert.equal(taken.dispatch[second.text], 'written', 'taken by the agent, and the hub never told')
    await waitSettled(second)
    log('PASS 2: taken by the agent, the hub never told — found on the agent\'s record by the process that came after, told, and not run again')

    // 3. Never sent: the agent was busy, the prompt was in the process\'s queue, and the process died.
    stall()
    const third = await send('case three: the long turn')
    await until('case three asked of the model', () => modelRuns(third.text) === 1, 30000)
    const fourth = await send('case four: queued behind the long turn')
    await until('case four taken in, not written down', () => dispatchRecord(fourth.localId)?.hop === 'received', 30000)
    await delay(300)
    const waiting = await crash()
    assert.equal(waiting.dispatch[fourth.text], 'received', 'queued, never written down')
    unstall()
    await waitSettled([third, fourth])
    log('PASS 3: never sent to the agent — proven by the record, sent again by the hub, run once')

    // 4. The instant a prompt was written down as about to go out: wherever the kill lands, the prompt ends up on the
    //    agent's record once and is settled once. Asked twice over, since where it lands is a matter of milliseconds.
    //    There are three places it can land:
    //      - the agent had not taken the prompt: proved absent, sent again, asked of the model once;
    //      - the agent had taken it and written it down: settled, not sent again, asked once;
    //      - the agent had asked the model but not written the prompt down yet (Claude Code flushes its record around
    //        the model's first output): nothing anywhere says it was taken, so it is sent again and asked once more. The
    //        first attempt died before it had output a word, so it left nothing behind: run once as far as anything
    //        can tell, asked twice.
    const askedTwice = []
    for (const [round, text] of ['case five', 'case six'].entries()) {
        const before = tree()
        assert.equal(before.wrappers.length, 1)
        assert(before.wrappers[0].agents.length >= 1, 'the agent process under the wrapper')
        const pids = [before.runner.pid, before.wrappers[0].pid, ...before.wrappers[0].agents.map(row => row.pid)]
        const input = offer(`${text}: written down, and the machine went dark`)
        await untilFast(`${text} written down`, () => dispatchRecord(input.localId)?.hop === 'written')
        const atDeath = await crash({ pids })
        assert.equal(atDeath.dispatch[input.text], 'written')
        const taken = atDeath.record.filter(entry => times(input.text, entry) > 0).length
        const asked = atDeath.askedOfTheModel[input.text]
        assert(taken <= 1 && asked <= 1, `case four, round ${round + 1}: taken ${taken}, asked ${asked}`)
        await waitSettled(input, { runs: taken === 1 ? asked : asked + 1 })
        if (asked === 1 && taken === 0) askedTwice.push(input.text)
        log(`PASS 4.${round + 1}: written down, and the machine went dark — ${
            taken === 1 ? 'the agent had it: settled, not sent again'
                : asked === 1 ? 'asked of the model, not yet written down: sent again, the first attempt having left nothing behind'
                    : 'the agent never got it: sent again'}; on the agent\'s record once, settled once`)
    }

    // Nothing ran twice as far as anything can tell, nothing was dropped, and nothing is left for a person to decide.
    await readHub()
    for (const input of prompts) settled(input, { runs: modelRuns(input.text) })
    log(JSON.stringify({
        prompts: prompts.length,
        askedOfTheModel: prompts.reduce((count, input) => count + modelRuns(input.text), 0),
        askedTwiceInTheCrashWindow: askedTwice.length,
        rows: [...hubRowsCache.values()].map(row => row.delivery_state),
    }))
}

try {
    await run()
    log('PASS: every prompt is on the agent\'s record once and settled once, whatever moment its process died in')
} catch (error) {
    failed = true
    throw error
} finally {
    cleanup()
    // On success the model endpoint and the line are still listening, with nothing left to wait for. A failure is left
    // to say what it was, which it cannot once the process has been told to go.
    if (!failed) process.exit(0)
}
