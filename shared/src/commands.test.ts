import { describe, expect, it } from 'bun:test'
import { CommandReceiptSchema, SessionCommandSchema } from './commands'

const command = { contract: 1, commandId: 'first-command-0001', kind: 'send', payload: { text: 'hello' } }
const receipt = { contract: 1, commandId: command.commandId, kind: 'send', state: 'completed', sessionId: 's', result: { ok: true } }
describe('session command contract', () => {
    it('rejects ambiguous payloads and preserves queue, model, and schedule guards', () => {
        expect(SessionCommandSchema.parse(command)).toEqual(command)
        for (const change of [{ contract: 2 }, { commandId: '../invalid' }, { userId: 2 }, { kind: 'raw' },
            { payload: { text: '' } }, { payload: { text: 'a', sentFrom: 'system' } }, { payload: { text: 'a', scheduledAt: 1 } },
            { kind: 'retry', payload: { messageId: 'm', automatic: true } }, { kind: 'model', payload: { model: ' ' } }
        ]) expect(SessionCommandSchema.safeParse({ ...command, ...change }).success).toBe(false)
        expect(SessionCommandSchema.safeParse({ ...command, payload: { text: 'a', deliveryMode: 'queue', localId: 'q' } }).success).toBe(true)
        expect(SessionCommandSchema.safeParse({ ...command, kind: 'model', payload: { model: null, effort: null } }).success).toBe(true)
    })
    it('validates result by operation without dropping the legacy unconfirmed flag', () => {
        expect(CommandReceiptSchema.parse(receipt)).toEqual(receipt)
        const cancel = { ...receipt, kind: 'cancel', result: { status: 'cancelled', localId: 'a', unconfirmed: true } }
        expect(CommandReceiptSchema.parse(cancel)).toEqual(cancel)
        for (const change of [{ kind: 'retry' }, { state: 'failed' }, { state: 'sent' }, { result: { ok: false } },
            { result: { ok: true, cancelledBeforeArrival: 'true' } }]) {
            expect(CommandReceiptSchema.safeParse({ ...receipt, ...change }).success).toBe(false)
        }
    })
})
