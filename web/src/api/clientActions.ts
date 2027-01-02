import type { AttendedUpgradesResponse, MachineRecoveryResponse } from '@berry/protocol/apiTypes'
import type { AgentDirectory, AgentProfile } from '@berry/protocol/agentDirectory'
import { HUB_CLOCK_HEADER, HubClock, parseHubClockHeader } from '@/lib/hubClock'
import { getConfiguredEndpointPool, isTransportFailureStatus, type EndpointPool } from '@/lib/endpointPool'
// `decodeJwtClaims` reads the token's `ns` (tenant) claim — half of the identity a remembered validator is bound
// to (`noteConditionalIdentity`). `offlineCache` pulls in nothing from this module, so there is no cycle.
import { decodeJwtClaims, estimateStructuredBytes } from '@/lib/offlineCache'
import type {
    AttachedJob,
    BotItemAskRequest,
    BotItemCommentRequest,
    BotItemListResponse,
    BotItemEventsResponse,
    BotDeletedResponse,
    BotListResponse,
    BotResponse,
    BotWorkersResponse,
    CreateBotItemRequest,
    CreateBotRequest,
    CreateSessionTaskRequest,
    NeedsYouResponse,
    SessionTaskDeleteResponse,
    SessionTaskListResponse,
    SessionTaskResponse,
    SessionTaskRunListResponse,
    UpdateBotItemRequest,
    UpdateBotRequest,
    UpdateSessionTaskRequest
} from '@berry/protocol'
import type {
    AgentModelConfigStatusResponse,
    InspectAgentModelConfigResponse,
    PreviewAgentModelConfigResponse,
    ReapplyAgentModelConfigResponse,
    UpdateAgentModelConfigRequest,
} from '@berry/protocol/agentModelConfig'
import type {
    AddModelCatalogModelRequest,
    ModelCallAuditResponse,
    ModelCatalogStatusResponse,
    SetModelCatalogModelsShownRequest,
    UpdateModelCatalogModelRequest,
    UpdateModelCatalogSourceRequest,
} from '@berry/protocol/modelCatalog'
import type { BranchConversationRequest, BranchConversationResponse } from '@berry/protocol/apiTypes'
import { MESSAGES_PAGE_MAX } from '@/lib/protocolLite'
import {
    RECONCILE_MAX_IDS,
    RECONCILE_MIN_LABELLED_ROWS,
    isFullLatestPage,
    isReconcileList,
    isReconcileManifestQuery,
    labelledRowCount,
    reconcileManifestQuery,
    rowsToFetch,
    takeReconcilePageMark,
    type ReconcileMark
} from './reconcilePage'
import { isAuthRejectionStatus } from '@/lib/authConnection'
import { isCoreModeEnabled, resolveCoreConfig } from '@/core/mode'
import type { LegacyTransport } from '@/core-bridge/facade'
import { decodeBase64Bytes, isHubFileId, isRecord } from './coreNative'
import type {
    AttachmentMetadata,
    AbortChunkedUploadResponse,
    AuthResponse,
    InitChunkedUploadRequest,
    InitChunkedUploadResponse,
    UploadChunkResponse,
    CodexLocalSessionsResponse,
    CodexDuplicateSessionsResponse,
    CodexMergeDuplicateSessionsResponse,
    CodexDesktopScriptResponse,
    CodexDesktopSyncRequest,
    CodexDesktopStatusResponse,
    CodexArchiveSessionResponse,
    DecryptedMessage,
    ForkBoundary,
    ForkPreviewResponse,
    CodexCollaborationMode,
    CopilotAgentMode,
    FileSearchResponse,
    MachinesResponse,
    MessageContextResponse,
    MessagesResponse,
    ClaudeImportSessionsResponse,
    ClaudeLocalSessionsResponse,
    CursorImportSessionsResponse,
    CursorLocalSessionsResponse,
    OpencodeImportSessionsResponse,
    OpencodeLocalSessionsResponse,
    DshImportSessionsResponse,
    DshLocalSessionsResponse,
    PermissionMode,
    PiImportSessionsResponse,
    PiLocalSessionsResponse,
    PushSubscriptionPayload,
    PushUnsubscribePayload,
    PushVapidPublicKeyResponse,
    SlashCommandsResponse,
    SkillsResponse,
    SpawnResponse,
    HubUpgradeRequest,
    HubUpgradeStatus,
    DbPruneDryRunResponse,
    DbPruneRunRequest,
    DbPruneStatus,
    SessionHistoryRetention,
    UpgradeRunnerRequest,
    UpgradeRunnerResponse,
    VisibilityPayload,
    BerrySessionExportResponse,
    HubHealthResponse,
    SessionResponse,
    SessionContentMatchesResponse,
    SessionTitleSuggestionResponse,
    ScratchlistSessionIdsResponse,
    SessionsResponse,
    SessionContentSearchResponse
} from '@/types/api'
import type {
    AgyModelsResponse,
    AgentAvailabilityResponse,
    AgentQuotasResponse,
    CodexModelsResponse,
    CursorMigrateOutcome,
    CursorMigrateToAcpRequest,
    CursorChatStoreStatus,
    CursorModelsResponse,
    DeleteUploadResponse,
    DshModelsResponse,
    HermesModelsResponse,
    FileReadResponse,
    GitCommandResponse,
    GrokModelsResponse,
    KimiModelsResponse,
    CopilotModelsResponse,
    GrokReasoningEffortResponse,
    CopilotReasoningEffortResponse,
    KimiReasoningEffortResponse,
    ListDirectoryResponse,
    MachineListDirectoryResponse,
    MachinePathsExistsResponse,
    OpencodeModelsResponse,
    OpencodeModelVariantsResponse,
    OpencodeReasoningEffortResponse,
    PiModelsResponse,
    ClaudeModelsResponse,
    QueuedStateResponse,
    SendMessageResponse,
    ReopenSessionResponse,
    SqliteStorageUsageResponse,
    HubSettingsResponse,
    UpdateHubSettingsRequest,
    UsageQuotasResponse,
    UsageSummaryResponse,
    UploadFileResponse
} from '@berry/protocol/apiTypes'
import type { CommandReceipt, SessionCommand } from '@berry/protocol/commands'
import {
    legacyCommand, readReceipt, sendCommandId, validateCommandId,
    type CommandInput, type CommandOptions, type CommandScope
} from './sessionCommands'
import { randomId } from '@/lib/randomId'
import { fetchThroughAuthProxy } from '@/api/authProxy'
import { FOLLOW_SESSION_REDIRECTS_HEADER } from '@berry/protocol'
import type { AttachedJobPrimaryState, SessionReadState, SessionReadStateRequest, AgentFlavor, MessageDeliveryMode } from '@berry/protocol'

import type { CancelMessageResponse, ForceStopResponse, SteerQueuedMessageResponse, DeliverQueuedMessageNowResponse } from '@berry/protocol/schemas'
import { deadlinePassed } from '@berry/protocol/wait'

import { ApiError, ApiTimeoutError, MODEL_SWITCH_TIMEOUT_MS, SESSION_EXPIRED_MESSAGE, SESSION_RESTART_REQUEST_TIMEOUT_MS, WRITE_REQUEST_TIMEOUT_MS, beginWait, expiredSessionRestartRun, explicitCode, staleJobMetersOf } from './clientTypes'
import type { RequestSignalOptions, RetryIndeterminateMessageResponse, SessionRestartAllRequest, SessionRestartPlanCounts, SessionRestartRequest, SessionRestartResponse, SessionRestartRun, SessionRestartRunStarted } from './clientTypes'
import { ApiClientCatalog } from './clientCatalog'

export class ApiClientActions extends ApiClientCatalog {
    async readSessionFile(sessionId: string, path: string, maxBytes?: number, options?: { signal?: AbortSignal }): Promise<FileReadResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeReadSessionFile } = await import('./coreMachine')
            return await nativeReadSessionFile(this.nativeCore(), sessionId, path, options)
        }
        const params = new URLSearchParams()
        params.set('path', path)
        if (maxBytes !== undefined) params.set('maxBytes', String(maxBytes))
        return await this.request<FileReadResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/file?${params.toString()}`, options)
    }

    async listSessionDirectory(sessionId: string, path?: string, options?: { signal?: AbortSignal }): Promise<ListDirectoryResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeListSessionDirectory } = await import('./coreMachine')
            return await nativeListSessionDirectory(this.nativeCore(), sessionId, path, options)
        }
        const params = new URLSearchParams()
        if (path) {
            params.set('path', path)
        }

        const qs = params.toString()
        return await this.request<ListDirectoryResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/directory${qs ? `?${qs}` : ''}`,
            options
        )
    }

    async uploadFile(
        sessionId: string,
        filename: string,
        content: string,
        mimeType: string,
        options?: { signal?: AbortSignal; timeoutMs?: number | null }
    ): Promise<UploadFileResponse> {
        if (this.usesNativeCoreRoutes()) {
            const name = typeof filename === 'string' ? filename.trim() : ''
            const bytes = decodeBase64Bytes(content)
            if (!name || !bytes) {
                return { success: false, error: 'filename and base64 content are required', code: 'upload_invalid_chunk' }
            }
            const { nativeLegacyUploadFile } = await import('./coreMaintenance')
            return await nativeLegacyUploadFile(this.nativeCore(), sessionId, name, bytes, mimeType || 'application/octet-stream')
        }
        // No wait of the page's by default: the file is as long on its way up as the line takes to carry it.
        return await this.request<UploadFileResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/upload`, {
            method: 'POST',
            body: JSON.stringify({ filename, content, mimeType }),
            signal: options?.signal,
            timeoutMs: options?.timeoutMs !== undefined ? options.timeoutMs : null
        })
    }

    async initChunkedUpload(
        sessionId: string,
        payload: InitChunkedUploadRequest,
        options?: { signal?: AbortSignal; timeoutMs?: number | null }
    ): Promise<InitChunkedUploadResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeInitChunkedUpload } = await import('./coreMaintenance')
            return await nativeInitChunkedUpload(this.nativeCore(), sessionId, payload, options)
        }
        return await this.request<InitChunkedUploadResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/uploads`, {
            method: 'POST',
            body: JSON.stringify(payload),
            signal: options?.signal,
            ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {})
        })
    }

    async uploadFileChunk(
        sessionId: string,
        uploadId: string,
        index: number,
        chunk: Blob | ArrayBuffer | Uint8Array,
        options?: { signal?: AbortSignal; timeoutMs?: number | null }
    ): Promise<UploadChunkResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeUploadFileChunk } = await import('./coreMaintenance')
            return await nativeUploadFileChunk(this.nativeCore(), uploadId, index, chunk, options)
        }
        return await this.request<UploadChunkResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/uploads/${encodeURIComponent(uploadId)}/chunk?index=${index}`,
            {
                method: 'POST',
                headers: { 'content-type': 'application/octet-stream' },
                body: chunk as BodyInit,
                signal: options?.signal,
                // Callers (e.g. chunked attachment upload) can supply a per-chunk timeout.
                timeoutMs: options?.timeoutMs !== undefined ? options.timeoutMs : null
            }
        )
    }

    async finalizeChunkedUpload(
        sessionId: string,
        uploadId: string,
        options?: { signal?: AbortSignal; timeoutMs?: number | null }
    ): Promise<UploadFileResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeFinalizeChunkedUpload } = await import('./coreMaintenance')
            return await nativeFinalizeChunkedUpload(this.nativeCore(), uploadId, options)
        }
        return await this.request<UploadFileResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/uploads/${encodeURIComponent(uploadId)}/finalize`,
            {
                method: 'POST',
                signal: options?.signal,
                // The hub gives the CLI 60s to write the file out.
                timeoutMs: options?.timeoutMs !== undefined ? options.timeoutMs : null
            }
        )
    }

    async abortChunkedUpload(sessionId: string, uploadId: string): Promise<AbortChunkedUploadResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeAbortChunkedUpload } = await import('./coreMaintenance')
            return await nativeAbortChunkedUpload(this.nativeCore(), uploadId)
        }
        return await this.request<AbortChunkedUploadResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/uploads/${encodeURIComponent(uploadId)}/abort`,
            {
                method: 'POST'
            }
        )
    }

    async deleteUploadFile(sessionId: string, path: string): Promise<DeleteUploadResponse> {
        if (this.usesNativeCoreRoutes()) {
            const trimmed = typeof path === 'string' ? path.trim() : ''
            if (isHubFileId(trimmed)) {
                try {
                    await this.nativeCore().raw('DELETE', `/api/v1/files/${encodeURIComponent(trimmed)}`)
                } catch {
                    // Best effort: the upload delete ignores a failure, as the legacy adapter did.
                }
            }
            return { success: true }
        }
        return await this.request<DeleteUploadResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/upload/delete`, {
            method: 'POST',
            body: JSON.stringify({ path })
        })
    }

    async resumeSession(sessionId: string, opts?: { permissionMode?: string }): Promise<string> {
        const response = await this.request<{ sessionId: string }>(
            `/api/sessions/${encodeURIComponent(sessionId)}/resume`,
            {
                method: 'POST',
                // A process has to start: the hub gives the spawn 30s (60s for Codex) and then up to 60s more for it to be ready.
                timeoutMs: null,
                ...(opts?.permissionMode !== undefined && {
                    body: JSON.stringify({ permissionMode: opts.permissionMode })
                })
            }
        )
        return response.sessionId
    }

    async getCursorChatStoreStatus(sessionId: string, options?: { signal?: AbortSignal }): Promise<CursorChatStoreStatus> {
        if (this.usesNativeCoreRoutes()) {
            try {
                const raw = await this.nativeCore().request('GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}/cursor-chat-store`, { signal: options?.signal })
                if (isRecord(raw) && typeof raw.onDisk === 'boolean') {
                    return { onDisk: raw.onDisk, store: (raw.store ?? null) as CursorChatStoreStatus['store'] }
                }
            } catch {
                // Fall back safely when the runner is offline or older.
            }
            return { onDisk: false, store: null }
        }
        return await this.request<CursorChatStoreStatus>(
            `/api/sessions/${encodeURIComponent(sessionId)}/cursor-chat-store`,
            options
        )
    }

    async getCommandReceipt(
        sessionId: string, commandId: string, options?: { kind?: SessionCommand['kind']; signal?: AbortSignal }
    ): Promise<CommandReceipt> {
        // Turning off new writes must not strand a command already dispatched.
        const scope = this.currentCommands() ?? { token: this.getAuthToken(), origin: this.getActiveTransportOrigin() }
        if (!scope.token) throw new Error('No command identity')
        return this.fetchCommandReceipt({ token: scope.token, origin: scope.origin }, sessionId, commandId, options?.kind, options?.signal)
    }

    protected async fetchCommandReceipt(
        scope: CommandScope, sessionId: string, commandId: string, kind?: SessionCommand['kind'], signal?: AbortSignal
    ): Promise<CommandReceipt> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeGetCommandReceipt } = await import('./coreSessionOps')
            const answer = await nativeGetCommandReceipt(
                this.nativeCore(), sessionId, validateCommandId(commandId), kind ?? 'send', { signal }
            )
            signal?.throwIfAborted()
            if (!this.sameCommandIdentity(scope)) throw new Error('Command identity changed')
            const receipt = await readReceipt(answer, sessionId, commandId, kind)
            signal?.throwIfAborted()
            if (!this.sameCommandIdentity(scope)) throw new Error('Command identity changed')
            return receipt
        }
        const path = `/api/sessions/${encodeURIComponent(sessionId)}/commands/${validateCommandId(commandId)}`
        const answer = await this.request<unknown>(path, {
            method: 'GET', cache: 'no-store', signal, commandIdentity: scope
        })
        signal?.throwIfAborted()
        if (!this.sameCommandIdentity(scope)) throw new Error('Command identity changed')
        const receipt = await readReceipt(answer, sessionId, commandId, kind)
        signal?.throwIfAborted()
        if (!this.sameCommandIdentity(scope)) throw new Error('Command identity changed')
        return receipt
    }

    protected sameCommandIdentity(scope: CommandScope): boolean {
        const current = this.getAuthToken() === scope.token && this.getActiveTransportOrigin() === scope.origin
        if (!current && this.commandScope === scope) this.commandScope = undefined
        return current
    }

    protected async writeCommand<T>(sessionId: string, input: CommandInput, options?: CommandOptions): Promise<T> {
        const scope = this.currentCommands()
        const base = `/api/sessions/${encodeURIComponent(sessionId)}`
        const signal = options?.signal
        const init = {
            ...(signal ? { signal } : {}),
            ...(input.kind === 'cancel' ? { keepalive: true } : {}),
            ...(input.kind === 'model' ? { timeoutMs: MODEL_SWITCH_TIMEOUT_MS } : {})
        }
        const legacy = async () => {
            const { path, ...request } = legacyCommand(input)
            const result = await this.request<T>(`${base}/${path}`, { ...request, ...init, commandIdentity: scope })
            if (scope && !this.sameCommandIdentity(scope)) throw new Error('Command identity changed')
            return result
        }
        if (!scope) {
            // A manual replay must not silently lose its idempotency key on an older hub.
            if (options?.commandId !== undefined) throw new Error('Session commands not negotiated')
            return legacy()
        }
        const commandId = input.kind === 'send' && input.payload.localId != null
            ? await sendCommandId(input.payload.localId)
            : validateCommandId(options?.commandId ?? randomId())
        if (options?.commandId !== undefined && options.commandId !== commandId) throw new Error('Mismatched send commandId')
        signal?.throwIfAborted()
        if (!this.currentCommands() || !this.sameCommandIdentity(scope)) throw new Error('Command identity changed')
        const command: SessionCommand = { contract: 1, commandId, ...input }
        const body = JSON.stringify(command)
        let answer: unknown
        let dispatched = false
        try {
            answer = await this.request<unknown>(`${base}/commands`, {
                ...init, method: 'POST', body, commandIdentity: scope,
                onDispatch: () => { dispatched = true }
            })
        } catch (error) {
            if (!dispatched || signal?.aborted) throw error
            if (error instanceof Error && Object.isExtensible(error)) Object.assign(error, { commandId })
            if (!this.sameCommandIdentity(scope)) throw error
            if (explicitCode(error, 409, 'commands_unavailable')) {
                if (this.commandScope === scope) this.commandScope = undefined
                return legacy()
            }
            // A lost answer is not permission for another write. Only a matching, completed
            // receipt can replace the original error; the read itself is best effort.
            const uncertain = error instanceof ApiError
                ? explicitCode(error, 409, 'command_pending') || explicitCode(error, 503, 'command_unknown')
                : error instanceof Error && error.name !== 'AbortError' && !(error instanceof SyntaxError)
            if (uncertain) {
                const receipt = await this.fetchCommandReceipt(scope, sessionId, commandId, input.kind, signal).catch(() => null)
                if (receipt?.state === 'completed' && !signal?.aborted && this.sameCommandIdentity(scope)) return receipt.result as T
            }
            throw error
        }
        signal?.throwIfAborted()
        if (!this.sameCommandIdentity(scope)) throw new Error('Command identity changed')
        const receipt = await readReceipt(answer, sessionId, commandId, input.kind)
        signal?.throwIfAborted()
        if (!this.sameCommandIdentity(scope)) throw new Error('Command identity changed')
        if (receipt.state !== 'completed') throw new Error('Incomplete command response')
        return receipt.result as T
    }

    async sendMessage(
        sessionId: string,
        text: string,
        localId?: string | null,
        attachments?: AttachmentMetadata[],
        scheduledAt?: number | null,
        deliveryMode?: MessageDeliveryMode,
        options?: CommandOptions,
    ): Promise<SendMessageResponse | void> {
        const answer = await this.writeCommand<SendMessageResponse>(sessionId, {
            kind: 'send',
            payload: {
                text,
                localId: localId ?? undefined,
                attachments: attachments ?? undefined,
                scheduledAt: scheduledAt ?? undefined,
                deliveryMode: deliveryMode ?? undefined,
            }
        }, options)
        // What says whether the message was taken in. A hub that says it in another way took it in.
        return answer && typeof answer === 'object' ? answer : undefined
    }

    /**
     * Ask the agent whether it holds these rows, and let the hub settle them (`verify-delivery`). This is what the
     * "check delivery" action calls: before it, the action re-read the same unresolved state and could only repeat
     * itself. Nothing here resends.
     */
    async verifyDelivery(
        sessionId: string,
        localIds: string[]
    ): Promise<{ verdicts: Array<{ localId: string; state: 'invoked' | 'held' | 'absent' | 'unknown'; invokedAt?: number }>; unsupported: boolean }> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeVerifyDelivery } = await import('./coreSessionOps')
            return await nativeVerifyDelivery(this.nativeCore(), sessionId, { localIds })
        }
        return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/messages/verify-delivery`, {
            method: 'POST',
            body: JSON.stringify({ sid: sessionId, localIds }),
        })
    }

    async getQueuedState(sessionId: string, localIds: string[]): Promise<QueuedStateResponse> {
        return await this.request<QueuedStateResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/queued-state`,
            {
                method: 'POST',
                body: JSON.stringify({ localIds })
            }
        )
    }

    async listSessionTasks(sessionId: string, options?: { signal?: AbortSignal }): Promise<SessionTaskListResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeListSessionTasks } = await import('./coreTasks')
            return await nativeListSessionTasks(this.nativeCore(), sessionId, options)
        }
        return await this.request<SessionTaskListResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/tasks`,
            options
        )
    }

    async createSessionTask(sessionId: string, request: CreateSessionTaskRequest): Promise<SessionTaskResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeCreateSessionTask } = await import('./coreTasks')
            return await nativeCreateSessionTask(this.nativeCore(), sessionId, request as unknown as Record<string, unknown>)
        }
        return await this.request<SessionTaskResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/tasks`,
            {
                method: 'POST',
                body: JSON.stringify(request)
            }
        )
    }

    async updateSessionTask(
        sessionId: string,
        taskId: string,
        request: UpdateSessionTaskRequest
    ): Promise<SessionTaskResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeUpdateSessionTask } = await import('./coreTasks')
            return await nativeUpdateSessionTask(this.nativeCore(), sessionId, taskId, request as unknown as Record<string, unknown>)
        }
        return await this.request<SessionTaskResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}`,
            {
                method: 'PATCH',
                body: JSON.stringify(request)
            }
        )
    }

    async deleteSessionTask(sessionId: string, taskId: string): Promise<SessionTaskDeleteResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeDeleteSessionTask } = await import('./coreTasks')
            return await nativeDeleteSessionTask(this.nativeCore(), sessionId, taskId)
        }
        return await this.request<SessionTaskDeleteResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}`,
            { method: 'DELETE' }
        )
    }

    /** Sends the task's next prompt now. The hub answers 409 `prompt_pending` while one of its prompts waits. */
    async runSessionTask(sessionId: string, taskId: string): Promise<SessionTaskResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeRunSessionTask } = await import('./coreTasks')
            return await nativeRunSessionTask(this.nativeCore(), sessionId, taskId)
        }
        return await this.request<SessionTaskResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}/run`,
            { method: 'POST' }
        )
    }

    /** The newest runs of a session's tasks first; at most `limit` (200 at most, 50 by the hub's default). */
    async listSessionTaskRuns(sessionId: string, limit?: number, options?: { signal?: AbortSignal }): Promise<SessionTaskRunListResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeListSessionTaskRuns } = await import('./coreTasks')
            return await nativeListSessionTaskRuns(this.nativeCore(), sessionId, limit, options)
        }
        const query = limit !== undefined ? `?limit=${limit}` : ''
        return await this.request<SessionTaskRunListResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/tasks/history${query}`,
            options
        )
    }

    // ── Bots ────────────────────────────────────────────────────────
    // The contract lives in shared/src/bots.ts. The item write routes
    // return bodies the contract does not name yet, so those are not read:
    // callers refetch the item list and the needs-you feed after a write.

    async listBots(options?: { signal?: AbortSignal }): Promise<BotListResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreV1Request<BotListResponse>('GET', '/api/v1/bots', options)
        }
        return await this.request<BotListResponse>('/api/bots', options)
    }

    async createBot(request: CreateBotRequest): Promise<BotResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreV1Request<BotResponse>('POST', '/api/v1/bots', { body: request })
        }
        return await this.request<BotResponse>('/api/bots', {
            method: 'POST',
            body: JSON.stringify(request)
        })
    }

    async getBot(botId: string, options?: { signal?: AbortSignal }): Promise<BotResponse> {
        const id = encodeURIComponent(botId)
        if (this.usesNativeCoreRoutes()) {
            return await this.coreV1Request<BotResponse>('GET', `/api/v1/bots/${id}`, options)
        }
        return await this.request<BotResponse>(`/api/bots/${id}`, options)
    }

    async updateBot(botId: string, request: UpdateBotRequest): Promise<BotResponse> {
        const id = encodeURIComponent(botId)
        if (this.usesNativeCoreRoutes()) {
            return await this.coreV1Request<BotResponse>('PATCH', `/api/v1/bots/${id}`, { body: request })
        }
        return await this.request<BotResponse>(`/api/bots/${id}`, {
            method: 'PATCH',
            body: JSON.stringify(request)
        })
    }

    /** Archives the bot; its home chat and worker sessions are kept. */
    async deleteBot(botId: string): Promise<BotDeletedResponse> {
        const id = encodeURIComponent(botId)
        if (this.usesNativeCoreRoutes()) {
            return await this.coreV1Request<BotDeletedResponse>('DELETE', `/api/v1/bots/${id}`)
        }
        return await this.request<BotDeletedResponse>(`/api/bots/${id}`, { method: 'DELETE' })
    }

    async listBotItems(botId: string, options?: { signal?: AbortSignal }): Promise<BotItemListResponse> {
        const path = `/api/v1/bots/${encodeURIComponent(botId)}/items`
        if (this.usesNativeCoreRoutes()) {
            return await this.coreV1Request<BotItemListResponse>('GET', path, options)
        }
        return await this.request<BotItemListResponse>(`/api/bots/${encodeURIComponent(botId)}/items`, options)
    }

    async createBotItem(botId: string, request: CreateBotItemRequest): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            await this.coreV1Request('POST', `/api/v1/bots/${encodeURIComponent(botId)}/items`, { body: request })
            return
        }
        await this.request(`/api/bots/${encodeURIComponent(botId)}/items`, {
            method: 'POST',
            body: JSON.stringify(request)
        })
    }

    async updateBotItem(botId: string, itemId: string, request: UpdateBotItemRequest): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            await this.coreV1Request(
                'PATCH',
                `/api/v1/bots/${encodeURIComponent(botId)}/items/${encodeURIComponent(itemId)}`,
                { body: request }
            )
            return
        }
        await this.request(`/api/bots/${encodeURIComponent(botId)}/items/${encodeURIComponent(itemId)}`, {
            method: 'PATCH',
            body: JSON.stringify(request)
        })
    }

    /** Puts the item to the owner; only the bot's home chat may call it. */
    async askBotItem(botId: string, itemId: string, request: BotItemAskRequest): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            await this.coreV1Request(
                'POST',
                `/api/v1/bots/${encodeURIComponent(botId)}/items/${encodeURIComponent(itemId)}/ask`,
                { body: request }
            )
            return
        }
        await this.request(`/api/bots/${encodeURIComponent(botId)}/items/${encodeURIComponent(itemId)}/ask`, {
            method: 'POST',
            body: JSON.stringify(request)
        })
    }

    /** An owner's comment; the hub relays it into the home chat as a new message. */
    async commentBotItem(botId: string, itemId: string, text: string): Promise<void> {
        const body = { text } satisfies BotItemCommentRequest
        if (this.usesNativeCoreRoutes()) {
            await this.coreV1Request(
                'POST',
                `/api/v1/bots/${encodeURIComponent(botId)}/items/${encodeURIComponent(itemId)}/comments`,
                { body }
            )
            return
        }
        await this.request(`/api/bots/${encodeURIComponent(botId)}/items/${encodeURIComponent(itemId)}/comments`, {
            method: 'POST',
            body: JSON.stringify(body)
        })
    }

    async listBotItemEvents(botId: string, itemId: string, options?: { signal?: AbortSignal }): Promise<BotItemEventsResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreV1Request<BotItemEventsResponse>(
                'GET',
                `/api/v1/bots/${encodeURIComponent(botId)}/items/${encodeURIComponent(itemId)}/events`,
                options
            )
        }
        return await this.request<BotItemEventsResponse>(
            `/api/bots/${encodeURIComponent(botId)}/items/${encodeURIComponent(itemId)}/events`,
            options
        )
    }

    async listBotNeedsYou(botId: string, options?: { signal?: AbortSignal }): Promise<NeedsYouResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreV1Request<NeedsYouResponse>(
                'GET',
                `/api/v1/bots/${encodeURIComponent(botId)}/needs-you`,
                options
            )
        }
        return await this.request<NeedsYouResponse>(`/api/bots/${encodeURIComponent(botId)}/needs-you`, options)
    }

    async listBotWorkers(botId: string, options?: { signal?: AbortSignal }): Promise<BotWorkersResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreV1Request<BotWorkersResponse>(
                'GET',
                `/api/v1/bots/${encodeURIComponent(botId)}/workers`,
                options
            )
        }
        return await this.request<BotWorkersResponse>(`/api/bots/${encodeURIComponent(botId)}/workers`, options)
    }

    /**
     * Cancels a queued message. `automatic`: the request is the page's own and not the user's hand —
     * made by the reconciler, or as the page leaves — and the hub does not resolve by it a row whose
     * delivery it cannot make out; that row is left for the user to decide on.
     */
    async cancelMessage(sessionId: string, messageId: string, options: CommandOptions & { automatic?: true } = {}): Promise<CancelMessageResponse> {
        return this.writeCommand(sessionId, { kind: 'cancel', payload: { messageId, automatic: options.automatic } }, options)
    }

    async steerMessage(sessionId: string, messageId: string, options?: CommandOptions): Promise<SteerQueuedMessageResponse> {
        return this.writeCommand(sessionId, { kind: 'steer', payload: { messageId } }, options)
    }

    async retryIndeterminateMessage(sessionId: string, messageId: string, options?: CommandOptions): Promise<RetryIndeterminateMessageResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeRetryIndeterminateMessage } = await import('./coreSessionOps')
            return await nativeRetryIndeterminateMessage(this.nativeCore(), sessionId, messageId, { signal: options?.signal }) as unknown as RetryIndeterminateMessageResponse
        }
        return this.writeCommand(sessionId, { kind: 'retry', payload: { messageId } }, options)
    }

    /** Force re-deliver one queued row to the CLI ("send now" / ↑ affordance). */
    async deliverQueuedMessageNow(sessionId: string, messageId: string, options?: CommandOptions): Promise<DeliverQueuedMessageNowResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeDeliverQueuedMessageNow } = await import('./coreSessionOps')
            return await nativeDeliverQueuedMessageNow(this.nativeCore(), sessionId, messageId, { signal: options?.signal }) as unknown as DeliverQueuedMessageNowResponse
        }
        return this.writeCommand(sessionId, { kind: 'deliver-now', payload: { messageId } }, options)
    }

    async abortSession(sessionId: string): Promise<void> {
        // The stop keeps its own time (useStopSession): five seconds to the force, thirty-five to its failure.
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/abort`, {
            method: 'POST',
            body: JSON.stringify({}),
            timeoutMs: null
        })
    }

    /**
     * Stop a session that an abort did not stop or cannot reach. Takes an
     * offline session. `kill` is the caller's word that the session can be
     * resumed once its process is gone, so the Runner may end it.
     */
    async forceStopSession(sessionId: string, options: { kill: boolean }): Promise<ForceStopResponse> {
        return await this.request<ForceStopResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/force-stop`,
            { method: 'POST', body: JSON.stringify(options), timeoutMs: null }
        )
    }

    /**
     * Open one session again in place: the hub ends its process and starts
     * another, which is the hub's own 90s budget per session and more than an
     * ordinary write waits. Bounded all the same (see
     * `SESSION_RESTART_REQUEST_TIMEOUT_MS`): a hub that never answers is an
     * error the dialog says, not a button that stays disabled for ever.
     */
    async restartSession(
        sessionId: string,
        body: SessionRestartRequest = {},
        options?: { signal?: AbortSignal }
    ): Promise<SessionRestartResponse> {
        if (this.usesNativeCoreRoutes()) {
            void body
            const { nativeRestartSession } = await import('./coreSessionOps')
            return await nativeRestartSession(this.nativeCore(), sessionId, { signal: options?.signal })
        }
        return await this.request<SessionRestartResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/restart`,
            { method: 'POST', body: JSON.stringify(body), timeoutMs: SESSION_RESTART_REQUEST_TIMEOUT_MS, signal: options?.signal }
        )
    }

    /**
     * Restart many sessions in one run the hub carries out itself. The answer
     * says the run was started, not that it is done: it is watched through
     * `getSessionRestartRun`, which is the only way to see how it goes.
     *
     * The hub plans the run before it answers (`maintenance.ts`: the plan is
     * built, then the 202) and does the restarts behind the answer, so the
     * ordinary write timeout is the whole of the wait. A hub that never answers
     * is then an error the page can show, not a confirm dialog stuck on
     * "Starting…" with both of its buttons disabled (2026-12-11 audit).
     */
    async runSessionRestartAll(body: SessionRestartAllRequest = {}): Promise<SessionRestartRunStarted> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeRunSessionRestartAll } = await import('./coreMaintenance')
            return await nativeRunSessionRestartAll(this.nativeCore(), body)
        }
        return await this.request<SessionRestartRunStarted>(
            '/api/maintenance/sessions/restart-all',
            { method: 'POST', body: JSON.stringify(body) }
        )
    }

    /**
     * What a restart-all would do, and nothing else: the hub plans and answers
     * `{plan, counts}` without starting a run. This is what the confirm says,
     * so the count a reader is promised is the count the run acts on.
     *
     * Read on the hub's one thread, but bounded: the body carries no
     * `sessionIds` beyond the scope of the ask, and the hub answers a request
     * past 64 KiB with 413.
     */
    async previewSessionRestartAll(
        body: SessionRestartAllRequest = {},
        options?: { signal?: AbortSignal }
    ): Promise<SessionRestartPlanCounts> {
        const answer = this.usesNativeCoreRoutes()
            ? await (await import('./coreMaintenance')).nativePreviewSessionRestartAll(this.nativeCore(), body, options)
            : await this.request<{ plan?: unknown; counts: SessionRestartPlanCounts }>(
                '/api/maintenance/sessions/restart-all',
                { method: 'POST', body: JSON.stringify({ ...body, dryRun: true }), signal: options?.signal }
            )
        // The one plan, with its stale meters: the confirm's numbers and the records it can clear both come from the
        // same dry run, so a page cannot offer to clear a meter the plan would not list (2026-12-11 audit, I-4).
        const staleMeters = staleJobMetersOf(answer.plan)
        return staleMeters.length > 0 ? { ...answer.counts, staleMeters } : answer.counts
    }

    /**
     * The run of the moment in the caller's namespace: the one being watched, or
     * null. The hub answers `no-store` — a run's progress is not a page to come
     * back to — and the request asks for no copy of its own either.
     */
    async getCurrentSessionRestartRun(options?: { signal?: AbortSignal }): Promise<SessionRestartRun | null> {
        const answer = this.usesNativeCoreRoutes()
            ? await (await import('./coreMaintenance')).nativeCurrentSessionRestartRun(this.nativeCore(), options)
            : await this.request<{ current: SessionRestartRun | null }>(
                '/api/maintenance/sessions/restart-all',
                { signal: options?.signal, cache: 'no-store' }
            )
        return answer.current ?? null
    }

    /**
     * One run by id. Two answers mean the run is not here any more, and they say
     * different things: `410 Gone` with the run it remembers the end of
     * (`expiredSessionRestartRun`), and `404 run_not_found` for an id it has never
     * heard of.
     */
    async getSessionRestartRun(runId: string, options?: { signal?: AbortSignal }): Promise<SessionRestartRun> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeSessionRestartRun } = await import('./coreMaintenance')
            return await nativeSessionRestartRun(this.nativeCore(), runId, options)
        }
        return await this.request<SessionRestartRun>(
            `/api/maintenance/sessions/restart-all/${encodeURIComponent(runId)}`,
            { signal: options?.signal, cache: 'no-store' }
        )
    }

    /**
     * Stops a run: what is in flight finishes, nothing further is started. The
     * hub answers as soon as it has marked the run, so an ordinary write wait is
     * enough — and a cancel that never lands is an answer the page has to show
     * (the run is still going), not a request left hanging (2026-12-11 audit).
     */
    async cancelSessionRestartRun(runId: string): Promise<{ cancelling: true }> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeCancelSessionRestartRun } = await import('./coreMaintenance')
            return await nativeCancelSessionRestartRun(this.nativeCore(), runId)
        }
        return await this.request<{ cancelling: true }>(
            `/api/maintenance/sessions/restart-all/${encodeURIComponent(runId)}/cancel`,
            { method: 'POST', body: '{}' }
        )
    }

    async clearConversation(sessionId: string): Promise<{ sessionId: string }> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeClearConversation } = await import('./coreSessionOps')
            return await nativeClearConversation(this.nativeCore(), sessionId)
        }
        // The hub gives the agent 120s.
        return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/clear`, { method: 'POST', timeoutMs: null })
    }

    async implementCodexPlan(sessionId: string, planId: string): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeImplementCodexPlan } = await import('./coreSessions')
            await nativeImplementCodexPlan(this.nativeCore(), sessionId, { planId })
            return
        }
        // The hub gives the agent 60s.
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/codex/plan/implement`, {
            method: 'POST', body: JSON.stringify({ planId }), timeoutMs: null
        })
    }

    async branchConversation(sessionId: string, options: BranchConversationRequest): Promise<BranchConversationResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeBranchConversation } = await import('./coreSessionOps')
            return await nativeBranchConversation(this.nativeCore(), sessionId, options as unknown as Record<string, unknown>) as unknown as BranchConversationResponse
        }
        // A new session comes out of it: the hub waits up to 90s for the agent's own session to be bound to it.
        return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/branch`, {
            method: 'POST', body: JSON.stringify(options), timeoutMs: null
        })
    }

    async forkConversation(sessionId: string, messageLocalId?: string, latestCompleted = false, boundary?: ForkBoundary): Promise<{ sessionId: string }> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeForkConversation } = await import('./coreSessionOps')
            return await nativeForkConversation(this.nativeCore(), sessionId, {
                ...(latestCompleted ? { latestCompleted: true } : {}),
                ...(messageLocalId ? { messageLocalId } : {}),
                ...(boundary ? { boundary } : {})
            })
        }
        return await this.request<{ sessionId: string }>(
            `/api/sessions/${encodeURIComponent(sessionId)}/fork`,
            {
                method: 'POST',
                body: JSON.stringify({
                    ...(latestCompleted ? { latestCompleted: true } : {}),
                    ...(messageLocalId ? { messageLocalId } : {}),
                    ...(boundary ? { boundary } : {})
                }),
                // The hub gives the agent 120s and then up to 90s for the fork's session to be bound.
                timeoutMs: null
            }
        )
    }

    async forkPreview(sessionId: string, intent: 'current' | 'message' | 'rewind', messageLocalId?: string): Promise<ForkPreviewResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeForkPreview } = await import('./coreSessionOps')
            return await nativeForkPreview(this.nativeCore(), sessionId, {
                intent,
                ...(messageLocalId ? { messageLocalId } : {})
            })
        }
        return await this.request<ForkPreviewResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/fork-preview`,
            {
                method: 'POST',
                body: JSON.stringify({ intent, ...(messageLocalId ? { messageLocalId } : {}) }),
                // Of an archived fork the machine verifies the store first, which the hub gives 120s.
                timeoutMs: null
            }
        )
    }

    async rewindConversation(sessionId: string, messageLocalId: string, boundary?: ForkBoundary): Promise<{ success: true }> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeRewindConversation } = await import('./coreSessionOps')
            return await nativeRewindConversation(this.nativeCore(), sessionId, {
                messageLocalId,
                ...(boundary ? { boundary } : {})
            })
        }
        return await this.request<{ success: true }>(
            `/api/sessions/${encodeURIComponent(sessionId)}/rewind`,
            {
                method: 'POST',
                body: JSON.stringify({ messageLocalId, ...(boundary ? { boundary } : {}) }),
                // The hub gives the agent 120s.
                timeoutMs: null
            }
        )
    }

    async archiveSession(sessionId: string): Promise<void> {
        // Longer than most: before it says a session is archived the hub asks its agent to end (30s to
        // acknowledge) and its runner to prove the process is gone (a 90s budget, for a slow tree on Windows).
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/archive`, {
            method: 'POST',
            body: JSON.stringify({}),
            timeoutMs: 120_000
        })
    }

    async acknowledgeModelError(sessionId: string, eventId: string): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeAcknowledgeModelError } = await import('./coreSessionOps')
            await nativeAcknowledgeModelError(this.nativeCore(), sessionId, { eventId })
            return
        }
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/model-error/acknowledge`, {
            method: 'POST',
            body: JSON.stringify({ eventId })
        })
    }

    async bridgeModelError(
        sessionId: string,
        eventId: string,
        options?: RequestSignalOptions
    ): Promise<{ ok: boolean; reason?: string }> {
        const path = `/api/sessions/${encodeURIComponent(sessionId)}/model-error/bridge`
        if (this.usesNativeCoreRoutes()) {
            void eventId
            void options
            return { ok: false, reason: 'Model error bridging is not available in core mode' }
        }
        if (isCoreModeEnabled()) {
            // Direct fetch would bypass the core facade and reach the old hub;
            // the Rust hub has no model-error bridge yet (safe ok:false result).
            return await this.request<{ ok: boolean; reason?: string }>(path, {
                method: 'POST',
                body: JSON.stringify({ eventId }),
                ...(options?.signal ? { signal: options.signal } : {}),
                ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {})
            })
        }
        const waitMs = options?.timeoutMs !== undefined ? options.timeoutMs : WRITE_REQUEST_TIMEOUT_MS
        const tryOnce = async (overrideToken: string | null, waitSignal?: AbortSignal): Promise<Response> => {
            const headers = new Headers({ 'content-type': 'application/json' })
            const liveToken = this.getToken ? this.getToken() : null
            const authToken = overrideToken ?? liveToken ?? this.token
            if (authToken) {
                headers.set('authorization', `Bearer ${authToken}`)
            }
            return fetchThroughAuthProxy(this.buildUrl(path), {
                method: 'POST',
                headers,
                body: JSON.stringify({ eventId }),
                ...(waitSignal ? { signal: waitSignal } : {})
            })
        }

        const runAttempt = async (overrideToken: string | null): Promise<Response> => {
            const wait = beginWait(options?.signal, waitMs)
            try {
                const res = await tryOnce(overrideToken, wait.signal)
                if (res.status === 401 && overrideToken === null && this.onUnauthorized) {
                    wait.stopWaiting()
                    const refreshed = await this.onUnauthorized()
                    if (refreshed) {
                        this.token = refreshed
                        return await runAttempt(refreshed)
                    }
                }
                return res
            } catch (error) {
                if (wait.gaveUp()) throw new ApiTimeoutError('POST', waitMs as number)
                throw error
            } finally {
                wait.stopWaiting()
            }
        }

        const res = await runAttempt(null)
        if (res.status === 401) {
            throw new Error(SESSION_EXPIRED_MESSAGE)
        }

        const text = await res.text()
        let body: { ok?: boolean; reason?: string; error?: string } | null = null
        try {
            body = text ? JSON.parse(text) as { ok?: boolean; reason?: string; error?: string } : null
        } catch {
            body = null
        }

        if (res.status === 409 && body && typeof body.ok === 'boolean') {
            return { ok: body.ok, reason: body.reason }
        }

        if (!res.ok) {
            const detail = body?.error ?? text
            throw new ApiError(
                `HTTP ${res.status} ${res.statusText}: ${detail}`,
                res.status,
                undefined,
                detail || undefined
            )
        }

        // A 2xx that is not the hub's `{ ok }` envelope never reached the hub:
        // an auth gateway can answer with an HTML sign-in page at status 200.
        // Reporting ok:true there makes SessionChat latch the event as pending,
        // leaving "Bridging…" disabled forever while no CLI request was made.
        if (!body || typeof body.ok !== 'boolean') {
            throw new ApiError(
                `HTTP ${res.status} ${res.statusText}: unexpected bridge response`,
                res.status,
                undefined,
                text || undefined
            )
        }

        return { ok: body.ok, reason: body.reason }
    }

    async setModelErrorAutoBridge(sessionId: string, enabled: boolean): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeSetModelErrorAutoBridge } = await import('./coreSessionOps')
            await nativeSetModelErrorAutoBridge(this.nativeCore(), sessionId, { enabled })
            return
        }
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/model-error/auto-bridge-setting`, {
            method: 'POST',
            body: JSON.stringify({ enabled })
        })
    }

    async reopenSession(sessionId: string): Promise<ReopenSessionResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeReopenSession } = await import('./coreSessionOps')
            return await nativeReopenSession(this.nativeCore(), sessionId)
        }
        // A process has to start: the hub gives the spawn 30s (60s for Codex) and then up to 60s more for it to be ready.
        return await this.request<ReopenSessionResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/reopen`,
            { method: 'POST', body: JSON.stringify({}), timeoutMs: null }
        )
    }

    /**
     * Migrate a legacy stream-json Cursor session to ACP. See tiann/hapi#824.
     *
     * Refusals (e.g. running session, missing on-disk store, target collision)
     * are returned as structured `{ok: false, reason, message}` outcomes
     * rather than thrown - the UI surfaces the reason to the operator and the
     * underlying state on disk is unchanged.
     *
     * 401s trigger the same onUnauthorized refresh path as the shared
     * `request()` helper so an expired JWT silently re-auths instead of
     * hard-failing the migration dialog (Codex review #34 P2).
     */
    async migrateCursorSessionToAcp(
        sessionId: string,
        body: CursorMigrateToAcpRequest = {},
        options?: RequestSignalOptions
    ): Promise<CursorMigrateOutcome> {
        const path = `/api/sessions/${encodeURIComponent(sessionId)}/migrate-to-acp`
        if (this.usesNativeCoreRoutes()) {
            void body
            void options
            return {
                ok: false,
                sessionId,
                reason: 'no_legacy_store_on_disk',
                message: 'Cursor session migration is not available in core mode',
                durationMs: 0
            }
        }
        if (isCoreModeEnabled()) {
            // Route through the facade (structured refusal) rather than the
            // legacy direct fetch, which would hit the old hub.
            return await this.request<CursorMigrateOutcome>(path, {
                method: 'POST',
                body: JSON.stringify(body),
                ...(options?.signal ? { signal: options.signal } : {}),
                ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {})
            })
        }
        const waitMs = options?.timeoutMs !== undefined ? options.timeoutMs : WRITE_REQUEST_TIMEOUT_MS
        const tryOnce = async (overrideToken: string | null, waitSignal?: AbortSignal): Promise<Response> => {
            const headers = new Headers({ 'content-type': 'application/json' })
            const liveToken = this.getToken ? this.getToken() : null
            const authToken = overrideToken ?? liveToken ?? this.token
            if (authToken) {
                headers.set('authorization', `Bearer ${authToken}`)
            }
            return fetchThroughAuthProxy(this.buildUrl(path), {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                ...(waitSignal ? { signal: waitSignal } : {})
            })
        }

        const runAttempt = async (overrideToken: string | null): Promise<Response> => {
            const wait = beginWait(options?.signal, waitMs)
            try {
                const res = await tryOnce(overrideToken, wait.signal)
                if (res.status === 401 && overrideToken === null && this.onUnauthorized) {
                    wait.stopWaiting()
                    const refreshed = await this.onUnauthorized()
                    if (refreshed) {
                        this.token = refreshed
                        return await runAttempt(refreshed)
                    }
                }
                return res
            } catch (error) {
                if (wait.gaveUp()) throw new ApiTimeoutError('POST', waitMs as number)
                throw error
            } finally {
                wait.stopWaiting()
            }
        }

        const res = await runAttempt(null)
        if (res.status === 401) {
            throw new Error(SESSION_EXPIRED_MESSAGE)
        }
        const text = await res.text()
        let parsed: CursorMigrateOutcome | null = null
        try {
            parsed = text ? JSON.parse(text) as CursorMigrateOutcome : null
        } catch {
            parsed = null
        }
        if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
            return parsed
        }
        throw new Error(`HTTP ${res.status} ${res.statusText}: ${text}`)
    }

    async switchSession(sessionId: string): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeSwitchSession } = await import('./coreSessionOps')
            await nativeSwitchSession(this.nativeCore(), sessionId, {})
            return
        }
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/switch`, {
            method: 'POST',
            body: JSON.stringify({})
        })
    }

    async setPermissionMode(sessionId: string, mode: PermissionMode): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeSetSessionPermissionMode } = await import('./coreSessions')
            await nativeSetSessionPermissionMode(this.nativeCore(), sessionId, { mode })
            return
        }
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/permission-mode`, {
            method: 'POST',
            body: JSON.stringify({ mode })
        })
    }

    async setCollaborationMode(sessionId: string, mode: CodexCollaborationMode): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeSetSessionCollaborationMode } = await import('./coreSessions')
            await nativeSetSessionCollaborationMode(this.nativeCore(), sessionId, { mode })
            return
        }
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/collaboration-mode`, {
            method: 'POST',
            body: JSON.stringify({ mode })
        })
    }

    async setModel(
        sessionId: string,
        model: { provider: string; modelId: string } | string | null,
        options?: CommandOptions & { effort?: string | null }
    ): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeSetSessionModel } = await import('./coreSessions')
            await nativeSetSessionModel(this.nativeCore(), sessionId, { model, effort: options?.effort }, { signal: options?.signal })
            return
        }
        await this.writeCommand(sessionId, { kind: 'model', payload: { model, effort: options?.effort } }, options)
    }

    // Not a model pick: the hub sends this config to the session's process at once, waits for it as long as the page does
    // (`DEFAULT_RPC_TIMEOUT_MS` = `WRITE_REQUEST_TIMEOUT_MS`), and nothing is restarted for it.
    async setModelReasoningEffort(sessionId: string, modelReasoningEffort: string | null): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeSetSessionModelReasoningEffort } = await import('./coreSessions')
            await nativeSetSessionModelReasoningEffort(this.nativeCore(), sessionId, { modelReasoningEffort })
            return
        }
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/model-reasoning-effort`, {
            method: 'POST',
            body: JSON.stringify({ modelReasoningEffort })
        })
    }

    // Not a model pick either; see `setModelReasoningEffort`.
    async setEffort(sessionId: string, effort: string | null): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeSetSessionModelReasoningEffort } = await import('./coreSessions')
            await nativeSetSessionModelReasoningEffort(this.nativeCore(), sessionId, { effort })
            return
        }
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/effort`, {
            method: 'POST',
            body: JSON.stringify({ effort })
        })
    }

    async setServiceTier(sessionId: string, serviceTier: string | null): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            void sessionId
            void serviceTier
            await (await import('./coreSessions')).nativeSetSessionServiceTier()
            return
        }
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/service-tier`, {
            method: 'POST',
            body: JSON.stringify({ serviceTier })
        })
    }

    async approvePermission(
        sessionId: string,
        requestId: string,
        modeOrOptions?: 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan' | {
            mode?: 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan'
            allowTools?: string[]
            decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
            answers?: Record<string, string[]> | Record<string, { answers: string[] }>
        }
    ): Promise<void> {
        const body = typeof modeOrOptions === 'string' || modeOrOptions === undefined
            ? { mode: modeOrOptions }
            : modeOrOptions
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}/approve`, {
            method: 'POST',
            body: JSON.stringify(body)
        })
    }

    async denyPermission(
        sessionId: string,
        requestId: string,
        options?: {
            decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
        }
    ): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}/deny`, {
            method: 'POST',
            body: JSON.stringify(options ?? {})
        })
    }

    async getMachines(options?: { signal?: AbortSignal }): Promise<MachinesResponse> {
        return await this.request<MachinesResponse>('/api/machines', options)
    }

    /** Pass an empty string to clear the custom name and fall back to the hostname. */
    async renameMachine(machineId: string, displayName: string): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeRenameMachine } = await import('./coreSessionOps')
            await nativeRenameMachine(this.nativeCore(), machineId, { displayName })
            return
        }
        await this.request(`/api/machines/${encodeURIComponent(machineId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ displayName })
        })
    }

    async getSqliteStorageUsage(options?: { signal?: AbortSignal }): Promise<SqliteStorageUsageResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeSqliteStorageUsage } = await import('./coreSettingsSafe')
            return nativeSqliteStorageUsage()
        }
        return await this.request<SqliteStorageUsageResponse>('/api/storage/sqlite', options)
    }

    async getHubSettings(options?: { signal?: AbortSignal }): Promise<HubSettingsResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeGetHubSettings } = await import('./coreSettings')
            return await nativeGetHubSettings(this.nativeCore(), options)
        }
        return await this.request<HubSettingsResponse>('/api/hub-settings', options)
    }

    async updateHubSettings(settings: UpdateHubSettingsRequest): Promise<HubSettingsResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeUpdateHubSettings } = await import('./coreSettings')
            return await nativeUpdateHubSettings(this.nativeCore(), settings)
        }
        return await this.request<HubSettingsResponse>('/api/hub-settings', {
            method: 'PUT',
            body: JSON.stringify(settings)
        })
    }

    async getAgentModelConfig(options?: { signal?: AbortSignal }): Promise<AgentModelConfigStatusResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeAgentModelConfig } = await import('./coreSettingsSafe')
            return await nativeAgentModelConfig()
        }
        return await this.request<AgentModelConfigStatusResponse>('/api/agent-model-config', options)
    }

    async updateAgentModelConfig(
        payload: UpdateAgentModelConfigRequest
    ): Promise<AgentModelConfigStatusResponse> {
        if (this.usesNativeCoreRoutes()) {
            void payload
            const { nativeAgentModelConfig } = await import('./coreSettingsSafe')
            return nativeAgentModelConfig()
        }
        return await this.request<AgentModelConfigStatusResponse>('/api/agent-model-config', {
            method: 'PUT',
            body: JSON.stringify(payload)
        })
    }

    /** Asks every online runner what saving `payload` would change there. Nothing is saved. */
    async previewAgentModelConfig(payload: UpdateAgentModelConfigRequest): Promise<PreviewAgentModelConfigResponse> {
        return await this.request<PreviewAgentModelConfigResponse>('/api/agent-model-config/preview', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async inspectAgentModelConfig(machineId: string): Promise<InspectAgentModelConfigResponse> {
        return await this.request<InspectAgentModelConfigResponse>(
            `/api/agent-model-config/machines/${encodeURIComponent(machineId)}/inspect`
        )
    }

    async reapplyAgentModelConfig(machineId: string): Promise<ReapplyAgentModelConfigResponse> {
        return await this.request<ReapplyAgentModelConfigResponse>(
            `/api/agent-model-config/machines/${encodeURIComponent(machineId)}/reapply`,
            { method: 'POST' }
        )
    }
}
