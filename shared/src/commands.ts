import { z } from 'zod'
import { SendMessageRequestSchema, SessionModelRequestSchema } from './apiTypes'
import {
    CancelMessageResponseSchema, DecryptedMessageSchema,
    DeliverQueuedMessageNowResponseSchema, SteerQueuedMessageResponseSchema
} from './schemas'

export const CommandIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/)
const header = { contract: z.literal(1), commandId: CommandIdSchema }
const target = z.strictObject({ messageId: z.string().min(1).max(1024) })
const send = SendMessageRequestSchema.strict().refine(p => !!p.text || !!p.attachments?.length)
export const SessionCommandSchema = z.discriminatedUnion('kind', [
    z.strictObject({ ...header, kind: z.literal('send'), payload: send }),
    z.strictObject({ ...header, kind: z.literal('cancel'), payload: target.extend({ automatic: z.literal(true).optional() }) }),
    z.strictObject({ ...header, kind: z.literal('retry'), payload: target }),
    z.strictObject({ ...header, kind: z.literal('steer'), payload: target }),
    z.strictObject({ ...header, kind: z.literal('deliver-now'), payload: target }),
    z.strictObject({ ...header, kind: z.literal('model'), payload: SessionModelRequestSchema.strict() })
])
export type SessionCommand = z.infer<typeof SessionCommandSchema>

const results = {
    send: z.object({ ok: z.literal(true), cancelledBeforeArrival: z.literal(true).optional() }),
    cancel: CancelMessageResponseSchema,
    retry: z.discriminatedUnion('status', [
        z.object({ status: z.enum(['retried', 'retry-unavailable']), localId: z.string() }),
        z.object({ status: z.literal('already-queued'), localId: z.string().nullable() }),
        z.object({ status: z.literal('invoked'), message: DecryptedMessageSchema }),
        z.object({ status: z.literal('not-found') })
    ]),
    steer: SteerQueuedMessageResponseSchema,
    'deliver-now': DeliverQueuedMessageNowResponseSchema,
    model: z.object({ ok: z.literal(true) })
} satisfies Record<SessionCommand['kind'], z.ZodType>
const receipt = {
    ...header, sessionId: z.string().min(1),
    kind: z.enum(['send', 'cancel', 'retry', 'steer', 'deliver-now', 'model'])
}
const body = z.record(z.string(), z.unknown())
// Preserve all original response fields including unconfirmed, even when the older
// result schema does not name them. Completed means dispatched, not consumed.
export const CommandReceiptSchema = z.discriminatedUnion('state', [
    z.object({ ...receipt, state: z.literal('completed'), result: body }),
    z.object({ ...receipt, state: z.literal('failed'), status: z.number().int().min(400).max(599), error: body }),
    z.object({ ...receipt, state: z.literal('pending') }),
    z.object({ ...receipt, state: z.literal('unknown') })
]).refine(r => r.state !== 'completed' || results[r.kind].safeParse(r.result).success)
export type CommandReceipt = z.infer<typeof CommandReceiptSchema>
