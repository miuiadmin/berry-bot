import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const median = a => {
    const sorted = [...a].sort((x,y) => x-y)
    const mid = Math.floor(a.length / 2)
    return (sorted[mid] + sorted[a.length - 1 - mid]) / 2
}
function trend(samples, key) {
    const series = samples.map(s => s[key])
    const result = { first: series[0], last: series.at(-1), peak: Math.max(...series) }
    if (samples.length < 12) return result
    // Discard cold start; compare medians rather than treating a single GC as growth.
    const stable = samples.slice(Math.ceil(samples.length / 5))
    const width = Math.max(3, Math.floor(stable.length / 3))
    const early = stable.slice(0, width), late = stable.slice(-width)
    const delta = median(late.map(s => s[key])) - median(early.map(s => s[key]))
    const span = median(late.map(s => s.elapsedMs)) - median(early.map(s => s.elapsedMs))
    return { ...result, medianDeltaKiB: delta, KiBPerHour: span >= 600000 ? Math.round(delta * 3600000 / span) : null }
}
export function analyze(state, rows, ageMs, config = {}) {
    const samples = rows.filter(row => row.done !== undefined)
    const last = samples.at(-1)
    const summary = rows.find(r => r.memory)
    const staleMs = config.staleMs ?? 600000
    let previous = 0, elapsed = -1
    for (const sample of samples) {
        for (const key of ['rounds','done','elapsedMs','pssKiB','javaKiB','nativeKiB','backgroundCycles','routeChanges']) {
            assert(Number.isSafeInteger(sample[key]) && sample[key] >= 0, `invalid ${key}`)
        }
        assert(sample.done > previous && sample.done <= last.rounds && sample.rounds === last.rounds && sample.pssKiB > 0)
        assert(sample.elapsedMs >= elapsed)
        previous = sample.done; elapsed = sample.elapsedMs
    }
    const report = { state, done: last?.done ?? 0, rounds: last?.rounds ?? config.rounds, samples: samples.length,
        elapsedMs: last?.elapsedMs, sampleAgeSec: Math.floor(ageMs / 1000), backgroundCycles: last?.backgroundCycles,
        routeChanges: last?.routeChanges, memoryKiB: last && Object.fromEntries(['pssKiB','javaKiB','nativeKiB'].map(k => [k, trend(samples,k)])) }
    if (config.apkSha256 || config.testApkSha256) {
        for (const field of ['apkSha256', 'testApkSha256']) {
            assert.match(config[field], /^[a-f0-9]{64}$/)
            report[field] = config[field]
        }
    }
    if (state.startsWith('failed')) return { ...report, state: 'failed', reason: state }
    if (state !== 'passed') {
        assert(['starting','running'].includes(state))
        return { ...report, state: ageMs > staleMs ? 'stalled' : state }
    }
    assert(summary && last && last.done === last.rounds && summary.rounds === last.done, 'incomplete final sample')
    const n = last.done
    assert.deepEqual(samples.map(s => s.done), Array.from({length:n}, (_, i) => i+1).filter(i => i === 1 || i === n || i%10 === 0))
    assert(rows.at(-1)?.status === 'passed' && rows.at(-1).cleanup === true, 'missing cleanup marker')
    for (const k of ['stored','writes','lostAcksRecovered','interruptedReadsRecovered','conflicts']) assert.equal(summary[k], n, k)
    assert.equal(summary.replayed, 2*n)
    assert.equal(summary.withdrawalAndRegrant, true)
    assert.equal(last.routeChanges, 2*last.backgroundCycles)
    if (config.rounds) {
        assert.equal(n, config.rounds)
        assert.equal(last.backgroundCycles, Math.floor(n/config.cycleEvery))
        assert(last.elapsedMs >= (n-1)*config.interval + last.backgroundCycles*config.dwell, 'shortened run')
    }
    if (config.rounds) assert.equal(summary.lifecycleDiscoveries, last.backgroundCycles + 1)
    const restart = rows.find(row => row.processDeath === true)
    if (config.processDeath || restart) {
        if (config.offlineRestart) assert.equal(restart?.offlineRestart, true)
        const gap = restart?.offlineRestart ? ['GET receipt 503'] : []
        assert.deepEqual(restart?.coldCalls, ['POST commands 200', ...gap, 'GET receipt 200', 'GET messages 200'])
        if (restart.offlineRestart) report.offlineRestart = 'passed'
        assert.equal(restart.storedAfterRestart, 1)
        assert.equal(restart.commandsRevoked, true)
        report.processDeath = 'passed'
    }
    assert.equal(summary.requests, 8*n+8+last.backgroundCycles+(summary.lifecycleDiscoveries ?? 0))
    assert.equal(rows.filter(r => r.memory).length, 1, 'duplicate summary')
    assert.equal(rows.filter(r => r.processDeath === true).length, restart ? 1 : 0, 'duplicate restart evidence')
    if (config.apkSha256) {
        assert.equal(summary.apkSha256, config.apkSha256, 'app APK changed during setup')
        assert.equal(summary.testApkSha256, config.testApkSha256, 'test APK changed during setup')
    }
    return { ...report, requests: summary.requests, recovered: summary.lostAcksRecovered, writes: summary.writes,
        replayed: summary.replayed, p95Ms: summary.fixtureHandlerP95Ms }
}
if (import.meta.main) {
    try {
        const root = process.argv[2]
        assert(root, 'Usage: bun scripts/soak-report.mjs <run-directory>')
        const status = join(root, 'status'), samples = join(root, 'samples.jsonl'), config = join(root, 'config.json')
        const state = readFileSync(status,'utf8').trim()
        const raw = existsSync(samples) ? readFileSync(samples,'utf8') : ''
        const age = Date.now() - Math.max(statSync(status).mtimeMs, existsSync(samples) ? statSync(samples).mtimeMs : 0)
        const lines = raw.split('\n')
        if (!['passed','failed'].includes(state)) lines.pop()
        const answer = analyze(state, lines.filter(Boolean).map(JSON.parse), age, existsSync(config) ? JSON.parse(readFileSync(config,'utf8')) : {})
        console.log(JSON.stringify(answer))
        process.exitCode = ({passed:0,failed:1,starting:2,running:2,stalled:3})[answer.state]
    } catch (e) { console.error(JSON.stringify({state:'invalid',reason:e.message})); process.exitCode = 1 }
}
