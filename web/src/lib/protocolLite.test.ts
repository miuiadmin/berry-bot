import { describe, expect, it } from 'vitest'
import { DEFAULT_PR_CHIP_DISPLAY as SHARED_PR_CHIP, EMPTY_READ_STATE as SHARED_EMPTY_READ_STATE } from '@berry/protocol'
import { MESSAGES_PAGE_MAX as SHARED_MESSAGES_PAGE_MAX } from '@berry/protocol/apiTypes'
import {
    CURRENT_MACHINE_CAPABILITIES,
    isMachineCapabilitySkewed as sharedIsMachineCapabilitySkewed,
} from '@berry/protocol/runnerCapabilities'
import {
    TELEMETRY_KINDS,
    TELEMETRY_MAX_EVENTS_PER_BATCH as SHARED_MAX_EVENTS,
    TELEMETRY_SELF_HEADER as SHARED_SELF_HEADER,
    TELEMETRY_TRACE_HEADER as SHARED_TRACE_HEADER,
    normalizeApiPath as sharedNormalizeApiPath,
    sanitizeTelemetryText as sharedSanitizeTelemetryText,
    telemetryFingerprint as sharedTelemetryFingerprint,
} from '@berry/protocol/telemetry'
import {
    DEFAULT_PR_CHIP_DISPLAY,
    EMPTY_READ_STATE,
    MESSAGES_PAGE_MAX,
    isMachineCapabilitySkewed,
    parseAttachedJob,
    parseMachinePatch,
    parseSessionPatch,
} from './protocolLite'
import {
    TELEMETRY_KIND_META,
    TELEMETRY_MAX_EVENTS_PER_BATCH,
    TELEMETRY_SELF_HEADER,
    TELEMETRY_TRACE_HEADER,
    normalizeApiPath,
    sanitizeTelemetryText,
    telemetryFingerprint,
} from './telemetry/protocol'

describe('protocolLite parity with @berry/protocol', () => {
    it('matches shared protocol constants', () => {
        expect(MESSAGES_PAGE_MAX).toBe(SHARED_MESSAGES_PAGE_MAX)
        expect(EMPTY_READ_STATE).toEqual(SHARED_EMPTY_READ_STATE)
        expect(DEFAULT_PR_CHIP_DISPLAY).toEqual(SHARED_PR_CHIP)
        expect(isMachineCapabilitySkewed(CURRENT_MACHINE_CAPABILITIES)).toBe(sharedIsMachineCapabilitySkewed(CURRENT_MACHINE_CAPABILITIES))
        expect(isMachineCapabilitySkewed([])).toBe(sharedIsMachineCapabilitySkewed([]))
    })

    it('matches @berry/protocol/telemetry constants, helpers, and kind registry', () => {
        expect(TELEMETRY_MAX_EVENTS_PER_BATCH).toBe(SHARED_MAX_EVENTS)
        expect(TELEMETRY_SELF_HEADER).toBe(SHARED_SELF_HEADER)
        expect(TELEMETRY_TRACE_HEADER).toBe(SHARED_TRACE_HEADER)
        expect(normalizeApiPath('GET', '/api/sessions/12345678-1234-1234-1234-1234567890ab/messages?token=secret'))
            .toBe(sharedNormalizeApiPath('GET', '/api/sessions/12345678-1234-1234-1234-1234567890ab/messages?token=secret'))
        expect(sanitizeTelemetryText('Bearer abcdef123456 ?token=xyz'))
            .toBe(sharedSanitizeTelemetryText('Bearer abcdef123456 ?token=xyz'))
        expect(telemetryFingerprint('TypeError', 'at foo.ts:1'))
            .toBe(sharedTelemetryFingerprint('TypeError', 'at foo.ts:1'))

        const sharedMeta = Object.fromEntries(
            Object.entries(TELEMETRY_KINDS).map(([k, v]) => [k, { domain: v.domain, minLevel: v.minLevel }])
        )
        expect(TELEMETRY_KIND_META).toEqual(sharedMeta)
    })

    it('validates SessionPatch, MachinePatch, and AttachedJob strictly', () => {
        expect(parseSessionPatch({})).toBeNull()
        expect(parseSessionPatch({ unknownField: 1 })).toBeNull()
        expect(parseSessionPatch({ thinking: true, updatedAt: 10 })).toEqual({ thinking: true, updatedAt: 10 })

        expect(parseMachinePatch({})).toBeNull()
        expect(parseMachinePatch({ active: true, extra: 1 })).toBeNull()
        expect(parseMachinePatch({ active: false, activeAt: 100 })).toEqual({ active: false, activeAt: 100 })

        expect(parseAttachedJob({
            key: 'job-1',
            label: 'Index repo',
            status: 'running',
            heartbeatAt: 100,
            startedAt: 50,
            updatedAt: 100,
        })).not.toBeNull()
        expect(parseAttachedJob({ key: '', label: 'x', status: 'running', heartbeatAt: 1, startedAt: 1, updatedAt: 1 })).toBeNull()
    })
})
