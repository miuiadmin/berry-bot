import { ApiClient, ApiSessionClient } from '@/lib'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import { AgentSessionBase } from '@/agent/sessionBase'
import { installAgentRecordSource } from '@/api/deliveryEvidence'
import type { PermissionMode } from '@berry/protocol/types'
import type { BerryMode } from './types'
import { berryAgentRecordSource } from './agentRecord'

/** Remote-only Berry Bot session wrapper for the Berry Agent ACP server. */
export class BerrySession extends AgentSessionBase<BerryMode> {
    readonly startedBy: 'runner' | 'terminal'

    constructor(opts: {
        api: ApiClient
        client: ApiSessionClient
        path: string
        logPath: string
        /** Spawn-time model override (opaque ACP config-option value). */
        model?: string
        /** Spawn-time permission mode (defaults to 'default' upstream). */
        permissionMode?: PermissionMode
        sessionId?: string | null
        messageQueue: MessageQueue2<BerryMode>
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
            sessionLabel: 'BerrySession',
            sessionIdLabel: 'Berry ACP',
            // Berry persists sessions in its own SQLite sessions.db (inside
            // its dataDir) and restores them through `session/load`
            // (agentCapabilities.loadSession — it has no session/resume).
            // Keep the native id separate from the Berry Bot row id.
            applySessionIdToMetadata: (metadata, sessionId) => ({
                ...metadata,
                berrySessionId: sessionId
            })
        })
        this.startedBy = opts.startedBy
        // Berry's own database answers for a prompt this process — or the one before it — sent without a receipt.
        installAgentRecordSource(this.client, berryAgentRecordSource(this))
    }

    setModel = (model: string | null): void => {
        this.model = model;
    };

    setPermissionMode = (mode: PermissionMode): void => {
        this.permissionMode = mode;
    };

    sendAgentMessage = (message: unknown): void => {
        this.client.sendAgentMessage(message)
    }

    sendSessionEvent = (event: Parameters<ApiSessionClient['sendSessionEvent']>[0]): void => {
        this.client.sendSessionEvent(event)
    }
}
