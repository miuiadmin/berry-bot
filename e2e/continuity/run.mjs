// POSIX, Node >=22.13, Bun and installed workspaces: node e2e/continuity/run.mjs
import assert from 'node:assert/strict'
import { request } from './client.mjs'
import { execFileSync, fork, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const root = resolve(import.meta.dirname, '../..')
const legacy = process.env.BERRY_CONTINUITY_BASE ? realpathSync(process.env.BERRY_CONTINUITY_BASE) : null
let useOldAgent = Boolean(legacy)
let useOldCore = false
const supervise = process.env.BERRY_CONTINUITY_SUPERVISOR === '1'
const host = '127.0.0.1'
const token = randomBytes(32).toString('hex')
const home = realpathSync(mkdtempSync('/tmp/berry-continuity-'))
const work = `${home}/work`
const bun = `${home}/bin/bun`
const adapter = `${home}/bin/claude`
const agentHome = `${home}/agent`
const children = new Set()
let core, agent, base, env


async function listen(server) {
    server.listen(0, host)
    await once(server, 'listening')
    return server.address().port
}

async function setup() {
    for (const name of ['bin', 'work', 'tmp', 'agent', 'core']) mkdirSync(`${home}/${name}`)
    // Give even detached grandchildren a run-specific executable path for cleanup.
    const runtime = execFileSync('/usr/bin/which', ['bun'], { encoding: 'utf8' }).trim()
    copyFileSync(runtime, bun)
    writeFileSync(adapter, `#!${bun}\n` + readFileSync(new URL('./adapter.mjs', import.meta.url)), { mode: 0o700 })
    writeFileSync(`${home}/events`, '')
    // The real dev-mode wrapper runs Bun with --cwd cli; refuse ambient dotenv there.
    for (const file of ['.env', '.env.local', '.env.test', '.env.test.local']) {
        for (const dir of new Set([root, legacy].filter(Boolean))) {
            assert(!existsSync(`${dir}/cli/${file}`), `use a clean checkout without cli/${file}`)
        }
    }
    const probe = createServer()
    const port = await listen(probe)
    await new Promise(resolve => probe.close(resolve))
    base = `http://${host}:${port}`
    env = {
        HOME: home, TMPDIR: `${home}/tmp`, TMP: `${home}/tmp`, TEMP: `${home}/tmp`,
        PATH: `${home}/bin:/usr/bin:/bin`, SHELL: '/bin/sh', NODE_ENV: 'test',
        BUN_CONFIG_NO_INSTALL: '1', GIT_CONFIG_NOSYSTEM: '1', BERRY_RUNNER_WATCHDOG: '0',
        CLI_API_TOKEN: token, BERRY_API_URL: base, BERRY_CLAUDE_PATH: adapter,
        BERRY_DISABLE_VERSION_HANDOFF: '1', BERRY_RUNNER_HEARTBEAT_INTERVAL: '2000', BERRY_HOSTNAME: 'continuity'
    }
}

function launch(entry, args, overrides) {
    const checkout = (entry === 'cli' ? useOldAgent : useOldCore) ? legacy : root
    const child = spawn(bun, ['--no-env-file', '--no-install', `${checkout}/${entry}/src/index.ts`, ...args], {
        cwd: work, env: { ...env, ...overrides }, stdio: ['ignore', 'ignore', 'pipe']
    })
    let diagnostics = ''
    child.stderr.on('data', data => { diagnostics = (diagnostics + data).slice(-1000) })
    children.add(child)
    child.on('exit', (code, signal) => {
        children.delete(child)
        if (!child.killed) console.error(entry, code, signal, diagnostics.replaceAll(token, '[redacted]'))
    })
    return child
}

function owned() {
    return execFileSync('/bin/ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' })
        .split('\n').flatMap(line => {
            const match = /^\s*(\d+)\s+(\S+)/.exec(line)
            return match && [bun, adapter].includes(match[2]) ? [Number(match[1])] : []
        })
}

function cleanup() {
    for (const child of children) child.kill('SIGKILL')
    for (let i = 0; i < 30; i++) {
        const pids = owned()
        if (!pids.length) break
        for (const pid of pids) {
            try { process.kill(pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
    }
    assert.deepEqual(owned(), [], 'orphaned test process')
    rmSync(home, { recursive: true, force: true })
}
process.on('exit', cleanup)
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(1))

async function until(name, test, timeout = 30000) {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
        for (const child of [core, agent]) if (child && !children.has(child)) throw Error(`unexpected exit ${child.pid}: ${name}`)
        const result = await test()
        if (result) return result
        await delay(150)
    }
    throw Error(`timeout: ${name}`)
}

async function startCore() {
    core = launch('hub', [], { BERRY_HOME: `${home}/core`, DB_PATH: `${home}/core/db.sqlite`,
        BERRY_LISTEN_HOST: host, BERRY_LISTEN_PORT: new URL(base).port, BERRY_PUBLIC_URL: base })
    await until('Core', () => fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) }).then(r => r.ok, () => false))
}

async function startAgent() {
    agent = launch('cli', ['runner', 'start-sync', '--workspace-root', work], { BERRY_HOME: agentHome, BERRY_RUNNER_SUPERVISED: supervise ? '1' : '0' })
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
    // Each client's requests are serialized; the two clients share no connection pool or state.
    const api = async (path, body, origin = base) => {
        const reply = once(child, 'message', { signal: AbortSignal.timeout(27000) })
        child.send({ path, body, origin })
        const [{ data, error }] = await reply
        if (error) throw Error(error)
        return data
    }
    api.close = async () => {
        const exited = once(child, 'exit')
        child.disconnect()
        await exited
    }
    return api
}

// Discard the upstream reply at a real HTTP boundary, never pass the ID back to the client.
async function dropAck(api, path, body) {
    let committed = false
    const proxy = createServer(async (req, res) => {
        try {
            const response = await fetch(base + req.url, { method: 'POST', headers: {
                authorization: req.headers.authorization, 'content-type': 'application/json'
            }, body: req, duplex: 'half', signal: AbortSignal.timeout(22000), redirect: 'error' })
            await response.arrayBuffer()
            committed = response.ok
        } catch { committed = false }
        res.destroy()
    })
    try {
        const port = await listen(proxy)
        await assert.rejects(api(path, body, `http://${host}:${port}`), /fetch failed/)
        assert(committed, 'upstream did not respond successfully')
    } finally { proxy.close() }
}

const events = () => readFileSync(`${home}/events`, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
async function run() {
    await setup()
    await startCore()
    const id = await startAgent()
    const machine = `/machines/${id}`
    let a = await client()
    const b = await client()
    assert.deepEqual((await a('/sessions')).sessions, [])
    assert.deepEqual((await a('/machines')).machines.map(m => m.id), [id])
    const spawn = `${machine}/spawn`
    const creation = { requestId: randomUUID(), directory: work, agent: 'claude', startingMode: 'remote', model: 'sonnet' }
    await dropAck(a, spawn, creation)
    const receipt = `${spawn}/${creation.requestId}`
    const result = await b(receipt)
    assert.equal(result.type, 'success', JSON.stringify(result))
    const sid = result.sessionId
    assert(sid)
    assert.equal((await a(spawn, creation)).sessionId, sid)
    const session = `/sessions/${sid}`
    const messages = `${session}/messages`
    const inputs = []
    async function verify() {
        for (const api of [a, b]) {
            assert.deepEqual((await api('/sessions')).sessions.map(s => s.id), [sid])
            const { session: detail } = await api(session)
            assert.equal(detail.metadata.machineId, id)
            assert.equal(detail.metadata.path, work)
            const rows = (await api(messages)).messages
            assert.deepEqual(rows.filter(row => inputs.some(i => i.localId === row.localId)).map(row => row.localId), inputs.map(i => i.localId))
            inputs.forEach(({ text }, index) => assert.equal(rows.filter(row => JSON.stringify(row).includes(`done:${index + 1}:${text}`)).length, 1))
        }
        const [start, ...executions] = events()
        assert.equal(start.type, 'start')
        assert.equal(start.cwd, work)
        assert.deepEqual(executions.map(e => e.text), inputs.map(i => i.text))
        const pids = owned()
        for (const pid of [core.pid, agent.pid, start.pid, start.parent]) assert(pids.includes(pid), `missing ${pid}: ${pids}`)
        assert.equal(pids.length, 4, `unexpected process count: ${pids}`)
    }
    async function turn(api, peer, text, lose = false) {
        const input = { text, localId: randomUUID() }
        inputs.push(input)
        if (lose) await dropAck(api, messages, input)
        else await api(messages, input)
        await until(`turn ${inputs.length}`, async () => {
            const rows = (await peer(messages)).messages
            return rows.some(r => r.localId === input.localId) && JSON.stringify(rows).includes(`done:${inputs.length}:${text}`)
        })
        await until('idle', async () => !(await peer(session)).session.thinking)
        await verify()
    }
    await turn(a, b, 'same', true)
    await a.close()
    a = await client()
    await turn(b, a, 'same')
    async function checkRecovery(since) {
        let report
        await until('live session recovery', async () => {
            report = (await b(`${machine}/recovery`)).items.find(item => item.sessionId === sid)
            return report?.status === 'recovered' && report.updatedAt >= since
        }, 60000).catch(error => { throw Error(`${error.message}: ${JSON.stringify(report)}`) })
        assert.equal(report.reason, 'live_session_verified')
        assert.equal((await a(receipt)).sessionId, sid)
        await verify()
        console.log(JSON.stringify({ sid, report, inputs: inputs.length, processes: owned().length }))
    }
    async function confirmIdle(child) {
        const { DatabaseSync } = await import('node:sqlite')
        const db = new DatabaseSync(`${home}/core/db.sqlite`, { readOnly: true })
        try {
            const row = db.prepare(`SELECT active, length(namespace)>0 AS scoped,
                json_extract(metadata,'$.machineId')=? AS bound FROM sessions WHERE id=?`).get(id, sid)
            console.log('before restart', child === core ? 'Core' : 'Agent', row)
            if (process.env.BERRY_TEST_RECOVERY_HISTORY === '1') {
                console.log('recovery history', JSON.stringify(db.prepare(`SELECT cause,status,reason,blocker,originalRun,
                    action,current,updatedAt FROM recovery_item JOIN recovery_plan USING(planId)
                    WHERE sessionId=? ORDER BY updatedAt`).all(sid)))
            }
            assert.equal(row.scoped, 1)
            assert.equal(row.bound, 1)
            const writes = db.prepare(`SELECT local_id FROM messages WHERE session_id=?
                AND local_id IS NOT NULL AND invoked_at IS NOT NULL ORDER BY seq`).all(sid)
            assert.deepEqual(writes.map(m => m.local_id), inputs.map(i => i.localId))
            // sessions.active is not durable execution evidence. Check the startup inventory instead.
            const inventory = db.prepare(`SELECT r.blocker, r.originalRun FROM recovery_active r JOIN sessions s
                ON s.id=r.sessionId AND s.namespace=r.namespace WHERE r.sessionId=? AND r.machineId=?`)
            await until('idle recovery checkpoint', () => {
                const rows = inventory.all(sid, id)
                return rows.length === 1 && rows[0].blocker === null && rows[0].originalRun === null
            })
        } finally { db.close() }
    }
    async function crash(child) {
        await confirmIdle(child)
        const since = Date.now()
        const exited = once(child, 'exit')
        child.kill('SIGKILL')
        await exited
        return since
    }
    const agentRestart = await crash(agent)
    useOldAgent = false
    assert.equal(await startAgent(), id)
    await checkRecovery(agentRestart)
    await turn(b, a, 'after-agent')
    const coreRestart = await crash(core)
    await startCore()
    await checkRecovery(coreRestart)
    await turn(a, b, 'after-core')
    if (legacy) {
        // Exercise a Core version rollback against the same SQLite files, never restore a stale snapshot.
        await crash(core)
        useOldCore = true
        await startCore()
        await until('old Core reattachment', async () => (await a(session)).session.active)
        await turn(a, b, 'after-downgrade')
        const liveCutover = process.env.BERRY_CONTINUITY_LIVE_CUTOVER === '1'
        if (liveCutover) {
            const input = { text: 'during-cutover', localId: randomUUID() }
            inputs.push(input)
            await a(messages, input)
            await until('adapter entered long-running turn', () => events().some(e => e.text === input.text))
            const { DatabaseSync } = await import('node:sqlite')
            const db = new DatabaseSync(`${home}/core/db.sqlite`, { readOnly: true })
            try {
                const ack = db.prepare('SELECT invoked_at FROM messages WHERE session_id=? AND local_id=?')
                const live = db.prepare('SELECT started_at FROM session_turns WHERE session_id=? AND ended_at IS NULL')
                await until('durable consumption and open turn before maintenance', () =>
                    !!ack.get(sid, input.localId)?.invoked_at && !!live.get(sid))
                assert.equal(events().filter(e => e.text === input.text).length, 1)
            } finally { db.close() }
        }
        // The legacy Core has no checkpoint protocol, so its live session is proven by the paired clients.
        const exited = once(core, 'exit')
        core.kill(liveCutover ? 'SIGTERM' : 'SIGKILL')
        await exited
        useOldCore = false
        await startCore()
        await until('new Core reattachment', async () => (await b(session)).session.active)
        assert.equal((await a(receipt)).sessionId, sid)
        if (liveCutover) {
            const held = inputs.at(-1)
            assert.equal(events().filter(e => e.text === held.text).length, 1)
            assert(!(JSON.stringify(await b(messages))).includes(`done:${inputs.length}:${held.text}`))
            writeFileSync(`${home}/resume-turn`, 'release')
            await until('live turn completes on new Core', async () =>
                JSON.stringify(await b(messages)).includes(`done:${inputs.length}:${held.text}`))
            await verify()
            console.log('PASS: running turn survived graceful Core replacement without replay')
        }
        await turn(b, a, 'after-upgrade')
    }
    if (supervise) {
        // A visible answer may precede the final idle receipt. Maintenance must not
        // reinterpret an in-flight task as an automatically recoverable idle session.
        await confirmIdle(agent)
        const exited = once(agent, 'exit', { signal: AbortSignal.timeout(15_000) })
        const since = Date.now()
        const result = await b(`${machine}/restart-runner`, {})
        assert(result.message, 'missing restart acknowledgement')
        const [code, signal] = await exited
        assert.equal(signal, null)
        assert.equal(code, 75, 'the supervisor needs an explicit restart exit')
        assert(!existsSync(`${agentHome}/runner.state.json.stopped`), 'restart became a manual stop')
        assert.equal(await startAgent(), id)
        await checkRecovery(since)
        await turn(b, a, 'after-supervised-restart')
    }
    await Promise.all([a.close(), b.close()])
    console.log(`PASS: ${inputs.length} turns, one wrapper, one adapter; both clients closed`)
}
try {
    await run()
} finally {
    process.off('exit', cleanup)
    cleanup()
}