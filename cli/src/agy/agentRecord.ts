import { dispatchDigest } from '@/api/dispatchJournal'
import { isRecordSessionId, recordTime } from '@/api/agentRecordFile'
import type { AgentRecord, AgentRecordEntry, AgentRecordSource } from '@/api/deliveryEvidence'
import { defaultAgyBrainDir, readAgyTranscriptStepsAfter, readLatestAgyTranscriptStepIndex } from './agyReactiveWakeup'
import { extractUserRequest } from './legacyStreamJson/agyMessageText'

/**
 * agy's own record of the prompts it was given: the conversation's transcript under its brain directory,
 * `~/.gemini/antigravity-cli/brain/<session>/.system_generated/logs/transcript.jsonl`. A prompt someone typed is a
 * `USER_INPUT` step from `USER_EXPLICIT`, its content wrapping the text that was sent in a `<USER_REQUEST>` block.
 *
 * It proves a prompt was taken. It does not prove one was not: the step may be written only once agy gets to the
 * prompt, so one missing from the transcript may only be waiting.
 */

export const AGY_AGENT_RECORD_CLOCK_SLACK_MS = 5_000

export function readAgyAgentRecord(nativeSession: string, brainDir: string = defaultAgyBrainDir()): AgentRecord | null {
    if (!isRecordSessionId(nativeSession)) return null
    if (readLatestAgyTranscriptStepIndex(brainDir, nativeSession) < 0) return null
    const entries: AgentRecordEntry[] = []
    for (const step of readAgyTranscriptStepsAfter(brainDir, nativeSession, -1)) {
        if (step.source !== 'USER_EXPLICIT' || step.type !== 'USER_INPUT' || typeof step.content !== 'string') continue
        const request = extractUserRequest(step.content)
        if (request === null) continue
        const at = recordTime(step.created_at)
        entries.push({ digest: dispatchDigest(request), ...(at !== undefined ? { at } : {}) })
    }
    return { entries, complete: false, clockSlackMs: AGY_AGENT_RECORD_CLOCK_SLACK_MS }
}

export function agyAgentRecordSource(session: { sessionId: string | null }): AgentRecordSource {
    return {
        read: async (nativeSession, since) => {
            const id = nativeSession ?? session.sessionId
            return id ? readAgyAgentRecord(id) : null
        },
    }
}
