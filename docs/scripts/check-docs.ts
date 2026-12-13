#!/usr/bin/env bun
/**
 * Keeps sentences of an earlier design out of the docs.
 *
 *   bun docs/scripts/check-docs.ts        (or, from docs/: bun run docs:check)
 *
 * Exits 1 when one of the phrases below is found in a Markdown file under
 * docs/, printing the file, the line and the line itself; exits 0 when none
 * is. The phrases are how the model catalog was described while the hub kept
 * every gateway's key itself — the opposite of what it does now, a key stays
 * on the machine that owns it — and the settings page that was removed. The
 * docs are not covered by any test suite, so this is what keeps them from
 * drifting back.
 *
 * Add a phrase here when a design is given up, not when a wording changes:
 * a phrase on this list must be false from now on, whoever writes.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const DOCS = join(import.meta.dir, '..')
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'cache', 'public'])

const STALE_PHRASES: readonly string[] = [
    // The catalog held a key per gateway and agent, and the hub showed and handed them out.
    'Holds keys',
    'stored on the hub',
    'address and key',
    'last four characters',
    'key per agent',
    // Switching the catalog off did cut the sessions that used another machine's gateway.
    'running sessions are not touched',
    // The page that pushed one agent configuration to every machine is gone.
    'Models → Advanced',
    'Agent model configuration (advanced)',
    'agent-model-configuration-advanced',
    // The launch plan reached the wrapper in its environment until 2026-12-06; it reaches it on standard input now.
    'handed over in its environment',
    'in its environment and dropped',
    'dropped from there as soon as it is read',
    // A gateway on a loopback address is for the other machines too, through the machine that reported it (the owner's ruling of 2026-12-05).
    'offered to no other',
    'not for other machines',
]

function markdownFiles(dir: string): string[] {
    const out: string[] = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
            if (!SKIPPED_DIRS.has(entry.name)) out.push(...markdownFiles(full))
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
            out.push(full)
        }
    }
    return out.sort()
}

const files = markdownFiles(DOCS)
if (files.length === 0) {
    console.error(`no Markdown files under ${DOCS}`)
    process.exit(2)
}

let hits = 0
for (const file of files) {
    const lines = readFileSync(file, 'utf8').split('\n')
    lines.forEach((line, index) => {
        for (const phrase of STALE_PHRASES) {
            if (line.includes(phrase)) {
                hits += 1
                console.log(`${relative(DOCS, file)}:${index + 1}: ${phrase}  —  ${line.trim().slice(0, 160)}`)
            }
        }
    })
}

if (hits > 0) {
    console.log(`\n${hits} stale phrase(s) in ${files.length} Markdown files: the docs say something that is no longer so.`)
    process.exit(1)
}
console.log(`ok: none of the ${STALE_PHRASES.length} stale phrases in ${files.length} Markdown files`)
