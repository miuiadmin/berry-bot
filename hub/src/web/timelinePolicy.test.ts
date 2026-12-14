import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
    changeCheckEnabled, isTimelineQueryRequest, previewBatchEnabled, timelineCapabilities,
    timelinePatchEnabled, timelineRangeEnabled, timelineReadEnabled, timelineIndexEnabled, timelineRecoveryEnabled
} from './timelinePolicy'

// Isolate both spellings of every flag in Bun's shared process.
const FLAG_NAMES = ['TIMELINE_READ', 'TIMELINE_PATCH', 'TIMELINE_RANGE', 'CHANGE_CHECK', 'PREVIEW_BATCH', 'COMMAND_LEDGER', 'SESSION_COMMANDS', 'PREVIEW_PLANNER', 'AGENT_DIRECTORY', 'TIMELINE_INDEX', 'TIMELINE_RECOVERY']
    .flatMap(key => [`BERRY_${key}`, `HAPI_${key}`])

let saved: Record<string, string | undefined> = {}

beforeEach(() => {
    saved = {}
    for (const name of FLAG_NAMES) {
        saved[name] = process.env[name]
        delete process.env[name]
    }
})

afterEach(() => {
    for (const name of FLAG_NAMES) {
        if (saved[name] === undefined) delete process.env[name]
        else process.env[name] = saved[name]
    }
})

describe('timelineReadEnabled', () => {
    it('is off by default (unset)', () => {
        expect(timelineReadEnabled()).toBe(false)
    })

    it('opens on exactly BERRY_TIMELINE_READ=1 — nothing else', () => {
        for (const value of ['0', 'true', 'yes', '1 ', ' 1', 'on', '']) {
            process.env.BERRY_TIMELINE_READ = value
            expect(timelineReadEnabled()).toBe(false)
        }
        process.env.BERRY_TIMELINE_READ = '1'
        expect(timelineReadEnabled()).toBe(true)
    })

    it('opens on the legacy HAPI_TIMELINE_READ spelling too (readHubEnv fallback)', () => {
        process.env.HAPI_TIMELINE_READ = '1'
        expect(timelineReadEnabled()).toBe(true)
        process.env.HAPI_TIMELINE_READ = '0'
        expect(timelineReadEnabled()).toBe(false)
    })

    it('BERRY_ wins when both spellings are set', () => {
        process.env.BERRY_TIMELINE_READ = '0'
        process.env.HAPI_TIMELINE_READ = '1'
        expect(timelineReadEnabled()).toBe(false)
    })
})

describe('timelinePatchEnabled', () => {
    it('is false while the read surface is closed, whatever PATCH says', () => {
        process.env.BERRY_TIMELINE_PATCH = '1'
        expect(timelinePatchEnabled()).toBe(false)
        process.env.BERRY_TIMELINE_PATCH = '0'
        expect(timelinePatchEnabled()).toBe(false)
    })

    it('is on when the surface is open and PATCH is unset or not 0', () => {
        process.env.BERRY_TIMELINE_READ = '1'
        expect(timelinePatchEnabled()).toBe(true)
        process.env.BERRY_TIMELINE_PATCH = '1'
        expect(timelinePatchEnabled()).toBe(true)
    })

    it('BERRY_TIMELINE_PATCH=0 is the whole-page-only switch', () => {
        process.env.BERRY_TIMELINE_READ = '1'
        process.env.BERRY_TIMELINE_PATCH = '0'
        expect(timelinePatchEnabled()).toBe(false)
    })

    it('the legacy HAPI_TIMELINE_PATCH=0 spelling restricts too, and BERRY_ wins', () => {
        process.env.BERRY_TIMELINE_READ = '1'
        process.env.HAPI_TIMELINE_PATCH = '0'
        expect(timelinePatchEnabled()).toBe(false)
        process.env.BERRY_TIMELINE_PATCH = '1'
        expect(timelinePatchEnabled()).toBe(true)
    })
})

describe('timelineCapabilities', () => {
    it('only accepts exact opt-ins, independently of patch mode', () => {
        expect(timelineCapabilities()).toEqual({})
        process.env.BERRY_TIMELINE_READ = '1'
        process.env.BERRY_TIMELINE_PATCH = '0'
        for (const value of ['0', 'true', '1 ', '']) {
            process.env.BERRY_TIMELINE_RANGE = value
            process.env.BERRY_CHANGE_CHECK = value
            process.env.BERRY_PREVIEW_BATCH = value
            expect(timelineCapabilities()).toEqual({ timelineRead: 1 })
        }
        process.env.BERRY_CHANGE_CHECK = '1'
        expect(changeCheckEnabled()).toBe(true)
        expect(timelineCapabilities()).toEqual({ timelineRead: 1, changeCheck: 1 })
    })

    it('only changeCheck depends on timelineRead', () => {
        process.env.BERRY_CHANGE_CHECK = '1'
        expect(changeCheckEnabled()).toBe(false)
        process.env.BERRY_TIMELINE_RANGE = '1'
        expect(timelineRangeEnabled()).toBe(true)
        expect(timelineCapabilities()).toEqual({ timelineRange: 1 })
        process.env.BERRY_TIMELINE_RANGE = '0'
        process.env.BERRY_PREVIEW_BATCH = '1'
        expect(previewBatchEnabled()).toBe(true)
        expect(timelineCapabilities()).toEqual({ previewBatch: 1 })
    })
})

describe('isTimelineQueryRequest', () => {
    it('matches only POST /api/sessions/:id/timeline/query', () => {
        expect(isTimelineQueryRequest('POST', '/api/sessions/sess-1/timeline/query')).toBe(true)
        expect(isTimelineQueryRequest('GET', '/api/sessions/sess-1/timeline/query')).toBe(false)
        expect(isTimelineQueryRequest('PUT', '/api/sessions/sess-1/timeline/query')).toBe(false)
        expect(isTimelineQueryRequest('PATCH', '/api/sessions/sess-1/timeline/query')).toBe(false)
    })

    it('does not match neighbours, longer tails or the shape without an id', () => {
        expect(isTimelineQueryRequest('POST', '/api/sessions/sess-1/messages')).toBe(false)
        expect(isTimelineQueryRequest('POST', '/api/sessions/sess-1/timeline/query/extra')).toBe(false)
        expect(isTimelineQueryRequest('POST', '/api/sessions/sess-1/timeline/queryx')).toBe(false)
        expect(isTimelineQueryRequest('POST', '/api/sessions/timeline/query')).toBe(false)
        expect(isTimelineQueryRequest('POST', '/api/sessions/sess-1/timeline')).toBe(false)
        expect(isTimelineQueryRequest('POST', '/cli/sessions/sess-1/timeline/query')).toBe(false)
    })

    it('matches any single-segment id, percent-encoded or not — the same segment Hono :id matches', () => {
        expect(isTimelineQueryRequest('POST', '/api/sessions/uuid-4f2e/timeline/query')).toBe(true)
        expect(isTimelineQueryRequest('POST', '/api/sessions/a%2Fb/timeline/query')).toBe(true)
        expect(isTimelineQueryRequest('POST', '/api/sessions/a/b/timeline/query')).toBe(false)
    })
})

it('sends recovery hints only when reads, indexing and the heartbeat rollout agree', () => {
    expect(timelineRecoveryEnabled()).toBe(false)
    process.env.BERRY_TIMELINE_RECOVERY = '1'
    expect(timelineRecoveryEnabled()).toBe(false)
    process.env.BERRY_TIMELINE_READ = '1'
    expect(timelineRecoveryEnabled()).toBe(true)
    process.env.BERRY_TIMELINE_INDEX = '0'
    expect(timelineRecoveryEnabled()).toBe(false)
    expect(timelineReadEnabled()).toBe(true)
    expect(timelineIndexEnabled()).toBe(false)
    process.env.BERRY_TIMELINE_INDEX = '1'
    process.env.BERRY_TIMELINE_RECOVERY = 'true'
    expect(timelineRecoveryEnabled()).toBe(false)
})

it('requires a writable ledger for command capability; preview planning remains internal', () => {
    process.env.BERRY_PREVIEW_PLANNER = '1'
    process.env.BERRY_SESSION_COMMANDS = 'true'
    expect(timelineCapabilities()).toEqual({})
    process.env.BERRY_SESSION_COMMANDS = '1'
    expect(timelineCapabilities()).toEqual({ sessionCommands: 1 })
    process.env.BERRY_COMMAND_LEDGER = '0'
    expect(timelineCapabilities()).toEqual({})
})
