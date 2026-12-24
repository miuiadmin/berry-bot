// POSIX, Node >=22.13, Bun and installed workspaces, and a `pi` binary (1.8.0 is what this was measured on) on the PATH:
//
//     node e2e/continuity/pi-steer.mjs
//
// What becomes of a message sent to Pi while a turn is running — with the real hub, the real runner, both from source,
// and the real Pi binary (answering a model API that is faked here, so nothing leaves the machine and nothing is spent).
//
// A steer is the one delivery that lives in the agent's memory before it is anywhere else. Measured on pi 1.8.0: Pi
// answers `queued`, keeps the message in memory, and at the next turn boundary writes it into its session and asks the
// model with it. If the turn is stopped first, nothing runs it until some later prompt, and a process that ends first
// loses it. Until 2026-12-24 Berry Bot told the hub "taken" at the `queued` answer, so that message showed as delivered
// and never ran.
//
// Each case is checked against the three records — what the process wrote down before sending (`DispatchJournal`), Pi's
// own session file (`deliveryEvidence.ts`), the hub's row — and against what the model was asked:
//
//   1. a prompt in the open: counted taken when Pi writes it, run once, told once, nothing left to prove;
//   2. a steer into a running turn: not told while Pi only holds it; told when Pi writes it; run once;
//   3. the turn is stopped while Pi holds a steer: Pi is asked for it, it goes back to the queue, and is sent as a
//      prompt of its own — run once, where before it was never run;
//   4. the process dies while Pi holds a steer: the hub opens the session again by itself, the process that comes
//      after reads Pi's session file — the steer is not on it, so it never began — and runs it once;
//   5. the model fails while Pi holds a steer: Pi goes on from the error and writes the steer in at once — told, run once.
//
// Nothing is done by hand anywhere.

import assert from 'node:assert/strict'
import { request } from './client.mjs'
import { execFileSync, fork, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect, createServer as createTcpServer } from 'node:net'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const piBinary = process.env.BERRY_E2E_PI ?? execFileSync('/usr/bin/which', ['pi'], { encoding: 'utf8' }).trim()
const nodeBinary = execFileSync('/usr/bin/which', ['node'], { encoding: 'utf8' }).trim()
const root = resolve(import.meta.dirname, '../..')
const host = '127.0.0.1'
const token = randomBytes(32).toString('hex')
const home = realpathSync(mkdtempSync('/tmp/berry-pi-steer-'))
const work = `${home}/work`
const bun = `${home}/bin/bun`
const agentHome = `${home}/agent`
const sessions = `${home}/pi-sessions`
const children = new Set()
let core, agent, base, env, hubPort, port
/** Processes this exercise means to end, whose going is not news. */
const expectedEnd = new Set()
const log = (...parts) => console.log(...parts)

async function listen(server) {
    server.listen(0, host)
    await once(server, 'listening')
    return server.address().port
}

// ---- the model API, faked: an OpenAI-compatible chat endpoint that answers at once -------------------------
/** The next request is held until released (`hold.release`), or answered with an error (`hold.reject`). */
const hold = { armed: false, release: null, reject: false }
const modelRequests = [] // { users }: the text of every user message of each request
function modelApi() {
    const server = createServer(async (req, res) => {
        if (req.method !== 'POST') { res.writeHead(404); return void res.end() }
        let body = ''
        for await (const chunk of req) body += chunk
        let parsed = {}
        try { parsed = JSON.parse(body) } catch { /* answered like a message anyway */ }
        const text = content => typeof content === 'string' ? content : Array.isArray(content) ? content.filter(part => part.type === 'text').map(part => part.text).join('\n') : ''
        modelRequests.push({ at: Date.now(), users: (parsed.messages ?? []).filter(message => message.role === 'user').map(message => text(message.content)) })
        res.on('error', () => undefined)
        if (hold.armed) {
            hold.armed = false
            const reject = hold.reject
            hold.reject = false
            // Whoever asked may stop waiting (a turn aborted): the hold ends with its connection.
            await new Promise(done => {
                hold.release = done
                res.on('close', done)
            })
            hold.release = null
            if (res.destroyed) return
            if (reject) {
                res.writeHead(400, { 'content-type': 'application/json' })
                return void res.end(JSON.stringify({ error: { message: 'invalid request: not retryable', type: 'invalid_request_error', code: 'bad' } }))
            }
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        const chunk = delta => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: parsed.model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
        res.write(chunk({ role: 'assistant', content: '' }))
        res.write(chunk({ content: 'ok' }))
        res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: parsed.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
    })
    return listen(server)
}
/** The line between the session's machine and the hub: everything is forwarded through it, and it can be cut. */
function line(hubPort) {
    const server = createTcpServer()
    const connections = new Set()
    server.on('connection', client => {
        const hub = connect(hubPort, host)
        const pair = [client, hub]
        connections.add(pair)
        const down = () => { connections.delete(pair); client.destroy(); hub.destroy() }
        client.on('error', down)
        hub.on('error', down)
        client.on('close', down)
        hub.on('close', down)
        client.pipe(hub).pipe(client)
    })
    return { listen: () => listen(server) }
}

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
/** The user messages on Pi's own record (its session files), in the order Pi wrote them. */
function agentRecord() {
    const texts = []
    if (!existsSync(sessions)) return texts
    const walk = dir => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, entry.name)
            if (entry.isDirectory()) { walk(path); continue }
            if (!entry.name.endsWith('.jsonl')) continue
            for (const line of readFileSync(path, 'utf8').split('\n')) {
                try {
                    const row = JSON.parse(line)
                    if (row.type === 'message' && row.message?.role === 'user') {
                        texts.push(row.message.content.filter(part => part.type === 'text').map(part => part.text).join('\n'))
                    }
                } catch { /* a torn last line */ }
            }
        }
    }
    walk(sessions)
    // Pi opens a session with an empty system turn and resumes from the file: order across files is the files' own.
    return texts.filter(text => text.trim() !== '')
}
async function readHubDatabase(sid, sql) {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(`${home}/core/db.sqlite`, { readOnly: true })
    try {
        return db.prepare(sql).all(sid)
    } finally { db.close() }
}
const hubRows = sid => readHubDatabase(sid, 'SELECT local_id, invoked_at, delivery_state FROM messages WHERE session_id=? AND local_id IS NOT NULL ORDER BY seq')

// ---- the processes -------------------------------------------------------------------------------------
async function setup() {
    for (const name of ['bin', 'work', 'tmp', 'agent', 'core', 'pi-agent']) mkdirSync(`${home}/${name}`)
    const runtime = execFileSync('/usr/bin/which', ['bun'], { encoding: 'utf8' }).trim()
    writeFileSync(bun, readFileSync(runtime), { mode: 0o700 })
    // The runner looks `pi` up on the PATH, and `pi` is a node script: both are put on the PATH of this run alone.
    symlinkSync(nodeBinary, `${home}/bin/node`)
    writeFileSync(`${home}/bin/pi`, `#!/bin/sh\nexec ${JSON.stringify(piBinary)} "$@"\n`, { mode: 0o700 })
    for (const file of ['.env', '.env.local', '.env.test', '.env.test.local']) assert(!existsSync(`${root}/cli/${file}`), `use a clean checkout without cli/${file}`)
    port = await modelApi()
    // Pi's own configuration: one provider, the model API faked above, and nothing it would ask anyone else for.
    writeFileSync(`${home}/pi-agent/models.json`, JSON.stringify({
        providers: {
            fake: {
                baseUrl: `http://${host}:${port}/v1`, apiKey: 'not-a-real-key', api: 'openai-completions',
                models: [{ id: 'fake-model', name: 'fake', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 8192 }],
            },
        },
    }))
    writeFileSync(`${home}/pi-agent/settings.json`, JSON.stringify({ defaultProvider: 'fake', defaultModel: 'fake-model' }))
    const probe = createServer()
    hubPort = await listen(probe)
    await new Promise(done => probe.close(done))
    const wire = line(hubPort)
    base = `http://${host}:${await wire.listen()}`
    env = {
        HOME: home, TMPDIR: `${home}/tmp`, TMP: `${home}/tmp`, TEMP: `${home}/tmp`,
        PATH: `${home}/bin:/usr/bin:/bin`, SHELL: '/bin/sh', LANG: 'en_US.UTF-8', NODE_ENV: 'test',
        BUN_CONFIG_NO_INSTALL: '1', GIT_CONFIG_NOSYSTEM: '1', BERRY_RUNNER_WATCHDOG: '0',
        CLI_API_TOKEN: token, BERRY_API_URL: base, BERRY_HOSTNAME: 'pi-steer',
        BERRY_DISABLE_VERSION_HANDOFF: '1', BERRY_RUNNER_HEARTBEAT_INTERVAL: '2000',
        // Pi keeps its configuration and its sessions in this run's directory, and asks no one else for anything.
        PI_CODING_AGENT_DIR: `${home}/pi-agent`, PI_CODING_AGENT_SESSION_DIR: sessions, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1',
    }
}
function launch(entry, args, overrides) {
    const child = spawn(bun, ['--no-env-file', '--no-install', `${root}/${entry}/src/index.ts`, ...args], {
        cwd: work, env: { ...env, ...overrides }, stdio: ['ignore', 'ignore', 'pipe']
    })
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
    const wrappers = own.filter(row => row !== runner
        && (row.command.includes('--berry-session-id') || row.command.includes('--existing-session-id')))
    const under = pid => rows.filter(row => row.ppid === pid)
    return {
        runner,
        wrappers: wrappers.map(wrapper => ({ ...wrapper, agents: under(wrapper.pid) })),
        all: [...own, ...wrappers.flatMap(wrapper => under(wrapper.pid))],
    }
}
function killPids(pids) {
    for (const pid of pids) { try { process.kill(pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error } }
}
let failed = false
function cleanup() {
    for (const child of children) child.kill('SIGKILL')
    // Everything started for this run, and anything whose command names the run's directory.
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
    const creation = { requestId: randomUUID(), directory: work, agent: 'pi', startingMode: 'remote', model: 'fake-model' }
    const receipt = (await api(`/machines/${id}/spawn`, creation)).sessionId
    assert(receipt)
    const sid = (await api(`/machines/${id}/spawn/${creation.requestId}`)).sessionId
    assert.equal(sid, receipt)
    const messages = `/sessions/${sid}/messages`
    const inputs = []
    /** Send a message and wait for the hub to say it has it, as a client does: once the session is running. */
    const send = async text => {
        await until('the hub shows the session as running', async () => (await api(`/sessions/${sid}`)).session.active === true)
        const input = { text, localId: randomUUID() }
        inputs.push(input)
        await api(messages, input)
        return input
    }
    /** A steer, as a person makes one: the message waits in the queue while Pi is busy, and is steered into the turn. */
    const steer = async text => {
        const input = await send(text)
        const result = await api(`/sessions/${sid}/messages/${input.localId}/steer`, {})
        assert.equal(result.status, 'steered', `steer ${text}: ${JSON.stringify(result)}`)
        return input
    }
    /** The model is asked for the turn of `text` and holds its answer: the turn runs until it is released, stopped, or — with `refuse` — answered with an error. */
    const longTurn = async (text, { refuse = false } = {}) => {
        hold.armed = true
        hold.reject = refuse
        const input = await send(text)
        await until(`${text}: asked of the model`, () => askedOfTheModel(text) === 1)
        return input
    }
    // Pi keeps a prompt as it was sent, so a prompt is on a line of its own wherever it is: in what is asked of the
    // model (Pi sends the whole conversation; the last user message is the one being answered) and on its session file.
    const askedOfTheModel = text => modelRequests.filter(request => request.users.at(-1) === text).length
    const onTheRecord = text => agentRecord().filter(entry => entry === text).length
    const rows = new Map()
    const readHub = async () => { for (const row of await hubRows(sid)) rows.set(row.local_id, row) }
    const textOf = localId => inputs.find(input => input.localId === localId)?.text
    function view(label) {
        return `${label}
  hub: ${JSON.stringify([...rows.values()].map(row => ({ prompt: textOf(row.local_id), state: row.delivery_state, invoked: Boolean(row.invoked_at) })))}
  dispatch: ${JSON.stringify(inputs.map(input => ({ prompt: input.text, hop: dispatchRecord(input.localId)?.hop })))}
  model was asked for: ${JSON.stringify(modelRequests.map(request => request.users.at(-1)))}
  Pi's record: ${JSON.stringify(agentRecord())}
  processes: ${JSON.stringify(tree().wrappers.map(wrapper => ({ pid: wrapper.pid, agents: wrapper.agents.length })))}`
    }
    /** The end state of a message, read from the three records: told once, asked of the model `asked` times, on Pi's record `entries` times. */
    function settled(input, { asked = 1, entries = 1 } = {}) {
        const row = rows.get(input.localId)
        assert(row?.invoked_at, `${input.text}: the hub was not told it was taken (${JSON.stringify(row)})`)
        assert.equal(row.delivery_state, 'invoked', `${input.text}: ${row.delivery_state}`)
        assert.equal(dispatchRecord(input.localId), null, `${input.text}: a dispatch record is left behind`)
        assert.equal(askedOfTheModel(input.text), asked, `${input.text}: times asked of the model`)
        assert.equal(onTheRecord(input.text), entries, `${input.text}: times on Pi's record`)
    }
    const waitSettled = (list, options) => {
        list = Array.isArray(list) ? list : [list]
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
        }, 120000).catch(error => { console.error(last); throw error })
    }
    /** Read the three records now, and keep what they say while a moment lasts. */
    async function watch(input, milliseconds, that) {
        const deadline = Date.now() + milliseconds
        while (Date.now() < deadline) {
            await readHub()
            that(rows.get(input.localId), dispatchRecord(input.localId))
            await delay(100)
        }
    }
    /**
     * The process carrying the session dies as a machine would take it — Pi under it too, and the runner with it — and the
     * runner comes back. Nothing else is done: the runner says what it found gone, and the hub opens the session again for
     * the message that was left unsettled.
     */
    async function crash() {
        const before = tree()
        assert.equal(before.wrappers.length, 1, `one session wrapper expected: ${JSON.stringify(before.wrappers.map(wrapper => wrapper.command.slice(0, 120)))}`)
        const pids = [before.runner.pid, before.wrappers[0].pid, ...before.wrappers[0].agents.map(row => row.pid)]
        assert(pids.length >= 3, 'the runner, the wrapper and the agent process under it')
        const exited = once(agent, 'exit')
        expectedEnd.add(agent)
        killPids(pids)
        await exited
        const state = { record: agentRecord() }
        assert.equal(await startAgent(), id)
        // Nothing is asked of the hub by the exercise here: the session is watched for, and it has to come back by itself.
        await until('the hub opened the session again by itself', async () => (await api(`/sessions/${sid}`)).session.active === true, 120000)
        return state
    }

    // 1. In the open.
    const first = await send('case one: in the open')
    await waitSettled(first)
    log('PASS 1: delivered in the open — counted taken as Pi wrote it, asked once, told once, nothing left to prove')

    // 2. A steer into a running turn.
    await longTurn('case two: the long turn')
    const steered = await steer('case two: steered into it')
    await until('the steer written down', () => dispatchRecord(steered.localId)?.hop === 'written')
    // Pi holds it in memory, and has said so. The hub is not told it was taken — not now, and not while the turn runs.
    await watch(steered, 2_000, (row, record) => {
        assert.equal(record?.hop, 'written', 'the steer is written down as about to go out')
        assert(row && row.invoked_at === null && row.delivery_state === 'queued', `the hub must not be told yet: ${JSON.stringify(row)}`)
    })
    assert.equal(onTheRecord(steered.text), 0, 'not on Pi\'s record while it is only queued')
    hold.release?.()
    await waitSettled([first, steered])
    assert.deepEqual(agentRecord().slice(1, 3), ['case two: the long turn', steered.text], 'the steer is written in after the prompt of the turn')
    log('PASS 2: steered into the running turn — not told while Pi only held it, told when Pi wrote it into its session, asked once')

    // 3. The turn is stopped while Pi holds a steer.
    await longTurn('case three: another long turn')
    const stopped = await steer('case three: steered, and then the turn was stopped')
    await until('the steer written down', () => dispatchRecord(stopped.localId)?.hop === 'written')
    await api(`/sessions/${sid}/abort`, {})
    hold.release?.()
    // Pi keeps the steer in memory, the turn is over, nothing would run it. It is asked back and sent as a prompt of its own.
    await waitSettled([first, steered, stopped])
    assert.deepEqual(agentRecord().slice(3, 5), ['case three: another long turn', stopped.text], 'after the stopped turn, as a message of its own')
    log('PASS 3: the turn stopped while Pi held the steer — asked back from Pi, sent as a prompt of its own, asked once (before: shown as delivered, never run)')

    // 4. The process dies while Pi holds a steer.
    await longTurn('case four: the turn the machine went dark in')
    const lost = await steer('case four: steered, and the machine went dark')
    await until('the steer written down', () => dispatchRecord(lost.localId)?.hop === 'written')
    const atDeath = await crash()
    assert.equal(atDeath.record.filter(entry => entry === lost.text).length, 0, 'Pi never wrote it: it was in memory only')
    // The process that comes after is handed the message, asks Pi's own session — it is not there, so it never began —
    // and runs it once. Nothing is left for a person to decide.
    await waitSettled([first, steered, stopped, lost])
    log('PASS 4: the process died while Pi held the steer — the hub opened the session again by itself, Pi\'s session file said it never began, it was run once')

    // 5. The model fails while Pi holds a steer.
    await longTurn('case five: the turn the model refused', { refuse: true })
    const carried = await steer('case five: steered, and the model refused the turn')
    await until('the steer written down', () => dispatchRecord(carried.localId)?.hop === 'written')
    hold.release?.()
    await waitSettled([first, steered, stopped, lost, carried])
    assert.equal(onTheRecord(carried.text), 1, 'Pi went on from the error and wrote the steer in')
    log('PASS 5: the model refused the turn while Pi held the steer — Pi went on from the error and wrote it in; told, asked once')

    // Nothing ran twice as far as anything can tell, nothing was dropped, and nothing is left for a person to decide.
    await readHub()
    for (const input of inputs) settled(input)
    log(JSON.stringify({
        messages: inputs.length,
        steers: [steered, stopped, lost, carried].length,
        askedOfTheModel: inputs.reduce((count, input) => count + askedOfTheModel(input.text), 0),
        rows: [...rows.values()].map(row => row.delivery_state),
    }))
}

try {
    await run()
    log('PASS: every message is on Pi\'s record once and settled once — a steer told only as Pi wrote it, and never lost to a stopped turn or a dead process')
} catch (error) {
    failed = true
    throw error
} finally {
    cleanup()
    if (!failed) process.exit(0)
}
