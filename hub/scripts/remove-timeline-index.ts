// Offline downgrade only. Do not construct a Store here: it would reinstall the index.
import { Database } from 'bun:sqlite'
import { realpathSync, statSync } from 'node:fs'
import { dropTimelineIndex } from '../src/store/timelineStamp'

const args = process.argv.slice(2)
if (args.length !== 2 || args[0] !== '--offline' || !args[1]) {
    throw new Error('Stop all Hub processes and back up the database. Usage: bun hub/scripts/remove-timeline-index.ts --offline /path/to/db')
}
const path = realpathSync(args[1])
if (!statSync(path).isFile()) throw new Error('Expected an existing SQLite file')
const db = new Database(path, { readwrite: true, create: false })
try {
    db.exec('PRAGMA busy_timeout=0')
    const schema = db.query(`SELECT name FROM sqlite_master WHERE type='table'
        AND name IN ('sessions','messages','message_epochs','timeline_stamps')`).all() as { name: string }[]
    if (schema.length !== 4) throw new Error('Expected an indexed Berry Hub database; no changes made')
    const fields = db.query('PRAGMA table_info(timeline_stamps)').all() as { name: string }[]
    if (fields.map(f => f.name).join() !== 'session_id,stamp') throw new Error('Unrecognized index layout')
    dropTimelineIndex(db)
    console.log('Removed timeline triggers and derived stamps. Start the older Hub only after the process exits.')
} finally {
    db.close()
}
