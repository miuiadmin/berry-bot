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

export * from './clientTypes'
import { ApiError, ApiTimeoutError, READ_REQUEST_TIMEOUT_MS, beginWait, directoryPaths, explicitCode } from './clientTypes'
import type { AgentDirectoryRequest, ApiRequestInit, DirectoryOptions, RequestSignalOptions, SessionJobObservation, TransferProgress } from './clientTypes'
import { ApiClientActions } from './clientActions'

export class ApiClient extends ApiClientActions {
    async updateModelCatalogModel(
        modelId: string,
        payload: UpdateModelCatalogModelRequest
    ): Promise<ModelCatalogStatusResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreCatalogStatus(
                'PATCH',
                `/api/v1/model-catalog/models/${encodeURIComponent(modelId)}`,
                { body: payload }
            )
        }
        return await this.request<ModelCatalogStatusResponse>(
            `/api/model-catalog/models/${encodeURIComponent(modelId)}`,
            {
                method: 'PATCH',
                body: JSON.stringify(payload),
            }
        )
    }

    async setModelCatalogModelsShown(payload: SetModelCatalogModelsShownRequest): Promise<ModelCatalogStatusResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreCatalogStatus('POST', '/api/v1/model-catalog/models/shown', { body: payload })
        }
        return await this.request<ModelCatalogStatusResponse>('/api/model-catalog/models/shown', {
            method: 'POST',
            body: JSON.stringify(payload),
        })
    }

    /** Reads a gateway's model list again; without `machineId` the hub picks a machine that can reach it. */
    async discoverModelCatalogSource(
        sourceId: string,
        options?: { machineId?: string }
    ): Promise<ModelCatalogStatusResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreCatalogStatus(
                'POST',
                `/api/v1/model-catalog/sources/${encodeURIComponent(sourceId)}/discover`,
                { body: options ?? {}, timeoutMs: 60_000 }
            )
        }
        return await this.request<ModelCatalogStatusResponse>(
            `/api/model-catalog/sources/${encodeURIComponent(sourceId)}/discover`,
            {
                method: 'POST',
                body: JSON.stringify(options ?? {}),
                timeoutMs: 60_000,
            }
        )
    }

    /** Reads every machine that is online again, from the page: the list is what they have now. */
    async recollectModelCatalog(): Promise<ModelCatalogStatusResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreCatalogStatus('POST', '/api/v1/model-catalog/collect', { body: {}, timeoutMs: 180_000 })
        }
        return await this.request<ModelCatalogStatusResponse>('/api/model-catalog/collect', {
            method: 'POST',
            body: '{}',
            timeoutMs: 180_000,
        })
    }

    async recollectModelCatalogMachine(machineId: string): Promise<ModelCatalogStatusResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreCatalogStatus(
                'POST',
                `/api/v1/model-catalog/machines/${encodeURIComponent(machineId)}/collect`,
                { body: {}, timeoutMs: 65_000 }
            )
        }
        return await this.request<ModelCatalogStatusResponse>(
            `/api/model-catalog/machines/${encodeURIComponent(machineId)}/collect`,
            {
                method: 'POST',
                body: '{}',
                timeoutMs: 65_000,
            }
        )
    }

    async probeModelCatalogMachine(machineId: string): Promise<ModelCatalogStatusResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreCatalogStatus(
                'POST',
                `/api/v1/model-catalog/machines/${encodeURIComponent(machineId)}/probe`,
                { body: {}, timeoutMs: 60_000 }
            )
        }
        return await this.request<ModelCatalogStatusResponse>(
            `/api/model-catalog/machines/${encodeURIComponent(machineId)}/probe`,
            {
                method: 'POST',
                body: '{}',
                timeoutMs: 60_000,
            }
        )
    }

    /**
     * Changes a gateway's address. The hub refuses (409, `gateway-exists`) while another gateway
     * already has that address.
     */
    async setModelCatalogSourceAddress(sourceId: string, baseUrl: string): Promise<ModelCatalogStatusResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreCatalogStatus(
                'PATCH',
                `/api/v1/model-catalog/sources/${encodeURIComponent(sourceId)}`,
                { body: { baseUrl } }
            )
        }
        return await this.request<ModelCatalogStatusResponse>(
            `/api/model-catalog/sources/${encodeURIComponent(sourceId)}`,
            {
                method: 'PATCH',
                body: JSON.stringify({ baseUrl }),
            }
        )
    }

    /** Deletes a gateway and its models; the hub refuses (409, `gateway-in-use`) while a machine holds its key. */
    async deleteModelCatalogSource(sourceId: string): Promise<ModelCatalogStatusResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreCatalogStatus(
                'DELETE',
                `/api/v1/model-catalog/sources/${encodeURIComponent(sourceId)}`
            )
        }
        return await this.request<ModelCatalogStatusResponse>(
            `/api/model-catalog/sources/${encodeURIComponent(sourceId)}`,
            { method: 'DELETE' }
        )
    }

    /** Forgets a machine's record in the list (one the hub no longer knows). */
    async deleteModelCatalogMachine(machineId: string): Promise<ModelCatalogStatusResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreCatalogStatus(
                'DELETE',
                `/api/v1/model-catalog/machines/${encodeURIComponent(machineId)}`
            )
        }
        return await this.request<ModelCatalogStatusResponse>(
            `/api/model-catalog/machines/${encodeURIComponent(machineId)}`,
            { method: 'DELETE' }
        )
    }

    /** The owner confirmed that the list could not be read; only then does the hub write into a new list. */
    async acknowledgeModelCatalogUnreadable(): Promise<ModelCatalogStatusResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreCatalogStatus('POST', '/api/v1/model-catalog/unreadable/acknowledge', { body: {} })
        }
        return await this.request<ModelCatalogStatusResponse>('/api/model-catalog/unreadable/acknowledge', {
            method: 'POST',
            body: '{}',
        })
    }

    /** Deletes a model of the list. */
    async deleteModelCatalogModel(modelId: string): Promise<ModelCatalogStatusResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreCatalogStatus(
                'DELETE',
                `/api/v1/model-catalog/models/${encodeURIComponent(modelId)}`
            )
        }
        return await this.request<ModelCatalogStatusResponse>(
            `/api/model-catalog/models/${encodeURIComponent(modelId)}`,
            { method: 'DELETE' }
        )
    }

    async deleteModelCatalog(): Promise<ModelCatalogStatusResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreCatalogStatus('DELETE', '/api/v1/model-catalog')
        }
        return await this.request<ModelCatalogStatusResponse>('/api/model-catalog', {
            method: 'DELETE',
        })
    }

    async getUsageSummary(
        range: '7d' | '30d' | 'all' = '7d',
        timeZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        options?: { signal?: AbortSignal }
    ): Promise<UsageSummaryResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeUsageSummary } = await import('./coreSettings')
            return await nativeUsageSummary(this.nativeCore(), range, options)
        }
        const params = new URLSearchParams({
            range,
            timeZone
        })
        return await this.request<UsageSummaryResponse>(`/api/usage/summary?${params.toString()}`, options)
    }

    async getUsageQuotas(refresh?: boolean, options?: { signal?: AbortSignal }): Promise<UsageQuotasResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeUsageQuotas } = await import('./coreSettingsSafe')
            return nativeUsageQuotas(this.nativeCore())
        }
        return await this.request<UsageQuotasResponse>(`/api/usage/quotas${refresh ? '?refresh=1' : ''}`, options)
    }

    async getMachineAgentQuotas(machineId: string, refresh?: boolean, options?: { signal?: AbortSignal }): Promise<AgentQuotasResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeMachineAgentQuotas } = await import('./coreSettingsSafe')
            return nativeMachineAgentQuotas(this.nativeCore())
        }
        return await this.request<AgentQuotasResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/agent-quotas${refresh ? '?refresh=1' : ''}`,
            options
        )
    }

    async restartMachineRunner(machineId: string): Promise<{ message: string }> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeRestartMachineRunner } = await import('./coreMaintenance')
            return await nativeRestartMachineRunner(this.nativeCore(), machineId)
        }
        return await this.request<{ message: string }>(
            `/api/machines/${encodeURIComponent(machineId)}/restart-runner`,
            { method: 'POST', body: '{}' }
        )
    }

    /**
     * One machine's recovery items as the hub's coordinator holds them (`GET /api/machines/:id/recovery`):
     * a read-only report of what is still owed to that machine's sessions — asking for it starts
     * nothing. A hub from before the route answers `404`, which is "this hub cannot say", never
     * "nothing is outstanding": the caller must not turn that into a zero-count success.
     */
    /**
     * The devices this hub cannot upgrade over the wire, with the command that fixes each. `no-store`: a version change
     * is exactly what makes a row appear, and a cached answer would hide it.
     */
    async getAttendedUpgrades(options?: { signal?: AbortSignal }): Promise<AttendedUpgradesResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeAttendedUpgrades } = await import('./coreSettingsSafe')
            return await nativeAttendedUpgrades(this.nativeCore(), options)
        }
        return await this.request('/api/machines/attended-upgrade', { signal: options?.signal, cache: 'no-store' })
    }

    async getMachineRecovery(
        machineId: string,
        options?: { signal?: AbortSignal }
    ): Promise<MachineRecoveryResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeMachineRecovery } = await import('./coreSettingsSafe')
            return await nativeMachineRecovery(this.nativeCore(), machineId, options)
        }
        return await this.request(
            `/api/machines/${encodeURIComponent(machineId)}/recovery`,
            { signal: options?.signal, cache: 'no-store' }
        )
    }

    async upgradeMachineRunner(
        machineId: string,
        request: UpgradeRunnerRequest = {},
        options?: { signal?: AbortSignal }
    ): Promise<UpgradeRunnerResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeUpgradeRunner } = await import('./coreMaintenance')
            return await nativeUpgradeRunner(this.nativeCore(), machineId, request)
        }
        return await this.request<UpgradeRunnerResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/upgrade-runner`,
            {
                method: 'POST',
                body: JSON.stringify(request),
                timeoutMs: 185_000,
                signal: options?.signal,
            }
        )
    }

    /**
     * The Core's own upgrade, owner-only: `check` reads the target the signed
     * manifest names; without it the mode (`idle` waits for a quiet window,
     * `forced` stops the busy conversations) starts one upgrade.
     */
    async hubUpgrade(
        request: HubUpgradeRequest,
        options?: { signal?: AbortSignal }
    ): Promise<HubUpgradeStatus> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeHubUpgrade } = await import('./coreMaintenance')
            return await nativeHubUpgrade(this.nativeCore(), request)
        }
        return await this.request<HubUpgradeStatus>(
            '/api/maintenance/hub-upgrade',
            {
                method: 'POST',
                body: JSON.stringify(request),
                timeoutMs: 60_000,
                signal: options?.signal,
            }
        )
    }

    /**
     * One upgrade's progress: live while it runs, the executor's status file
     * across the restart, the last receipt after it. A request that fails while
     * the Core is switching is the "switching" signal, not an error to surface.
     */
    async hubUpgradeStatus(options?: { signal?: AbortSignal }): Promise<HubUpgradeStatus> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeHubUpgradeStatus } = await import('./coreMaintenance')
            return await nativeHubUpgradeStatus(this.nativeCore())
        }
        return await this.request<HubUpgradeStatus>('/api/maintenance/hub-upgrade', {
            cache: 'no-store',
            signal: options?.signal,
        })
    }

    /** Takes back an idle upgrade that is still only waiting. */
    async cancelHubUpgrade(options?: { signal?: AbortSignal }): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeCancelHubUpgrade } = await import('./coreMaintenance')
            return await nativeCancelHubUpgrade()
        }
        await this.request<unknown>('/api/maintenance/hub-upgrade/cancel', {
            method: 'POST',
            signal: options?.signal,
        })
    }

    async dbPruneStatus(options?: { signal?: AbortSignal }): Promise<DbPruneStatus> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeDbPruneStatus } = await import('./coreMaintenance')
            return await nativeDbPruneStatus(this.nativeCore())
        }
        return await this.request<DbPruneStatus>('/api/maintenance/db-prune', {
            cache: 'no-store',
            signal: options?.signal,
        })
    }

    async dbPruneDryRun(
        request: Omit<DbPruneRunRequest, 'dryRun'> = {},
        options?: { signal?: AbortSignal }
    ): Promise<DbPruneDryRunResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeDbPruneDryRun } = await import('./coreMaintenance')
            return await nativeDbPruneDryRun(request)
        }
        return await this.request<DbPruneDryRunResponse>('/api/maintenance/db-prune', {
            method: 'POST',
            body: JSON.stringify({ ...request, dryRun: true }),
            timeoutMs: 60_000,
            signal: options?.signal,
        })
    }

    async dbPruneStart(
        request: Omit<DbPruneRunRequest, 'dryRun'> = {},
        options?: { signal?: AbortSignal }
    ): Promise<{ started: true; runId: string; status: DbPruneStatus }> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeDbPruneStart } = await import('./coreMaintenance')
            return await nativeDbPruneStart(this.nativeCore())
        }
        return await this.request<{ started: true; runId: string; status: DbPruneStatus }>('/api/maintenance/db-prune', {
            method: 'POST',
            body: JSON.stringify({ ...request, dryRun: false }),
            timeoutMs: 60_000,
            signal: options?.signal,
        })
    }

    async cancelDbPrune(options?: { signal?: AbortSignal }): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeCancelDbPrune } = await import('./coreMaintenance')
            return await nativeCancelDbPrune()
        }
        await this.request<unknown>('/api/maintenance/db-prune/cancel', {
            method: 'POST',
            signal: options?.signal,
        })
    }

    async listMachineDirectory(
        machineId: string,
        path: string,
        options?: { includeHidden?: boolean }
    ): Promise<MachineListDirectoryResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeListMachineDirectory } = await import('./coreMachine')
            return await nativeListMachineDirectory(this.nativeCore(), machineId, path, options?.includeHidden === true)
        }
        return await this.request<MachineListDirectoryResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/list-directory`,
            {
                method: 'POST',
                body: JSON.stringify({ path, includeHidden: options?.includeHidden === true })
            }
        )
    }

    async getMachineAgentAvailability(machineId: string, options?: { signal?: AbortSignal }): Promise<AgentAvailabilityResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeGetMachineAgentAvailability } = await import('./coreSessions')
            return await nativeGetMachineAgentAvailability(this.nativeCore(), machineId, options)
        }
        return await this.request<AgentAvailabilityResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/agent-availability`,
            options
        )
    }

    async checkMachinePathsExists(
        machineId: string,
        paths: string[]
    ): Promise<MachinePathsExistsResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeCheckMachinePathsExists } = await import('./coreMachine')
            return await nativeCheckMachinePathsExists(this.nativeCore(), machineId, paths)
        }
        return await this.request<MachinePathsExistsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/paths/exists`,
            {
                method: 'POST',
                body: JSON.stringify({ paths })
            }
        )
    }

    /** Persisted writes are scoped more narrowly than cosmetic namespace preferences. */
    getOperationScope(): string | null {
        const scope = this.getReadStateScope()
        if (!scope) return null
        const parts = this.getAuthToken()?.split('.')
        if (!parts) return null
        if (parts.length !== 3) return scope
        try {
            const payload = parts[1]!.replace(/-/g, '+').replace(/_/g, '/')
            const uid = JSON.parse(atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, '='))).uid
            return Number.isSafeInteger(uid) ? JSON.stringify([scope, uid]) : null
        } catch { return null }
    }

    async getSpawnReceipt(machineId: string, requestId: string): Promise<SpawnResponse> {
        const token = this.getAuthToken()
        if (!token) throw new Error('Authentication required')
        const identity = { token, origin: this.getActiveTransportOrigin() }
        const result = this.usesNativeCoreRoutes()
            ? await (await import('./coreSessions')).nativeGetSpawnReceipt(this.nativeCore(), requestId)
            : await this.request<SpawnResponse>(
                `/api/machines/${encodeURIComponent(machineId)}/spawn/${encodeURIComponent(requestId)}`,
                { method: 'GET', cache: 'no-store', commandIdentity: identity }
            )
        if (!this.sameCommandIdentity(identity)) throw new Error('Account changed during session recovery')
        if (result?.type === 'success' && typeof result.sessionId === 'string' && result.sessionId.trim()) return result
        if (result?.type === 'error' && typeof result.message === 'string') return result
        throw new Error('Invalid session creation receipt')
    }

    async spawnSession(
        machineId: string,
        directory: string,
        agent?: AgentFlavor,
        model?: string,
        modelReasoningEffort?: string,
        yolo?: boolean,
        sessionType?: 'simple' | 'worktree',
        worktreeName?: string,
        effort?: string,
        permissionMode?: PermissionMode,
        serviceTier?: 'fast' | 'standard',
        collaborationMode?: CodexCollaborationMode,
        copilotAgentMode?: CopilotAgentMode,
        startingMode?: 'remote' | 'pty',
        requestId: string = randomId()
    ): Promise<SpawnResponse> {
        // A process has to start: the hub gives the spawn 30s (60s for Codex) and then up to 15s for the session to come up.
        const token = this.getAuthToken()
        if (!token) throw new Error('Authentication required')
        const identity = { token, origin: this.getActiveTransportOrigin() }
        const body = {
            directory,
            agent,
            model,
            modelReasoningEffort,
            yolo,
            sessionType,
            worktreeName,
            effort,
            permissionMode,
            serviceTier,
            collaborationMode,
            copilotAgentMode,
            startingMode,
            requestId
        }
        const result = this.usesNativeCoreRoutes()
            ? await (await import('./coreSessions')).nativeSpawnSession(this.nativeCore(), machineId, body)
            : await this.request<SpawnResponse>(`/api/machines/${encodeURIComponent(machineId)}/spawn`, {
                method: 'POST',
                timeoutMs: 90_000,
                commandIdentity: identity,
                body: JSON.stringify(body)
            })
        if (!this.sameCommandIdentity(identity)) throw new Error('Account changed during session creation')
        return result
    }

    private checkDirectoryRead(generation: number, options?: DirectoryOptions): void {
        options?.signal?.throwIfAborted()
        if (generation !== this.agentDirectoryGeneration()) throw new Error('Agent directory identity changed')
    }

    private async scopedDirectoryRead<T>(path: string, generation: number, options?: DirectoryOptions, malformedJsonAsNull = false): Promise<T> {
        const payload = await this.request<T>(path, {
            signal: options?.signal, timeoutMs: options?.timeoutMs, malformedJsonAsNull,
            onDispatch: (token) => {
                this.checkDirectoryRead(generation, options)
                if (token !== this.directoryScope?.token) throw new Error('Agent directory identity changed')
            }
        })
        this.checkDirectoryRead(generation, options)
        return payload
    }

    private async directoryPayload(path: string, generation: number, options?: DirectoryOptions): Promise<unknown> {
        // A withdrawn rollout stays on the old read surface until the next bootstrap.
        // Keep the identity generation alive to fence the fallback already in flight.
        if (this.directoryUnavailable) return null
        try {
            return await this.scopedDirectoryRead<unknown>(path, generation, options, true)
        } catch (error) {
            if (!explicitCode(error, 409, 'agent_directory_unavailable')) throw error
            this.checkDirectoryRead(generation, options)
            this.directoryUnavailable = true
            return null
        }
    }

    async getAgentProfile(sessionId: string, flavor: string, options?: DirectoryOptions): Promise<AgentProfile | null> {
        const generation = this.agentDirectoryGeneration()
        if (!generation) return null
        const payload = await this.directoryPayload(`/api/sessions/${encodeURIComponent(sessionId)}/agent-profile`, generation, options)
        if (payload == null) return null
        const { AgentProfileSchema } = await import('@berry/protocol/agentDirectory')
        this.checkDirectoryRead(generation, options)
        const profile = AgentProfileSchema.safeParse(payload).data
        return profile?.sessionId === sessionId && profile.flavor === flavor ? profile : null
    }

    /** Null means unnegotiated, explicitly unavailable or malformed. Other failures propagate. */
    async getAgentDirectory(target: AgentDirectoryRequest, options?: DirectoryOptions): Promise<AgentDirectory | null> {
        const generation = this.agentDirectoryGeneration()
        if (!generation) return null
        const payload = await this.directoryPayload(directoryPaths(target).directory, generation, options)
        if (payload == null) return null
        const { AgentDirectorySchema } = await import('@berry/protocol/agentDirectory')
        this.checkDirectoryRead(generation, options)
        const directory = AgentDirectorySchema.safeParse(payload).data
        return directory && directory.scope === target.scope && directory.id === target.id
            && directory.flavor === target.flavor && directory.section === target.section ? directory : null
    }

    private async readDirectory<T>(target: AgentDirectoryRequest, options?: DirectoryOptions): Promise<T> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeGetFlavorModels } = await import('./coreSessions')
            return await nativeGetFlavorModels(
                this.nativeCore(),
                target.scope,
                target.id,
                target.flavor,
                target.section,
                { signal: options?.signal ?? undefined }
            ) as T
        }
        const generation = this.agentDirectoryGeneration()
        if (generation) {
            const directory = await this.getAgentDirectory(target, options)
            if (directory) {
                const { restoreAgentDirectory } = await import('@berry/protocol/agentDirectory')
                this.checkDirectoryRead(generation, options)
                return restoreAgentDirectory(directory) as T
            }
            return this.scopedDirectoryRead<T>(directoryPaths(target).legacy, generation, options)
        }
        return this.request<T>(directoryPaths(target).legacy, { signal: options?.signal, timeoutMs: options?.timeoutMs })
    }

    async getMachineAgyModels(
        machineId: string,
        options?: DirectoryOptions & { refresh?: boolean }
    ): Promise<AgyModelsResponse> {
        return this.readDirectory<AgyModelsResponse>(
            { scope: 'machine', id: machineId, flavor: 'agy', section: 'models', refresh: options?.refresh }, options
        )
    }

    async getMachineClaudeModels(machineId: string, options?: DirectoryOptions): Promise<ClaudeModelsResponse> {
        return this.readDirectory<ClaudeModelsResponse>(
            { scope: 'machine', id: machineId, flavor: 'claude', section: 'models' }, options
        )
    }

    async getMachineDshModels(machineId: string, options?: DirectoryOptions): Promise<DshModelsResponse> {
        return this.readDirectory<DshModelsResponse>(
            { scope: 'machine', id: machineId, flavor: 'dsh', section: 'models' }, options
        )
    }

    async getMachinePiModels(machineId: string, options?: DirectoryOptions): Promise<PiModelsResponse> {
        return this.readDirectory<PiModelsResponse>(
            { scope: 'machine', id: machineId, flavor: 'pi', section: 'models' }, options
        )
    }

    async getMachineCodexModels(machineId: string, options?: DirectoryOptions): Promise<CodexModelsResponse> {
        return this.readDirectory<CodexModelsResponse>(
            { scope: 'machine', id: machineId, flavor: 'codex', section: 'models' }, options
        )
    }

    async getSessionCodexModels(sessionId: string, options?: DirectoryOptions): Promise<CodexModelsResponse> {
        return this.readDirectory<CodexModelsResponse>(
            { scope: 'session', id: sessionId, flavor: 'codex', section: 'models' }, options
        )
    }

    async getSessionOpencodeModels(sessionId: string, options?: DirectoryOptions): Promise<OpencodeModelsResponse> {
        return this.readDirectory<OpencodeModelsResponse>(
            { scope: 'session', id: sessionId, flavor: 'opencode', section: 'models' }, options
        )
    }

    async getSessionOpencodeReasoningEffortOptions(sessionId: string, options?: DirectoryOptions): Promise<OpencodeReasoningEffortResponse> {
        return this.readDirectory<OpencodeReasoningEffortResponse>(
            { scope: 'session', id: sessionId, flavor: 'opencode', section: 'efforts' }, options
        )
    }

    async getSessionCursorModels(sessionId: string, options?: DirectoryOptions): Promise<CursorModelsResponse> {
        return this.readDirectory<CursorModelsResponse>(
            { scope: 'session', id: sessionId, flavor: 'cursor', section: 'models' }, options
        )
    }

    /** Generic Pi session endpoint — replaces per-method wrappers. */
    async callPiEndpoint<T = unknown>(sessionId: string, path: string, init?: ApiRequestInit): Promise<T> {
        if (path === 'models' && (init?.method ?? 'GET').toUpperCase() === 'GET') {
            return this.readDirectory<T>({ scope: 'session', id: sessionId, flavor: 'pi', section: 'models' }, init)
        }
        return await this.request<T>(
            `/api/sessions/${encodeURIComponent(sessionId)}/pi-${path}`,
            init
        )
    }

    async getMachineCursorModels(machineId: string, options?: DirectoryOptions): Promise<CursorModelsResponse> {
        return this.readDirectory<CursorModelsResponse>(
            { scope: 'machine', id: machineId, flavor: 'cursor', section: 'models' }, options
        )
    }

    async getMachineOpencodeModelsForCwd(machineId: string, cwd: string, options?: DirectoryOptions): Promise<OpencodeModelsResponse> {
        return this.readDirectory<OpencodeModelsResponse>(
            { scope: 'machine', id: machineId, flavor: 'opencode', section: 'models', cwd }, options
        )
    }

    async getMachineOpencodeModelVariants(machineId: string, cwd?: string | null, options?: DirectoryOptions): Promise<OpencodeModelVariantsResponse> {
        return this.readDirectory<OpencodeModelVariantsResponse>(
            { scope: 'machine', id: machineId, flavor: 'opencode', section: 'variants', cwd: cwd || undefined }, options
        )
    }

    async getMachineGrokModelsForCwd(machineId: string, cwd: string, options?: DirectoryOptions): Promise<GrokModelsResponse> {
        return this.readDirectory<GrokModelsResponse>(
            { scope: 'machine', id: machineId, flavor: 'grok', section: 'models', cwd }, options
        )
    }

    async getMachineCopilotModelsForCwd(machineId: string, cwd: string, options?: DirectoryOptions): Promise<CopilotModelsResponse> {
        return this.readDirectory<CopilotModelsResponse>(
            { scope: 'machine', id: machineId, flavor: 'copilot', section: 'models', cwd }, options
        )
    }

    async getMachineKimiModelsForCwd(machineId: string, cwd: string, options?: DirectoryOptions): Promise<KimiModelsResponse> {
        return this.readDirectory<KimiModelsResponse>(
            { scope: 'machine', id: machineId, flavor: 'kimi', section: 'models', cwd }, options
        )
    }

    async getSessionKimiModels(sessionId: string, options?: DirectoryOptions): Promise<KimiModelsResponse> {
        return this.readDirectory<KimiModelsResponse>(
            { scope: 'session', id: sessionId, flavor: 'kimi', section: 'models' }, options
        )
    }

    async getSessionDshModels(sessionId: string, options?: DirectoryOptions): Promise<DshModelsResponse> {
        return this.readDirectory<DshModelsResponse>(
            { scope: 'session', id: sessionId, flavor: 'dsh', section: 'models' }, options
        )
    }

    async getSessionHermesModels(sessionId: string, options?: DirectoryOptions): Promise<HermesModelsResponse> {
        return this.readDirectory<HermesModelsResponse>(
            { scope: 'session', id: sessionId, flavor: 'hermes', section: 'models' }, options
        )
    }

    // ZCode rides the same opaque ACP config-option catalog shape as hermes
    // (`providerId\modelId` values); the hub route mirrors hermes-models.
    async getSessionZcodeModels(sessionId: string, options?: DirectoryOptions): Promise<HermesModelsResponse> {
        return this.readDirectory<HermesModelsResponse>(
            { scope: 'session', id: sessionId, flavor: 'zcode', section: 'models' }, options
        )
    }

    async getSessionGrokModels(sessionId: string, options?: DirectoryOptions): Promise<GrokModelsResponse> {
        return this.readDirectory<GrokModelsResponse>(
            { scope: 'session', id: sessionId, flavor: 'grok', section: 'models' }, options
        )
    }

    async getSessionCopilotModels(sessionId: string, options?: DirectoryOptions): Promise<CopilotModelsResponse> {
        return this.readDirectory<CopilotModelsResponse>(
            { scope: 'session', id: sessionId, flavor: 'copilot', section: 'models' }, options
        )
    }

    async setCopilotAgentMode(sessionId: string, mode: CopilotAgentMode): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            void sessionId
            void mode
            await (await import('./coreSessions')).nativeSetSessionCopilotAgentMode()
            return
        }
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/copilot-agent-mode`, {
            method: 'POST',
            body: JSON.stringify({ mode })
        })
    }

    async getSessionCopilotReasoningEffortOptions(sessionId: string, options?: DirectoryOptions): Promise<CopilotReasoningEffortResponse> {
        return this.readDirectory<CopilotReasoningEffortResponse>(
            { scope: 'session', id: sessionId, flavor: 'copilot', section: 'efforts' }, options
        )
    }

    async getSessionKimiReasoningEffortOptions(sessionId: string, options?: DirectoryOptions): Promise<KimiReasoningEffortResponse> {
        return this.readDirectory<KimiReasoningEffortResponse>(
            { scope: 'session', id: sessionId, flavor: 'kimi', section: 'efforts' }, options
        )
    }

    async getSessionGrokReasoningEffortOptions(sessionId: string, options?: DirectoryOptions): Promise<GrokReasoningEffortResponse> {
        return this.readDirectory<GrokReasoningEffortResponse>(
            { scope: 'session', id: sessionId, flavor: 'grok', section: 'efforts' }, options
        )
    }

    async getSlashCommands(sessionId: string, options?: { signal?: AbortSignal }): Promise<SlashCommandsResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeGetSlashCommands } = await import('./coreMachine')
            return await nativeGetSlashCommands(this.nativeCore(), sessionId, options)
        }
        return await this.request<SlashCommandsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/slash-commands`,
            options
        )
    }

    async getSkills(sessionId: string, options?: { signal?: AbortSignal }): Promise<SkillsResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeGetSkills } = await import('./coreMachine')
            return await nativeGetSkills(this.nativeCore(), sessionId, options)
        }
        return await this.request<SkillsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/skills`,
            options
        )
    }

    async renameSession(sessionId: string, name: string | null | undefined, titleLocked?: boolean): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ name, titleLocked })
        })
    }

    async setSessionTranslateInput(sessionId: string, enabled: boolean): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ translateInput: enabled })
        })
    }

    async setSessionHistoryRetention(sessionId: string, historyRetention: SessionHistoryRetention): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeSetSessionHistoryRetention } = await import('./coreSessionOps')
            await nativeSetSessionHistoryRetention(this.nativeCore(), sessionId, { historyRetention })
            return
        }
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/retention`, {
            method: 'PATCH',
            body: JSON.stringify({ historyRetention })
        })
    }

    async getFeatures(options?: { signal?: AbortSignal }): Promise<{
        githubPrAwareness: { enabled: boolean; source: 'env' | 'file' | 'default' }
        prChipDisplay: import('@berry/protocol').PrChipDisplayProfile
        inputTranslation?: { available: boolean }
        toolSemantics?: unknown
    }> {
        return await this.request('/api/features', options)
    }

    /**
     * Cold-start consolidator: sessions (slim) + machines + features in one
     * round trip. Payloads are byte-compatible with their standalone
     * endpoints so the caller can seed the per-key query caches directly.
     */
    async getBootstrap(options?: { signal?: AbortSignal }): Promise<{
        clientCapabilities?: { agentDirectory?: number; sessionCommands?: number; timelineRead?: number; timelineRange?: number; previewBatch?: number; changeCheck?: number }
        sessions: unknown[]
        machines: MachinesResponse['machines']
        features: {
            toolSemantics?: unknown
            githubPrAwareness: { enabled: boolean; source: 'env' | 'file' | 'default' }
            prChipDisplay: import('@berry/protocol').PrChipDisplayProfile
        }
        /** Hub clock, present when the seed asked for job verdicts. */
        serverTime?: number
    }> {
        // `jobStates`: seed the first paint with the hub's own busy/clearable
        // answer (same opt-in as GET /sessions) instead of leaving the list to
        // derive it until the standalone GET lands.
        //
        // The clock of this answer is sampled in `request` like every other one
        // (`X-Berry-Server-Time`, so a `304` still refreshes it); the body's
        // `serverTime` is still on the answer for callers that read it.
        //
        // Deliberately *not* conditional, unlike the list it seeds: this is the
        // first read of a fresh client (`App.tsx` runs it once per connection and
        // refuses to re-seed), so there is never a validator to present — a
        // conditional request here could only ever come back `200`. The route
        // does carry one (`/api/bootstrap`), for a client that one day re-seeds
        // the same connection and can say what a `304` means.
        const generation = ++this.bootstrapGeneration
        let token = ''
        let origin: string | null = null
        const response = await this.request<Awaited<ReturnType<ApiClient['getBootstrap']>>>(
            '/api/bootstrap?jobStates=true', {
                ...options,
                onDispatch: (auth, endpoint) => { token = auth; origin = endpoint }
            }
        )
        if (generation === this.bootstrapGeneration && !options?.signal?.aborted
            && token && token === this.getAuthToken() && origin === this.getActiveTransportOrigin()) {
            if (response?.clientCapabilities?.timelineRead === 1) {
                this.timeline = this.currentTimeline() ?? { token, origin, sessions: new Map() }
                for (const [key, entry] of this.prefetchedPages) {
                    if (isReconcileManifestQuery(entry.query)) this.forgetPrefetchedPage(key, entry)
                }
            } else {
                this.timeline = undefined
            }
            // The range and batch contracts are advertised on their own: a hub
            // may offer any of them without `timelineRead`, and their numbers
            // are exact, so an unknown version is "not negotiated", never a
            // guess at what the hub meant.
            const advertised = response?.clientCapabilities
            this.directoryUnavailable = false
            this.setDirectoryScope(advertised?.agentDirectory === 1 ? { token, origin } : undefined)
            this.commandScope = advertised?.sessionCommands === 1 ? { token, origin } : undefined
            this.timelineFeatures = advertised?.timelineRange === 1 || advertised?.previewBatch === 1 || advertised?.changeCheck === 1
                ? {
                    token, origin,
                    timelineRange: advertised?.timelineRange === 1,
                    previewBatch: advertised?.previewBatch === 1,
                    changeCheck: advertised?.changeCheck === 1
                }
                : undefined
        }
        return response
    }

    async patchFeatures(patch: { githubPrAwareness?: boolean }): Promise<{
        githubPrAwareness: { enabled: boolean; source: 'env' | 'file' | 'default' }
        prChipDisplay: import('@berry/protocol').PrChipDisplayProfile
        inputTranslation?: { available: boolean }
        toolSemantics?: unknown
    }> {
        return await this.request('/api/features', {
            method: 'PATCH',
            body: JSON.stringify(patch)
        })
    }

    async setSessionExternalRefs(
        sessionId: string,
        externalRefs: import('@/types/api').ExternalRef[]
    ): Promise<{ ok: true; externalRefs: import('@/types/api').ExternalRef[] }> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeSetSessionExternalRefs } = await import('./coreSessionOps')
            return await nativeSetSessionExternalRefs(this.nativeCore(), sessionId, { externalRefs })
        }
        return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/external-refs`, {
            method: 'PUT',
            body: JSON.stringify({ externalRefs })
        })
    }

    async upsertSessionExternalRef(
        sessionId: string,
        ref: import('@/types/api').ExternalRef
    ): Promise<{ ok: true; externalRefs: import('@/types/api').ExternalRef[] }> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeUpsertSessionExternalRef } = await import('./coreSessionOps')
            return await nativeUpsertSessionExternalRef(this.nativeCore(), sessionId, 'upsert', { ref })
        }
        return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/external-refs/upsert`, {
            method: 'POST',
            body: JSON.stringify({ ref })
        })
    }

    async removePrimarySessionExternalRef(
        sessionId: string
    ): Promise<{ ok: true; externalRefs: import('@/types/api').ExternalRef[] }> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeUpsertSessionExternalRef } = await import('./coreSessionOps')
            return await nativeUpsertSessionExternalRef(this.nativeCore(), sessionId, 'remove-primary', {})
        }
        return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/external-refs/remove-primary`, {
            method: 'POST'
        })
    }

    async suggestSessionTitle(sessionId: string): Promise<SessionTitleSuggestionResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeSuggestSessionTitle } = await import('./coreSessionOps')
            return await nativeSuggestSessionTitle(this.nativeCore(), sessionId) as unknown as SessionTitleSuggestionResponse
        }
        return await this.request<SessionTitleSuggestionResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/title-suggestion`,
            { method: 'POST' }
        )
    }

    async updateSessionSummary(sessionId: string, text: string, titleLocked?: boolean): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/summary`, {
            method: 'PATCH',
            body: JSON.stringify({ text, titleLocked })
        })
    }

    async setSessionPinMode(sessionId: string, mode: 'none' | 'project' | 'global'): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/pin`, {
            method: 'PUT',
            body: JSON.stringify({ mode })
        })
    }

    async clearStaleSessionJob(sessionId: string, job: SessionJobObservation): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            void sessionId
            void job
            await (await import('./coreSessionOps')).nativeClearStaleSessionJob()
            return
        }
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/jobs/${encodeURIComponent(job.key)}/clear-stale`, {
            method: 'POST', body: JSON.stringify({ runId: job.runId, startedAt: job.startedAt, heartbeatAt: job.heartbeatAt })
        })
    }

    async deleteSession(sessionId: string): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
            method: 'DELETE'
        })
    }

    /*
     * Session-attached long-running jobs (tiann/hapi#1404).
     *
     * `attachedJob` on a SessionSummary is only the primary (earliest-started)
     * running job. `primary` here is the same display projection; `primaryState`
     * is the liveness verdict a caller must use instead of reading
     * `primary.status` — `live` work, a `stale` record to clear, or `none`.
     * Nothing is swept before DELETE /sessions/:id: that route asks the live
     * question itself and answers 409 `attached_job_running`.
     *
     * This is not a display read: it is the erasure criterion, and its one caller
     * is `DeleteSessionDialog`, which asks it when it opens and offers to erase a
     * leftover record only for `stale` (2026-12-12 audit, B — Android's
     * `SessionStore.clearStaleAttachedJobs` is the same rule at the same moment).
     * So the answer must never be served from a cache: it holds for an instant,
     * computed on the hub's clock, and the client never recomputes it — a device
     * whose clock is off would otherwise agree with itself about a meter the hub
     * is still writing.
     */
    async listSessionJobs(sessionId: string, options?: { signal?: AbortSignal }): Promise<{
        jobs: AttachedJob[]
        /** Display only: the raw earliest-started `running` row, which may be a zombie. */
        primary: AttachedJob | null
        /** The criterion: `live` is work in progress, `stale` is a record to clear, `none` is nothing running. */
        primaryState: AttachedJobPrimaryState
    }> {
        if (this.usesNativeCoreRoutes()) {
            return { jobs: [], primary: null, primaryState: 'none' }
        }
        return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/jobs`, options)
    }

    async deleteSessionJob(sessionId: string, jobKey: string): Promise<{ ok: true }> {
        if (this.usesNativeCoreRoutes()) {
            void sessionId
            void jobKey
            return await (await import('./coreSessionOps')).nativeDeleteSessionJob()
        }
        return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/jobs/${encodeURIComponent(jobKey)}`, {
            method: 'DELETE'
        })
    }

    /*
     * Scratchlist v2 (tiann/hapi#893).
     *
     * The hub is the durable store; localStorage is demoted to an
     * offline cache. Mutations return the canonical entry so optimistic
     * updates can reconcile with the hub-stamped `updatedAt`.
     */

    async getScratchlist(sessionId: string, options?: { signal?: AbortSignal }): Promise<{
        entries: Array<{
            entryId: string
            text: string
            createdAt: number
            updatedAt: number
            attachments: import('@berry/protocol').ScratchlistAttachmentMetadata[]
        }>
    }> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeGetScratchlist } = await import('./coreDrafts')
            return await nativeGetScratchlist(this.nativeCore(), sessionId, options)
        }
        return await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist`,
            options
        )
    }

    async uploadScratchlistAttachment(
        sessionId: string,
        filename: string,
        content: string,
        mimeType: string
    ): Promise<{
        success: boolean
        attachment?: import('@berry/protocol').ScratchlistAttachmentMetadata
        error?: string
        code?: string
    }> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeUploadScratchlistAttachment } = await import('./coreDrafts')
            return await nativeUploadScratchlistAttachment(this.nativeCore(), sessionId, filename, content, mimeType)
        }
        return await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist/upload`,
            {
                method: 'POST',
                body: JSON.stringify({ filename, content, mimeType }),
                // No wait of the page's: the file is as long on its way up as the line takes to carry it.
                timeoutMs: null
            }
        )
    }

    private async fetchBlobWithAuth(
        path: string,
        errorLabel: string,
        options?: RequestSignalOptions,
        attempt: number = 0,
        overrideToken?: string | null,
        corePath?: string
    ): Promise<Blob> {
        const { signal, timeoutMs, onProgress } = options ?? {}
        const waitMs = timeoutMs !== undefined ? timeoutMs : READ_REQUEST_TIMEOUT_MS
        const headers = new Headers()
        const liveToken = this.getToken ? this.getToken() : null
        const authToken = overrideToken !== undefined
            ? (overrideToken ?? (liveToken ?? this.token))
            : (liveToken ?? this.token)
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        const requestOrigin = this.getActiveTransportOrigin()
        const wait = beginWait(signal, waitMs, true)
        // Set once the answer was noted with its status: the pool hears of a failed request once, not again as the error thrown for it.
        let failureNoted = false
        try {
            const targetUrl = corePath && isCoreModeEnabled()
                ? `${resolveCoreConfig().httpBase}${corePath}`
                : this.buildUrl(path, requestOrigin)
            const response = await fetchThroughAuthProxy(
                targetUrl,
                {
                    headers,
                    ...(wait.signal ? { signal: wait.signal } : {})
                }
            )
            // A 5xx is told to the pool once its body is read (below): whether it is the hub's own answer is in the body.
            if (!isTransportFailureStatus(response.status)) this.noteTransportResponse(requestOrigin, response.status)
            if (response.status === 401 && attempt === 0 && this.onUnauthorized) {
                wait.stopWaiting()
                const refreshed = await this.onUnauthorized()
                if (refreshed) {
                    this.token = refreshed
                    return await this.fetchBlobWithAuth(path, errorLabel, options, attempt + 1, refreshed, corePath)
                }
            }
            if (!response.ok) {
                if (isTransportFailureStatus(response.status)) {
                    // Told as `request` tells it, from the body: a 5xx with the hub's own error body is the hub answering,
                    // and the entry carried it.
                    const body = await response.text().catch(() => '')
                    this.noteFailedAnswer(requestOrigin, response.status, body)
                }
                failureNoted = true
                throw new ApiError(`${errorLabel} (${response.status})`, response.status)
            }
            if (!onProgress || !response.body) return await response.blob()
            // 边读边报进度：把流切块累计，最后再拼成 Blob（与 response.blob() 得到同样的字节）。
            const total = Number(response.headers.get('content-length') ?? NaN)
            const reader = response.body.getReader()
            const chunks: BlobPart[] = []
            let loaded = 0
            onProgress({ loaded: 0, total: Number.isFinite(total) && total > 0 ? total : null })
            for (;;) {
                const { done, value } = await reader.read()
                if (done) break
                if (value) {
                    chunks.push(value)
                    loaded += value.byteLength
                    onProgress({ loaded, total: Number.isFinite(total) && total > 0 ? total : null })
                }
            }
            const type = response.headers.get('content-type') ?? ''
            return new Blob(chunks, type ? { type } : undefined)
        } catch (error) {
            const thrown = wait.gaveUp() ? new ApiTimeoutError('GET', waitMs as number) : error
            if (!failureNoted) this.noteTransportError(requestOrigin, thrown)
            throw thrown
        } finally {
            wait.stopWaiting()
        }
    }

    async fetchScratchlistAttachmentBlob(
        sessionId: string,
        attachmentId: string,
        options?: RequestSignalOptions
    ): Promise<Blob> {
        return await this.fetchBlobWithAuth(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist/attachments/${encodeURIComponent(attachmentId)}`,
            'Failed to fetch scratchlist attachment',
            options,
            0,
            undefined,
            `/api/v1/files/${encodeURIComponent(attachmentId)}/content?inline=1`
        )
    }

    /**
     * Inline image preview of one message attachment. Large previews are left
     * out of message pages (the hub marks them `hasPreview`) so a pasted
     * screenshot is not re-downloaded with every page refetch; this fetches
     * the bytes when the message scrolls into view.
     */
    async fetchMessageAttachmentPreviewBlob(
        sessionId: string,
        messageId: string,
        attachmentId: string,
        signal?: AbortSignal,
        options?: { timeoutMs?: number | null; onProgress?: (progress: TransferProgress) => void }
    ): Promise<Blob> {
        return await this.fetchBlobWithAuth(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}/preview`,
            'Failed to fetch attachment preview',
            { signal, timeoutMs: options?.timeoutMs, onProgress: options?.onProgress },
            0,
            undefined,
            `/api/v1/files/${encodeURIComponent(attachmentId)}/content?inline=1`
        )
    }

    async deleteScratchlistAttachment(sessionId: string, attachmentId: string): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeDeleteScratchlistAttachment } = await import('./coreDrafts')
            await nativeDeleteScratchlistAttachment(this.nativeCore(), sessionId, attachmentId)
            return
        }
        await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist/attachments/${encodeURIComponent(attachmentId)}`,
            { method: 'DELETE' }
        )
    }

    async createScratchlistEntry(
        sessionId: string,
        body: {
            text: string
            entryId?: string
            createdAt?: number
            attachments?: import('@berry/protocol').ScratchlistAttachmentMetadata[]
        }
    ): Promise<{
        entry: {
            entryId: string
            text: string
            createdAt: number
            updatedAt: number
            attachments: import('@berry/protocol').ScratchlistAttachmentMetadata[]
        }
    }> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeCreateScratchlistEntry } = await import('./coreDrafts')
            return await nativeCreateScratchlistEntry(this.nativeCore(), sessionId, body)
        }
        return await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist`,
            {
                method: 'POST',
                body: JSON.stringify(body)
            }
        )
    }

    async updateScratchlistEntry(
        sessionId: string,
        entryId: string,
        text: string
    ): Promise<{
        entry: {
            entryId: string
            text: string
            createdAt: number
            updatedAt: number
            attachments: import('@berry/protocol').ScratchlistAttachmentMetadata[]
        }
    }> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeUpdateScratchlistEntry } = await import('./coreDrafts')
            return await nativeUpdateScratchlistEntry(this.nativeCore(), sessionId, entryId, text)
        }
        return await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist/${encodeURIComponent(entryId)}`,
            {
                method: 'PUT',
                body: JSON.stringify({ text })
            }
        )
    }

    async deleteScratchlistEntry(sessionId: string, entryId: string): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeDeleteScratchlistEntry } = await import('./coreDrafts')
            await nativeDeleteScratchlistEntry(this.nativeCore(), sessionId, entryId)
            return
        }
        await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist/${encodeURIComponent(entryId)}`,
            { method: 'DELETE' }
        )
    }

    async ackNotice(noticeId: string): Promise<{ ok: boolean; noticeId: string; ackedAt: number }> {
        return await this.request(`/api/notices/${encodeURIComponent(noticeId)}/ack`, {
            method: 'POST',
            body: JSON.stringify({})
        })
    }

}
