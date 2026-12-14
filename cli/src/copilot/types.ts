import type { PermissionModeOf, Flavors } from '@berry/protocol/types';
import type { CopilotAgentMode } from '@berry/protocol';

export type PermissionMode = PermissionModeOf<typeof Flavors.copilot>;

export interface CopilotMode {
    permissionMode: PermissionMode;
    model?: string;
    effort?: string | null;
    agentMode?: CopilotAgentMode;
}
