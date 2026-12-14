/** Real process race. Only the child holding the key exits abnormally; the
 * parent waits for every worker and removes the disposable WAL database. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store, PENDING_UNKNOWN_MS } from '../src/store'

const key = { namespace: 'test', userId: 1, sessionId: 's', commandId: 'crash-command-0001' }
process.env.BERRY_COMMAND_LEDGER = '1'
if (process.argv[2] === '--worker') {
    // The parent sends the ephemeral database path over stdin rather than accepting a DB argument.
    const store = new Store(await Bun.stdin.text())
    try {
        const claim = store.commandLedger.claim(key, 'send', 'fingerprint')
        if (claim.type === 'claimed') {
            store.messages.syncNativeQueuedMessage('s', 'q', 'dispatched')
            // After dispatch, before finish: no finally, no orderly WAL close.
            process.kill(process.pid, 'SIGKILL')
        }
        assert.equal(claim.type, 'existing')
    } finally {
        store.close()
    }
} else {
    const home = mkdtempSync(join(tmpdir(), 'berry-crash-'))
    try {
        const path = join(home, 'test.db')
        const store = new Store(path)
        store.sessions.getOrCreateSession('s', { path: home }, null, 'test', undefined, undefined, undefined, 's')
        store.close()
        const workers = Array.from({ length: 6 }, () => Bun.spawn([process.execPath, import.meta.path, '--worker'], {
            stdin: new Blob([path]), stdout: 'ignore', stderr: 'inherit'
        }))
        await Promise.all(workers.map(t => t.exited))
        const crashes = workers.filter(t => t.signalCode === 'SIGKILL').length
        const existing = workers.filter(t => t.exitCode === 0).length
        assert.equal(crashes, 1)
        assert.equal(existing, 5)
        const restarted = new Store(path)
        try {
            const rows = restarted.messages.getAllMessages('s').length
            const late = restarted.commandLedger.claim(key, 'send', 'fingerprint', Date.now() + PENDING_UNKNOWN_MS + 1)
            assert.equal(rows, 1)
            assert.equal(late.type, 'existing')
            assert.equal(late.entry.state, 'unknown')
            console.log(JSON.stringify({ crashes, existing, rows, afterRestart: late.entry.state }))
        } finally {
            restarted.close()
        }
    } finally {
        rmSync(home, { recursive: true, force: true })
    }
}
