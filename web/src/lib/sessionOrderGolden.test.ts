import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
    compareSessionSummaries,
    compareSessionsByCreatedAtDesc,
    getCreatedAtOrderKey
} from '@berry/protocol'
import type { SessionSummary } from '@/types/api'
import { createSessionComparator, getSessionSortKey, getStoppedSessionTime } from './sessionListOrder'

// K1-1: the same cases `berry-protocol::session_order` runs in Rust. Both
// sides sort with their own implementation and must produce the same rows.
const goldenPath = [
    resolve(process.cwd(), '../rust/schema/session-order-golden.json'),
    resolve(process.cwd(), 'rust/schema/session-order-golden.json')
].find((candidate) => existsSync(candidate))
if (!goldenPath) throw new Error('session-order-golden.json not found')
const golden = JSON.parse(readFileSync(goldenPath, 'utf8')) as { cases: Array<Record<string, any>> }

const ids = (sessions: Array<Record<string, any>>, compare: (a: any, b: any) => number) =>
    [...sessions].sort(compare).map((session) => session.id as string)

describe('session order golden (Rust ↔ TS)', () => {
    it('runs every golden case', () => {
        for (const c of golden.cases) {
            switch (c.kind) {
                case 'sort_key':
                    expect(getSessionSortKey(c.session as SessionSummary, c.sort), c.name).toBe(c.expected)
                    break
                case 'created_at_order_key':
                    expect(getCreatedAtOrderKey(c.session), c.name).toBe(c.expected)
                    break
                case 'stopped_time':
                    expect(getStoppedSessionTime(c.session), c.name).toBe(c.expected)
                    break
                case 'summary_order':
                    expect(ids(c.sessions, compareSessionSummaries), c.name).toEqual(c.expected)
                    break
                case 'created_desc_order':
                    expect(ids(c.sessions, compareSessionsByCreatedAtDesc), c.name).toEqual(c.expected)
                    break
                case 'row_order':
                    expect(
                        ids(c.sessions, createSessionComparator({ sort: c.sort, activeFirst: c.activeFirst })),
                        c.name
                    ).toEqual(c.expected)
                    break
                default:
                    throw new Error(`unknown golden kind ${String(c.kind)}`)
            }
        }
    })
})
