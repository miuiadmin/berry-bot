/**
 * Protocol v1 fixtures for W1.6 (tool cards / message history / extended
 * events). Pure data only — no real credentials, no network. Tests can feed
 * these to projections, the event hub, or the real old `normalizeDecryptedMessage`.
 */

export interface FixtureEventEnvelope {
    [key: string]: unknown
    eventId: string
    sessionId: string
    epoch: number
    seq: number
    timestamp: number
    payload: Record<string, unknown>
}

/** Build a camelCase BerryEvent envelope (matches hub WS `hub.event.params.event`). */
export function fixtureBerryEvent(
    payload: Record<string, unknown>,
    overrides: Partial<FixtureEventEnvelope> = {}
): FixtureEventEnvelope {
    const seq = overrides.seq ?? 1
    return {
        eventId: overrides.eventId ?? `evt_${seq}`,
        sessionId: overrides.sessionId ?? 's1',
        epoch: overrides.epoch ?? 1,
        seq,
        timestamp: overrides.timestamp ?? 1_000,
        payload
    }
}

// ---------------------------------------------------------------------------
// New protocol message / stream fixtures
// ---------------------------------------------------------------------------

export const messageSettledFixture = fixtureBerryEvent({
    type: 'message.settled',
    stream: { streamId: 'st-text-1', kind: 'text', itemId: 'item-1' },
    itemId: 'item-1',
    finalText: 'Final answer: 42 😀'
}, { seq: 7, timestamp: 1_700 })

export const streamSnapshotFixture = fixtureBerryEvent({
    type: 'message.snapshot',
    stream: { streamId: 'st-text-1', kind: 'text' },
    offset: 0,
    revision: 1,
    text: 'hi 😀'
}, { seq: 5, timestamp: 1_200 })

export const streamDeltaFixture = fixtureBerryEvent({
    type: 'message.delta',
    stream: { streamId: 'st-text-1', kind: 'text' },
    offset: 4,
    delta: ' 你好',
    revision: 2
}, { seq: 6, timestamp: 1_500 })

export const thinkingSettledFixture = fixtureBerryEvent({
    type: 'thinking.settled',
    stream: { streamId: 'st-think-1', kind: 'reasoning' },
    itemId: 'think-1',
    finalText: 'planned it'
}, { seq: 8, timestamp: 1_800 })

// ---------------------------------------------------------------------------
// Tool call fixtures (new protocol ToolCallRecord)
// ---------------------------------------------------------------------------

export const toolStartedPayloadFixture = {
    type: 'tool.started',
    tool: {
        callId: 'call-1',
        nativeCallId: 'toolu_01',
        name: 'Bash',
        title: 'Run tests',
        kind: 'execute',
        status: 'in_progress',
        input: { command: 'pnpm test' }
    }
} as const

export const toolUpdatedPayloadFixture = {
    type: 'tool.updated',
    tool: {
        callId: 'call-1',
        nativeCallId: 'toolu_01',
        name: 'Bash',
        title: 'Run tests',
        kind: 'execute',
        status: 'in_progress',
        input: { command: 'pnpm test' },
        progress: { lines: 3 }
    }
} as const

export const toolCompletedPayloadFixture = {
    type: 'tool.completed',
    tool: {
        callId: 'call-1',
        nativeCallId: 'toolu_01',
        name: 'Bash',
        title: 'Run tests',
        kind: 'execute',
        status: 'completed',
        input: { command: 'pnpm test' },
        output: 'PASS 12 tests',
        exitCode: 0
    }
} as const

export const toolFailedPayloadFixture = {
    type: 'tool.failed',
    tool: {
        callId: 'call-2',
        name: 'Read',
        kind: 'read',
        status: 'failed',
        input: { file_path: '/nope' },
        error: 'ENOENT: no such file'
    }
} as const

// ---------------------------------------------------------------------------
// Legacy raw content families (imported history; hub wraps fallback rows as
// `{type:"legacy", raw:<original role-wrapped record>}`)
// ---------------------------------------------------------------------------

/** Family 1 — `output`: Claude/agy stream-json line with tool_use + tool_result. */
export const legacyOutputToolUseFixture = {
    id: 'legacy-output-tool',
    seq: 11,
    localId: null,
    role: 'assistant',
    content: {
        type: 'legacy',
        raw: {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    uuid: 'msg_legacy_1',
                    message: {
                        role: 'assistant',
                        content: [
                            { type: 'text', text: 'Let me read that file.' },
                            { type: 'tool_use', id: 'toolu_legacy_1', name: 'Read', input: { file_path: '/tmp/a.ts' } }
                        ]
                    }
                }
            }
        }
    },
    createdAt: 1_100,
    deliveryState: 'sent',
    invokedAt: 1_100
} as const

export const legacyOutputToolResultFixture = {
    id: 'legacy-output-result',
    seq: 12,
    localId: null,
    role: 'assistant',
    content: {
        type: 'legacy',
        raw: {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'user',
                    uuid: 'msg_legacy_2',
                    message: {
                        role: 'user',
                        content: [
                            { type: 'tool_result', tool_use_id: 'toolu_legacy_1', content: 'export const x = 1', is_error: false }
                        ]
                    }
                }
            }
        }
    },
    createdAt: 1_200,
    deliveryState: 'sent',
    invokedAt: 1_200
} as const

/** Family 2 — `codex`: tool-call / tool-call-result / thread-goal-updated. */
export const legacyCodexToolCallFixture = {
    id: 'legacy-codex-call',
    seq: 21,
    role: 'assistant',
    content: {
        type: 'legacy',
        raw: {
            role: 'assistant',
            content: {
                type: 'codex',
                data: {
                    type: 'tool-call',
                    callId: 'codex_call_1',
                    name: 'Write',
                    input: { path: '/tmp/b.ts', content: 'x' },
                    description: 'write b.ts'
                }
            }
        }
    },
    createdAt: 2_100,
    invokedAt: 2_100
} as const

export const legacyCodexToolResultFixture = {
    id: 'legacy-codex-result',
    seq: 22,
    role: 'assistant',
    content: {
        type: 'legacy',
        raw: {
            role: 'agent',
            content: {
                type: 'codex',
                data: {
                    type: 'tool-call-result',
                    callId: 'codex_call_1',
                    output: { ok: true },
                    is_error: false
                }
            }
        }
    },
    createdAt: 2_200,
    invokedAt: 2_200
} as const

export const legacyCodexGoalFixture = {
    id: 'legacy-codex-goal',
    seq: 23,
    role: 'assistant',
    content: {
        type: 'legacy',
        raw: {
            role: 'agent',
            content: {
                type: 'codex',
                data: {
                    type: 'thread_goal_updated',
                    threadId: 's1',
                    goal: { threadId: 's1', objective: 'ship W1.6', status: 'active', tokensUsed: 10, tokenBudget: 100 }
                }
            }
        }
    },
    createdAt: 2_300
} as const

/** Family 3 — `event`: agent event record (error / compact / message). */
export const legacyEventErrorFixture = {
    id: 'legacy-event-error',
    seq: 31,
    role: 'system',
    content: {
        type: 'legacy',
        raw: {
            role: 'agent',
            content: {
                type: 'event',
                data: { type: 'error', message: 'rate limited' }
            }
        }
    },
    createdAt: 3_100
} as const

export const legacyEventCompactFixture = {
    id: 'legacy-event-compact',
    seq: 32,
    role: 'system',
    content: {
        type: 'legacy',
        raw: {
            role: 'agent',
            content: {
                type: 'event',
                data: { type: 'compact-summary', compactionId: 'cmp-1', summary: 'compacted context' }
            }
        }
    },
    createdAt: 3_200
} as const

/** Raw fallback stored without an outer role wrapper (new-protocol DTO row). */
export const legacyRawUnwrappedOutputFixture = {
    id: 'legacy-unwrapped-output',
    seq: 41,
    role: 'assistant',
    content: {
        type: 'legacy',
        raw: {
            type: 'output',
            data: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'unwrapped legacy text' }] } }
        }
    },
    createdAt: 4_100
} as const

// ---------------------------------------------------------------------------
// Extended event payload fixtures
// ---------------------------------------------------------------------------

export const goalUpdatedPayloadFixture = {
    type: 'goal.updated',
    goal: {
        goalId: 'goal-1',
        threadId: 's1',
        objective: 'Finish W1.6',
        status: 'active',
        tokenBudget: 10_000,
        tokensUsed: 1_234,
        timeUsedSeconds: 60,
        createdAt: 1_000,
        updatedAt: 2_000
    }
} as const

export const goalClearedPayloadFixture = {
    type: 'goal.cleared',
    goalId: 'goal-1',
    reason: 'complete'
} as const

export const goalCommandPayloadFixture = {
    type: 'goal.command',
    action: 'set',
    objective: 'Keep going',
    executedLocally: false
} as const

export const errorOccurredPayloadFixture = {
    type: 'error.occurred',
    error: { id: 'err-1', kind: 'provider_error', message: 'Upstream overloaded', code: 'overloaded', retryable: true, attempt: 0, maxAttempts: 3 }
} as const

export const errorRetryPayloadFixture = {
    type: 'error.retry',
    error: { id: 'err-1', kind: 'provider_error', message: 'Upstream overloaded', attempt: 1, maxAttempts: 3 },
    attempt: 1,
    maxAttempts: 3,
    retryAfterMs: 500
} as const

export const errorResolvedPayloadFixture = {
    type: 'error.resolved',
    errorId: 'err-1'
} as const

export const compactionSummaryPayloadFixture = {
    type: 'context.compaction.summary',
    compactionId: 'cmp-1',
    summary: 'Earlier turns summarized'
} as const

export const compactionCompletedPayloadFixture = {
    type: 'context.compaction.completed',
    compactionId: 'cmp-1',
    tokensBefore: 9_000,
    tokensAfter: 2_000
} as const

export const usageUpdatedPayloadFixture = {
    type: 'usage.updated',
    usage: {
        inputTokens: 1_500,
        outputTokens: 300,
        totalTokens: 1_800,
        cacheReadTokens: 400,
        cacheCreationTokens: 100,
        contextTokens: 1_900,
        contextWindow: 200_000,
        model: 'claude-sonnet'
    }
} as const

export const usageRateLimitPayloadFixture = {
    type: 'usage.rate_limit',
    info: { status: 'rejected', resetsAt: 1_700_000_000, rateLimitType: 'five_hour' }
} as const

export const subagentStartedPayloadFixture = {
    type: 'subagent.started',
    subagent: {
        agentId: 'sub-1',
        parentAgentId: 'main',
        title: 'Explore codebase',
        prompt: 'find the bridge',
        agentType: 'Explore',
        model: 'claude-haiku',
        status: 'running'
    }
} as const

export const subagentCompletedPayloadFixture = {
    type: 'subagent.completed',
    subagent: {
        agentId: 'sub-1',
        title: 'Explore codebase',
        status: 'completed',
        result: 'found bridge files'
    }
} as const

export const workflowUpdatedPayloadFixture = {
    type: 'workflow.updated',
    workflow: {
        workflowId: 'wf-1',
        name: 'release-check',
        status: 'running',
        phases: [
            { index: 0, title: 'lint', status: 'completed' },
            { index: 1, title: 'test', status: 'running' }
        ]
    }
} as const

export const workflowCompletedPayloadFixture = {
    type: 'workflow.completed',
    workflow: {
        workflowId: 'wf-1',
        name: 'release-check',
        status: 'completed',
        phases: [
            { index: 0, title: 'lint', status: 'completed' },
            { index: 1, title: 'test', status: 'completed' }
        ],
        returnValue: 'ok'
    }
} as const

export const workflowRemovedPayloadFixture = {
    type: 'workflow.removed',
    workflowId: 'wf-1'
} as const

export const backgroundAttentionPayloadFixture = {
    type: 'background.attention',
    task: { taskId: 'bg-1', kind: 'command', label: 'watch build', status: 'running', needsUserAction: true }
} as const

export const artifactImagePayloadFixture = {
    type: 'artifact.image',
    imageId: 'img-1',
    fileName: 'diagram.png',
    mimeType: 'image/png',
    source: { kind: 'file', fileId: 'file-1' }
} as const

export const artifactDiffPayloadFixture = {
    type: 'artifact.diff',
    callId: 'call-1',
    path: 'src/app.ts',
    diff: '@@ -1 +1 @@\n-old\n+new'
} as const

export const noticePayloadFixture = {
    type: 'notice',
    severity: 'warning',
    title: 'Heads up',
    message: 'Compaction is near'
} as const

export const sessionSettingsPayloadFixture = {
    type: 'session.settings.changed',
    model: 'claude-opus-5-5',
    effort: 'high',
    serviceTier: 'standard'
} as const
