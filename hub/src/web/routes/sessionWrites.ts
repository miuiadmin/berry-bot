import { remoteModelRestriction } from '../agentDirectory'
import { supportsModelChange, usesEffortWithModelChange } from '@berry/protocol'
import type { SendMessageRequest, SessionModelRequest } from '@berry/protocol/apiTypes'
import { isTranscriptHeldError, type Session, type SyncEngine } from '../../sync/syncEngine'
import { ModelUnavailableError } from '../../sync/modelCatalogService'

/** Shared by both HTTP surfaces. Only explicit pre-dispatch conflicts may release a claim. */
export type WriteOutcome = {
    status: 200 | 400 | 409
    body: Record<string, unknown>
    retryable?: boolean
    uncertain?: boolean
}
export async function sendSessionMessage(engine: SyncEngine, sessionId: string, input: SendMessageRequest, accept?: () => void): Promise<WriteOutcome> {
    if (!input.text && !input.attachments?.length) {
        return { status: 400, body: { error: 'Message requires text or attachments' } }
    }
    try {
        const taken = await engine.sendMessage(sessionId, {
            text: input.text, localId: input.localId, attachments: input.attachments, sentFrom: 'webapp',
            scheduledAt: input.scheduledAt, deliveryMode: input.deliveryMode
        }, ...(accept ? [accept] as const : []))
        return { status: 200, body: taken?.cancelledBeforeArrival ? { ok: true, cancelledBeforeArrival: true } : { ok: true } }
    } catch (error) {
        if (!isTranscriptHeldError(error)) throw error
        return { status: 409, retryable: true, body: {
            error: 'The session is busy with a history action; retry in a moment', code: 'transcript_busy'
        } }
    }
}

export async function changeSessionModel(
    engine: SyncEngine, sessionId: string, session: Session, input: SessionModelRequest
): Promise<WriteOutcome> {
    const flavor = session.metadata?.flavor ?? 'claude'
    if (!supportsModelChange(flavor)) {
        return { status: 400, body: { error: 'Model selection is not supported for this session' } }
    }
    const remote = remoteModelRestriction(flavor, session)
    if (remote) return { status: 409, body: { error: `Model selection can only be changed for remote ${remote} sessions` } }
    const { model, effort } = input
    if (effort !== undefined && !usesEffortWithModelChange(flavor)) {
        return { status: 400, body: { error: 'Effort can only be sent with a model change for Claude and Antigravity sessions' } }
    }
    try {
        await engine.applySessionConfig(sessionId, effort === undefined ? { model } : { model, effort })
        return { status: 200, body: { ok: true } }
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to apply model'
        if (error instanceof ModelUnavailableError) {
            return { status: 409, body: { error: message, code: 'model_unavailable', reasonCode: error.reasonCode } }
        }
        // The legacy surface returns 409. Only a known rejection is proof the RPC had no effect.
        return { status: 409, body: { error: message }, uncertain: true }
    }
}
