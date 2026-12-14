import { describe, expect, it } from 'vitest'
import { buildChildExitNotices } from './childExitNotice'

describe('buildChildExitNotices', () => {
    it('requires unambiguous ownership and a definite nonzero exit', () => {
        const owner = { pid: 42, confirmedSessionId: 's', processStartMarker: 'g' }
        const options = { intentional: false, exitCode: 1, time: 123 }
        expect(buildChildExitNotices(owner, options)[0]).toMatchObject({ exitKind: 'unexpected_exit', time: 123 })
        for (const patch of [
            { processStartMarker: ' ' }, { processStartMarker: undefined }, { requestedSessionId: 'other' },
            { tracked: { sharedSessions: {} } },
            { tracked: { happySessionMetadataFromLocalWebhook: { hostStartMarker: 'different' } } }
        ]) {
            expect(buildChildExitNotices({ ...owner, ...patch }, options)[0]).not.toHaveProperty('exitKind')
        }
        for (const exitCode of [0, undefined, null, NaN]) {
            expect(buildChildExitNotices(owner, { ...options, exitCode })[0]).not.toHaveProperty('exitKind')
        }
    })

    it('reports every Berry Bot root owned by one runner child exactly once', () => {
        const notices = buildChildExitNotices({
            pid: 4321,
            processStartMarker: 'Mon Jan  1 00:00:00 2024',
            tracked: {
                requestedHappySessionId: 'requested',
                happySessionId: 'happy',
                sharedSessions: {
                    happy: {},
                    sibling: {}
                }
            },
            requestedSessionId: 'requested',
            confirmedSessionId: 'happy',
            existingSessionId: 'sibling'
        }, {
            time: 1_700_000_000_000,
            intentional: false
        })

        expect(notices.map((notice) => notice.sid).sort()).toEqual([
            'happy',
            'requested',
            'sibling'
        ])
        expect(notices.every((notice) => notice.pid === 4321)).toBe(true)
        expect(notices.every((notice) => notice.processStartMarker === 'Mon Jan  1 00:00:00 2024')).toBe(true)
    })

    it('falls back to the generation reported by the session webhook', () => {
        const notices = buildChildExitNotices({
            pid: 7,
            tracked: {
                sharedSessions: {},
                happySessionMetadataFromLocalWebhook: {
                    hostStartMarker: 'webhook-marker'
                }
            },
            confirmedSessionId: 'confirmed'
        }, { time: 1, intentional: false })

        expect(notices).toEqual([{
            sid: 'confirmed',
            pid: 7,
            processStartMarker: 'webhook-marker'
        }])
    })

    it('does not report an intentional runner stop as an unexpected exit', () => {
        expect(buildChildExitNotices({
            pid: 9,
            processStartMarker: 'marker',
            tracked: { happySessionId: 'archived' },
            confirmedSessionId: 'archived'
        }, { time: 1, intentional: true })).toEqual([])
    })

    it('returns no notice when the child never reported a Berry Bot session', () => {
        expect(buildChildExitNotices({
            pid: 10,
            processStartMarker: 'marker',
            tracked: { sharedSessions: {} }
        }, { time: 2, intentional: false })).toEqual([])
    })
})
