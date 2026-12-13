// Not a test: another process that holds the write lock of a database for a while, as a maintenance job does.
//   bun lockHolder.fixture.ts <db path> <ms>
import { Database } from 'bun:sqlite'
const [, , dbPath, msArg] = process.argv
const ms = Number(msArg)
if (!dbPath || !Number.isFinite(ms) || ms < 0 || ms > 60_000) process.exit(3)
const db = new Database(dbPath)
db.exec('PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS lock_holder (x INTEGER)')
db.exec('BEGIN IMMEDIATE')
db.exec('INSERT INTO lock_holder (x) VALUES (1)')
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
db.exec('COMMIT')
db.close()
