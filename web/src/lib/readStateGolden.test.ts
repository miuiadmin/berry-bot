import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SessionReadState } from '@berry/protocol'
import {
    ackReadState,
    effectiveReadState,
    mergeReadState,
    readIntentAfterConflict,
    rebaseQueuedReadIntent
} from './readStateRules'

// The same cases `berry_protocol::read_state` runs in Rust. Both sides run
// their own implementation over one fixture and must agree.
const goldenPath = [
    resolve(process.cwd(), '../rust/schema/read-state-golden.json'),
    resolve(process.cwd(), 'rust/schema/read-state-golden.json')
].find((candidate) => existsSync(candidate))
if (!goldenPath) throw new Error('read-state-golden.json not found')
const golden = JSON.parse(readFileSync(goldenPath, 'utf8')) as { cases: Array<Record<string, any>> }

const state = (raw: Record<string, any>): SessionReadState => raw as unknown as SessionReadState
const intent = (raw: Record<string, any>) => ({
    type: raw.type as 'read' | 'unread',
    readRevision: raw.readRevision as number,
    expectedVersion: raw.expectedVersion as number
})

describe('read-state golden (Rust ↔ TS)', () => {
    it('runs every golden case', () => {
        for (const c of golden.cases) {
            switch (c.kind) {
                case 'merge': {
                    const got = mergeReadState(c.current ? state(c.current) : undefined, state(c.incoming))
                    expect(got, c.name).toEqual(c.expected)
                    break
                }
                case 'effective': {
                    const got = effectiveReadState(state(c.server), c.pending ? intent(c.pending) : null)
                    expect(got, c.name).toEqual(c.expected)
                    break
                }
                case 'rebase': {
                    const got = rebaseQueuedReadIntent(intent(c.queued), intent(c.inFlight), state(c.response))
                    expect(got, c.name).toEqual(c.expected)
                    break
                }
                case 'conflict': {
                    const got = readIntentAfterConflict(
                        intent(c.rejected),
                        state(c.authoritative),
                        c.restore ? intent(c.restore) : null,
                        c.attempts
                    )
                    if (c.expected.action === 'retry') {
                        expect(got, c.name).not.toBeNull()
                        expect(got!.intent, c.name).toEqual(c.expected.intent)
                        expect(got!.attempts ?? null, `${c.name}: attempts`).toBe(c.expected.attempts ?? null)
                    } else {
                        expect(got, c.name).toBeNull()
                    }
                    break
                }
                case 'ack': {
                    const got = ackReadState(state(c.current), c.readRevision, c.expectedVersion ?? null)
                    expect(got.state, c.name).toEqual(c.expected.state)
                    expect(got.changed, `${c.name}: changed`).toBe(c.expected.changed)
                    break
                }
                default:
                    throw new Error(`unknown golden kind ${String(c.kind)}`)
            }
        }
    })
})
