/**
 * Whether a `session/update` says the agent has the prompt it was just sent.
 *
 * It is the earliest honest "taken" there is over ACP: the agent echoes the user's text, starts thinking or answering,
 * calls a tool, or publishes a plan. A byte count on the way to stdin says only that the pipe took the request — a child
 * that died or hung before reading it looks the same from here.
 *
 * Not evidence: the session's bookkeeping (`usage_update`, `session_info_update`, `current_mode_update`,
 * `config_option_update`, `available_commands_update`, `state_update`). Those come and go whatever the prompt is doing
 * — Cursor reports `running` while its queue is idle — and a prompt that produced none of the kinds above is settled
 * by the answer to `session/prompt` instead.
 */
import { ACP_SESSION_UPDATE_TYPES } from './constants';

const PROMPT_TAKING_UPDATE_TYPES: ReadonlySet<string> = new Set<string>([
    ACP_SESSION_UPDATE_TYPES.agentMessageChunk,
    ACP_SESSION_UPDATE_TYPES.agentThoughtChunk,
    ACP_SESSION_UPDATE_TYPES.toolCall,
    ACP_SESSION_UPDATE_TYPES.toolCallUpdate,
    ACP_SESSION_UPDATE_TYPES.plan,
    'user_message_chunk',
]);

export function isPromptTakingUpdate(update: unknown): boolean {
    if (typeof update !== 'object' || update === null) return false;
    const kind = (update as { sessionUpdate?: unknown }).sessionUpdate;
    return typeof kind === 'string' && PROMPT_TAKING_UPDATE_TYPES.has(kind);
}
