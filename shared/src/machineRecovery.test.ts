import { expect, test } from 'bun:test'
import { MachineRecoveryResponseSchema } from './apiTypes'

test('recovery reports expose only the public projection and never accept missing inventory as empty', () => {
    const item = { sessionId: 'session', status: 'waiting', reason: 'device_offline', attempts: 1,
        nextCheckAt: null, updatedAt: 1234 }
    expect(MachineRecoveryResponseSchema.parse({ items: [{ ...item, actionId: 'internal', identity: 'private' }] })).toEqual({ items: [item] })
    expect(MachineRecoveryResponseSchema.safeParse({}).success).toBeFalse()
    expect(MachineRecoveryResponseSchema.safeParse({ items: [{ ...item, status: 'finished' }] }).success).toBeFalse()
    expect(MachineRecoveryResponseSchema.safeParse({ items: [{ ...item, attempts: -1 }] }).success).toBeFalse()
})
