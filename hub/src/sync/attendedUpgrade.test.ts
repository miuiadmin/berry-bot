import { describe, expect, it } from 'bun:test'
import { AttendedUpgradeReporter, attendedUpgradeNotice, attendedUpgradeNotices } from './attendedUpgrade'

/**
 * A device whose Agent predates `upgrade-runner` cannot be upgraded over the wire, and it cannot know that: the release
 * it should run lives on the hub's side. Every reader used to treat that as a filter (skip, 409, hidden button), so the
 * device was invisible and the one command that fixes it existed only as prose inside an error nobody asked for.
 */
const machine = (over: Partial<{ id: string; version: string | null; capabilities: string[] | null; displayName: string | null; host: string | null }> = {}) => ({
    id: over.id ?? 'm1',
    active: true,
    metadata: {
        happyCliVersion: over.version === undefined ? '0.1.9' : over.version,
        capabilities: over.capabilities === undefined ? ['workspace-file-access'] : over.capabilities,
        displayName: over.displayName ?? null,
        host: over.host ?? 'host.local',
    },
})

describe('attended upgrade notices', () => {
    it('names a behind device that cannot take an OTA, with the release this hub runs', () => {
        expect(attendedUpgradeNotice(machine(), '0.2.8')).toEqual({
            machineId: 'm1',
            fromVersion: '0.1.9',
            targetVersion: '0.2.8',
            reason: 'no-upgrade-runner',
            command: 'berry-bot runner upgrade --version 0.2.8',
        })
    })

    it('says nothing about a device the loop can upgrade', () => {
        expect(attendedUpgradeNotice(machine({ capabilities: ['upgrade-runner'] }), '0.2.8')).toBeNull()
    })

    it('says nothing about a device that is already current, or ahead of this hub', () => {
        expect(attendedUpgradeNotice(machine({ version: '0.2.8' }), '0.2.8')).toBeNull()
        expect(attendedUpgradeNotice(machine({ version: '0.2.10' }), '0.2.8')).toBeNull()
    })

    it('says nothing about a device with no capabilities at all when it is current', () => {
        expect(attendedUpgradeNotice(machine({ version: '0.2.8', capabilities: null }), '0.2.8')).toBeNull()
    })

    it('keeps an unreadable version visible rather than pretending it is current', () => {
        expect(attendedUpgradeNotice(machine({ version: null }), '0.2.8')?.fromVersion).toBeNull()
    })

    it('drops devices it has nothing to say about from a list', () => {
        const notices = attendedUpgradeNotices([
            machine({ id: 'old' }),
            machine({ id: 'current', version: '0.2.8' }),
            machine({ id: 'capable', version: '0.1.9', capabilities: ['upgrade-runner'] }),
        ], '0.2.8')
        expect(notices.map((notice) => notice.machineId)).toEqual(['old'])
    })
})

describe('naming a device once', () => {
    const notice = (machineId: string, targetVersion = '0.2.8') => ({
        machineId,
        fromVersion: '0.1.9',
        targetVersion,
        reason: 'no-upgrade-runner' as const,
        command: `berry-bot runner upgrade --version ${targetVersion}`,
    })

    it('logs the sentence once per device and release', () => {
        const reporter = new AttendedUpgradeReporter()
        expect(reporter.take(notice('m1'))).toContain('needs one attended upgrade')
        expect(reporter.take(notice('m1'))).toBeNull()
        // A new release is a new sentence: the old one named a version the operator can no longer install.
        expect(reporter.take(notice('m1', '0.2.9'))).toContain('0.2.9')
    })

    it('names a device again after it stops needing the sentence and falls behind once more', () => {
        const reporter = new AttendedUpgradeReporter()
        expect(reporter.take(notice('m1'))).not.toBeNull()
        reporter.forget('m1')
        expect(reporter.take(notice('m1'))).not.toBeNull()
        // Forgetting one device leaves another's record alone.
        expect(reporter.take(notice('m2'))).not.toBeNull()
        reporter.forget('m1')
        expect(reporter.take(notice('m2'))).toBeNull()
    })
})
