import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@/types/api'
import { groupSessionsByDirectory } from '@/components/SessionList'

// K1-2: the same cases `berry-protocol::session_list` runs in Rust.
const goldenPath = [
    resolve(process.cwd(), '../rust/schema/session-groups-golden.json'),
    resolve(process.cwd(), 'rust/schema/session-groups-golden.json')
].find((candidate) => existsSync(candidate))
if (!goldenPath) throw new Error('session-groups-golden.json not found')
const golden = JSON.parse(readFileSync(goldenPath, 'utf8')) as {
    cases: Array<{
        name: string
        order: { sort: 'created' | 'last-message'; activeFirst: boolean }
        archiving: string[]
        reopening: string[]
        rows: Array<{
            id: string
            path: string
            machineId: string | null
            active: boolean
            pinned: boolean
            archived: boolean
            createdAt: number
            lastUserMessageAt: number | null
            activeAt: number | null
            updatedAt: number | null
        }>
        expected: Array<{
            key: string
            directory: string
            machineId: string | null
            sessionIds: string[]
            latestOrderAt: number
            hasActiveSession: boolean
            hasPinnedSession: boolean
            archivedOnly: boolean
        }>
    }>
}

function toSummary(row: {
    id: string
    path: string
    machineId: string | null
    active: boolean
    pinned: boolean
    archived: boolean
    createdAt: number
    lastUserMessageAt: number | null
    activeAt: number | null
    updatedAt: number | null
}): SessionSummary {
    const meta: Record<string, unknown> = {}
    if (row.path !== 'Other') meta.path = row.path
    if (row.machineId !== null) meta.machineId = row.machineId
    if (row.archived) meta.lifecycleState = 'archived'
    return {
        id: row.id,
        active: row.active,
        pinned: row.pinned,
        createdAt: row.createdAt,
        lastUserMessageAt: row.lastUserMessageAt,
        activeAt: row.activeAt,
        updatedAt: row.updatedAt ?? 0,
        metadata: meta
    } as unknown as SessionSummary
}

describe('session groups golden (Rust ↔ TS)', () => {
    it('runs every golden case', () => {
        for (const c of golden.cases) {
            const sessions = c.rows.map(toSummary)
            const groups = groupSessionsByDirectory(sessions, c.order, {
                archiving: new Set(c.archiving),
                reopening: new Set(c.reopening)
            })
            const actual = groups.map((g) => ({
                key: g.key,
                directory: g.directory,
                machineId: g.machineId,
                sessionIds: g.sessions.map((s) => s.id),
                latestOrderAt: g.latestOrderAt,
                hasActiveSession: g.hasActiveSession,
                hasPinnedSession: g.hasPinnedSession,
                archivedOnly: g.archivedOnly
            }))
            expect(actual, c.name).toEqual(c.expected)
        }
    })
})
