import { describe, expect, it } from 'vitest';
import { isPromptTakingUpdate } from './promptTakingUpdate';

describe('isPromptTakingUpdate', () => {
    it('reads every kind that shows the agent working on the prompt as taking it', () => {
        for (const sessionUpdate of [
            'agent_message_chunk',
            'agent_thought_chunk',
            'tool_call',
            'tool_call_update',
            'plan',
            'user_message_chunk'
        ]) {
            expect(isPromptTakingUpdate({ sessionUpdate })).toBe(true);
        }
    });

    it('reads the session bookkeeping as saying nothing about the prompt', () => {
        for (const sessionUpdate of [
            'usage_update',
            'session_info_update',
            'current_mode_update',
            'config_option_update',
            'available_commands_update',
            'state_update'
        ]) {
            expect(isPromptTakingUpdate({ sessionUpdate, state: 'running' })).toBe(false);
        }
    });

    it('reads what it cannot recognise as nothing', () => {
        expect(isPromptTakingUpdate(undefined)).toBe(false);
        expect(isPromptTakingUpdate(null)).toBe(false);
        expect(isPromptTakingUpdate('agent_message_chunk')).toBe(false);
        expect(isPromptTakingUpdate({ sessionUpdate: 7 })).toBe(false);
        expect(isPromptTakingUpdate({})).toBe(false);
        expect(isPromptTakingUpdate({ sessionUpdate: 'AGENT_MESSAGE_CHUNK' })).toBe(false);
    });
});
