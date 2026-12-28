import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@/types/api'
import { buildSessionSearchScoreIndex, sessionMatchesQuery } from './sessionListSearch'

// K1-2: the same cases `berry-protocol::session_search` runs in Rust.
const goldenPath = [
    resolve(process.cwd(), '../rust/schema/session-search-golden.json'),
    resolve(process.cwd(), 'rust/schema/session-search-golden.json')
].find((candidate) => existsSync(candidate))
if (!goldenPath) throw new Error('session-search-golden.json not found')
const golden = JSON.parse(readFileSync(goldenPath, 'utf8')) as {
    cases: Array<{
        name: string
        query: string
        rows: Array<{ id: string; title: string; worktreeLabel: string; summary: string; flavor: string; machine: string; paths: string[] }>
        expected: { matchedIds: string[]; scores: Array<{ id: string; score: number }> }
    }>
}

function toSummary(row: {
    id: string
    title: string
    worktreeLabel: string
    summary: string
    flavor: string
    machine: string
    paths: string[]
}): SessionSummary {
    const meta: Record<string, unknown> = { name: row.title }
    if (row.paths[0]) meta.path = row.paths[0]
    if (row.paths[1] || row.paths[2]) {
        meta.worktree = {
            name: row.worktreeLabel,
            ...(row.paths[1] ? { basePath: row.paths[1] } : {}),
            ...(row.paths[2] ? { worktreePath: row.paths[2] } : {})
        }
    } else if (row.worktreeLabel) {
        meta.worktree = { name: row.worktreeLabel }
    }
    if (row.summary) meta.summary = { text: row.summary }
    if (row.flavor) meta.flavor = row.flavor
    if (row.machine) meta.machineId = row.machine
    return { id: row.id, metadata: meta } as unknown as SessionSummary
}

describe('session search golden (Rust ↔ TS)', () => {
    it('runs every golden case', () => {
        for (const c of golden.cases) {
            const sessions = c.rows.map(toSummary)
            const index = buildSessionSearchScoreIndex(sessions, c.query, (id) => id ?? '')
            expect([...index.matchedIds], `${c.name}: matched ids`).toEqual(c.expected.matchedIds)
            const scores = c.expected.scores.map((entry) => [entry.id, entry.score])
            expect([...index.scores.entries()], `${c.name}: scores`).toEqual(scores)
            if (c.query.trim()) {
                for (const [i, session] of sessions.entries()) {
                    const expectedMatch = c.expected.matchedIds.includes(session.id)
                    expect(sessionMatchesQuery(session, c.query, c.rows[i]!.machine), `${c.name}: matches ${session.id}`)
                        .toBe(expectedMatch)
                }
            }
        }
    })
})
