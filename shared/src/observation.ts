import { z } from 'zod'

// Deliberately no arbitrary message, exception, URL, command, attachment, path,
// prompt, access token or user-provided annotation in the upload contract.
export const ObservationEventSchema = z.object({
    id: z.string().uuid(),
    at: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    kind: z.enum([
        'connected', 'disconnected', 'connection_error', 'agent_upgrade', 'agent_handoff',
        'message_received', 'history_filtered', 'receipt_pending', 'receipt_acked',
        'prompt_started', 'prompt_sent', 'prompt_failed', 'prompt_retry', 'native_reconnect',
        'task_queued', 'task_waiting', 'task_resolved', 'task_failed', 'session_restart', 'queue_overflow',
    ]),
    outcome: z.enum(['ok', 'waiting', 'rejected', 'unknown', 'committed', 'not_sent', 'failed', 'skipped']).optional(),
    reason: z.enum(['network', 'timeout', 'tls', 'transport_lost', 'session_ended', 'cancelled', 'busy',
        'no_ack', 'invalid_ack', 'approval', 'rate_limit', 'provider', 'unavailable', 'other']).optional(),
    forced: z.boolean().optional(),
    trace: z.string().regex(/^[a-f0-9]{32}$/).optional(),
    durationMs: z.number().int().min(0).max(604800000).optional(),
    attempt: z.number().int().min(0).max(1000000).optional(),
    count: z.number().int().min(0).max(1000000).optional(),
    queueDepth: z.number().int().min(0).max(1000000).optional(),
    version: z.string().regex(/^\d{1,8}\.\d{1,8}\.\d{1,8}$/).optional(),
}).strict()
export type ObservationEvent = z.infer<typeof ObservationEventSchema>
export type ObservationAck = { ok: boolean; enabled: boolean }
export const ObservationBatchSchema = z.array(ObservationEventSchema).max(32)
