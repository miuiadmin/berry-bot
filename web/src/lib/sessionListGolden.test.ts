import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@/types/api'
import {
    bucketRunningSessions,
    deduplicateSessionsByAgentId,
    filterSessionsForListStatus,
    filterWorkingSessionsOnly,
    getSessionDedupKey,
    isSidebarEmptySessionStub,
    prepareSidebarSessions,
    shouldShowSessionInSidebar
} from '@/components/SessionList'

// K1-2: the same cases `berry-protocol::session_list` runs in Rust.
const goldenPath = [
    resolve(process.cwd(), '../rust/schema/session-list-golden.json'),
    resolve(process.cwd(), 'rust/schema/session-list-golden.json')
].find((candidate) => existsSync(candidate))
if (!goldenPath) throw new Error('session-list-golden.json not found')
const golden = JSON.parse(readFileSync(goldenPath, 'utf8')) as { cases: Array<Record<string, any>> }

const row = (raw: unknown) => raw as unknown as SessionSummary
const rows = (c: Record<string, any>) => (c.sessions as unknown[]).map(row)
const ids = (list: SessionSummary[]) => list.map((session) => session.id)

describe('session list golden (Rust ↔ TS)', () => {
    it('runs every golden case', () => {
        for (const c of golden.cases) {
            const selected = c.selected as string | undefined
            switch (c.kind) {
                case 'dedup_key':
                    expect(getSessionDedupKey(row(c.session)) ?? null, c.name).toBe(c.expected)
                    break
                case 'dedupe':
                    expect(ids(deduplicateSessionsByAgentId(rows(c), selected)), c.name).toEqual(c.expected)
                    break
                case 'stub':
                    expect(isSidebarEmptySessionStub(row(c.session)), c.name).toBe(c.expected)
                    break
                case 'show':
                    expect(shouldShowSessionInSidebar(row(c.session), selected), c.name).toBe(c.expected)
                    break
                case 'prepare':
                    expect(ids(prepareSidebarSessions(rows(c), selected)), c.name).toEqual(c.expected)
                    break
                case 'status_filter':
                    expect(ids(filterSessionsForListStatus(rows(c), c.status, selected)), c.name).toEqual(c.expected)
                    break
                case 'working_filter':
                    expect(ids(filterWorkingSessionsOnly(rows(c), selected)), c.name).toEqual(c.expected)
                    break
                case 'running_buckets': {
                    const buckets = bucketRunningSessions(rows(c), c.mode, undefined, c.now)
                    expect(ids(buckets.jobs), `${c.name}: jobs`).toEqual(c.expected.jobs)
                    expect(ids(buckets.working), `${c.name}: working`).toEqual(c.expected.working)
                    expect(ids(buckets.pending), `${c.name}: pending`).toEqual(c.expected.pending)
                    break
                }
                default:
                    throw new Error(`unknown golden kind ${String(c.kind)}`)
            }
        }
    })
})
