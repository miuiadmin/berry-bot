import { z } from 'zod'

export const SSEStreamKindSchema = z.enum(['text', 'reasoning'])
export type SSEStreamKind = z.infer<typeof SSEStreamKindSchema>

export const StreamEndReasonSchema = z.enum(['completed', 'idle-timeout', 'session-ended', 'overflow'])
export type StreamEndReason = z.infer<typeof StreamEndReasonSchema>

export const StreamDeltaEventSchema = z.object({
    type: z.literal('stream-delta'),
    namespace: z.string().optional(),
    sessionId: z.string(),
    streamId: z.string().min(1),
    kind: SSEStreamKindSchema,
    seq: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    delta: z.string(),
    createdAt: z.number().optional()
})
export type StreamDeltaEvent = z.infer<typeof StreamDeltaEventSchema>

export const StreamBaselineEventSchema = z.object({
    type: z.literal('stream-baseline'),
    namespace: z.string().optional(),
    sessionId: z.string(),
    streamId: z.string().min(1),
    kind: SSEStreamKindSchema,
    seq: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    text: z.string(),
    createdAt: z.number().optional()
})
export type StreamBaselineEvent = z.infer<typeof StreamBaselineEventSchema>

export const StreamEndEventSchema = z.object({
    type: z.literal('stream-end'),
    namespace: z.string().optional(),
    sessionId: z.string(),
    streamId: z.string().min(1),
    kind: SSEStreamKindSchema,
    finalText: z.string().optional(),
    localId: z.string().optional(),
    reason: StreamEndReasonSchema.optional(),
    /** The settled event's hub seq (when known): distinguishes a reused stream id. */
    seq: z.number().int().nonnegative().optional()
})
export type StreamEndEvent = z.infer<typeof StreamEndEventSchema>

export const SSEStreamEventSchema = z.discriminatedUnion('type', [
    StreamDeltaEventSchema,
    StreamBaselineEventSchema,
    StreamEndEventSchema
])
export type SSEStreamEvent = z.infer<typeof SSEStreamEventSchema>
