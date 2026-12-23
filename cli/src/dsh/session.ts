import { ApiClient, ApiSessionClient } from '@/lib'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import { AgentSessionBase } from '@/agent/sessionBase'
import type { SessionModelReasoningEffort } from '@/api/types'
import type { PermissionMode } from '@berry/protocol/types'

import type { DshMode } from './types'
import { dshAgentRecordSource } from './agentRecord';
import { installAgentRecordSource } from '@/api/deliveryEvidence';

/** Remote-only Berry Bot session wrapper for the DSH ACP server. */
export class DshSession extends AgentSessionBase<DshMode> {
    readonly startedBy: 'runner' | 'terminal'

    constructor(opts: {
        api: ApiClient
        client: ApiSessionClient
        path: string
        logPath: string
        /** Stored `dshSessionId` metadata — non-null makes the launcher resume. */
        sessionId: string | null
        /** Spawn-time model override (opaque ACP config-option value). */
        model?: string
        /** Spawn-time permission mode: pins DSH_PERMISSION_MODE on the child
         *  env (read-only / danger-full-access) and drives the ACP permission
         *  bridge's auto-approval decisions. */
        permissionMode?: PermissionMode
        messageQueue: MessageQueue2<DshMode>
        onModeChange: (mode: 'local' | 'remote') => void
        startedBy: 'runner' | 'terminal'
    }) {
        super({
            api: opts.api,
            client: opts.client,
            path: opts.path,
            logPath: opts.logPath,
            sessionId: opts.sessionId ?? null,
            model: opts.model,
            permissionMode: opts.permissionMode,
            messageQueue: opts.messageQueue,
            onModeChange: opts.onModeChange,
            mode: 'remote',
            sessionLabel: 'DshSession',
            sessionIdLabel: 'DeepSeek Harness ACP',
            // dsh sessions are durable on disk; pinning the process-local id
            // lets a restarted runner resume via session/resume. The launcher
            // falls back to a fresh session when the stored one is gone.
            applySessionIdToMetadata: (metadata, sessionId) => ({
                ...metadata,
                dshSessionId: sessionId
            })
        })
        // The session log answers for a prompt this process — or the one before it — sent without a receipt.
        installAgentRecordSource(this.client, dshAgentRecordSource(this));
        this.startedBy = opts.startedBy
    }

    setModel = (model: string | null): void => {
        this.model = model;
    };

    /** Runtime/rollback updates for the reasoning-effort preference: writes
     * the inherited field so the keepalive runtime (which the hub picker
     * mirrors) reports the live value — the launcher's onEffortRollback
     * corrects a failed switch through here, exactly like setModel. */
    setModelReasoningEffort = (effort: SessionModelReasoningEffort | undefined): void => {
        this.modelReasoningEffort = effort;
    };

    /** Runtime permission-mode updates (SetSessionConfig RPC). Writes the
     *  inherited field so `getPermissionMode()` — read by the ACP permission
     *  bridge on every permission request — sees the change immediately. */
    setPermissionMode = (mode: PermissionMode): void => {
        this.permissionMode = mode
    }

    sendAgentMessage = (message: unknown): void => {
        this.client.sendAgentMessage(message)
    }

    sendSessionEvent = (event: Parameters<ApiSessionClient['sendSessionEvent']>[0]): void => {
        this.client.sendSessionEvent(event)
    }

    /** See [ApiSessionClient.forgetIncomingMessages]: lets the hub replay a batch the agent could not dispatch. */
    forgetIncomingMessages = (ids: readonly string[]): void => {
        this.client.forgetIncomingMessages(ids)
    }
}
