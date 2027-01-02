#!/usr/bin/env node
// W0-05 / W2-03 / W3-02 entry bundle ceiling: main entry raw JS <= 350 KiB, vendor-voice absent.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const dist = join(process.cwd(), 'dist')
const html = readFileSync(join(dist, 'index.html'), 'utf8')
const match = html.match(/\/assets\/index-[A-Za-z0-9_-]+\.js/)
if (!match) {
    console.error('bundle gate: could not find main index-*.js in dist/index.html')
    process.exit(1)
}
const entry = join(dist, match[0].replace(/^\//, ''))
const bytes = statSync(entry).size
const limit = 350 * 1024
const name = entry.slice(dist.length + 1)
console.log(`entry ${name}: ${bytes} bytes (${(bytes / 1024).toFixed(2)} KiB), limit ${limit} bytes`)
if (bytes > limit) {
    console.error(`bundle gate: entry ${name} exceeds ${limit} bytes`)
    process.exit(1)
}
const assets = readdirSync(join(dist, 'assets'))
const voice = assets.filter((file) => file.startsWith('vendor-voice-'))
if (voice.length > 0) {
    console.error(`bundle gate: vendor-voice chunk must be 0 KB / absent, found ${voice.join(', ')}`)
    process.exit(1)
}
