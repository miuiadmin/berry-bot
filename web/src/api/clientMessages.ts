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

import { ApiError, ApiTimeoutError, FIRST_PAINT_MIN_CONVERSATION, GENERATED_IMAGE_TIMEOUT_MS, MAX_WARM_PAGES, MAX_WARM_PAGE_BYTES, PAGE_TIME_EWMA_ALPHA, PREFETCHED_PAGE_TTL_MAX_MS, PREFETCHED_PAGE_TTL_MS, PREFETCHED_PAGE_TTL_PAGE_TIMES, READ_REQUEST_TIMEOUT_MS, SupersededRequestError, TIMELINE_BASE_TTL_MS, TIMELINE_PROJECTION, WARM_PAGE_BUDGET, WARM_PAGE_TTL_MS, beginWait, isTimelineUnavailableAnswer, matchesTimelineBaseline, parseErrorCode, timelineRangeIntent } from './clientTypes'
import type { GeneratedImageRequestOptions, ListResponse, MessagesPageOptions, PrefetchedPage, RangePageIntent, TimelineRangeIntent, TimelineScope } from './clientTypes'
import { ApiClientBase } from './clientBase'

export type FileShareLinkDto = {
    id: string
    fileId: string
    expiresAt: number
    maxDownloads?: number | null
    downloadCount: number
    revokedAt?: number | null
    createdAt: number
    status: string
}

export class ApiClientMessages extends ApiClientBase {
    async importDshSessions(payload: { sessionIds: string[]; cwd?: string | null; machineId?: string | null; model?: string | null; modelReasoningEffort?: string | null; permissionMode?: PermissionMode }): Promise<DshImportSessionsResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await (await import('./coreAgentSessions')).nativeImportAgentSessions(this.nativeCore(), 'dsh', payload as unknown as Record<string, unknown>) as unknown as DshImportSessionsResponse
        }
        return await this.request<DshImportSessionsResponse>('/api/dsh/import-sessions', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: null
        })
    }

    async getCursorSessions(cwd?: string | null, machineId?: string | null): Promise<CursorLocalSessionsResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await (await import('./coreAgentSessions')).nativeListAgentSessions(this.nativeCore(), 'cursor', { cwd, machineId }) as unknown as CursorLocalSessionsResponse
        }
        const params = new URLSearchParams()
        if (cwd?.trim()) params.set('cwd', cwd.trim())
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<CursorLocalSessionsResponse>(`/api/cursor/sessions${query}`)
    }

    async importCursorSessions(payload: { sessionIds: string[]; cwd?: string | null; machineId?: string | null }): Promise<CursorImportSessionsResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await (await import('./coreAgentSessions')).nativeImportAgentSessions(this.nativeCore(), 'cursor', payload as unknown as Record<string, unknown>) as unknown as CursorImportSessionsResponse
        }
        return await this.request<CursorImportSessionsResponse>('/api/cursor/import-sessions', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: null
        })
    }

    async archiveCodexSession(sessionId: string, machineId?: string | null): Promise<CodexArchiveSessionResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeArchiveCodexSession } = await import('./coreAgentSessions')
            return await nativeArchiveCodexSession({ sessionId, machineId }) as unknown as CodexArchiveSessionResponse
        }
        // The hub gives the machine 120s to archive it.
        return await this.request<CodexArchiveSessionResponse>('/api/codex/archive-session', {
            method: 'POST',
            body: JSON.stringify({ sessionId, machineId: machineId ?? undefined }),
            timeoutMs: null
        })
    }

    async getCodexDesktopStatus(): Promise<CodexDesktopStatusResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeCodexDesktopStatus } = await import('./coreAgentSessions')
            return await nativeCodexDesktopStatus() as unknown as CodexDesktopStatusResponse
        }
        return await this.request<CodexDesktopStatusResponse>('/api/codex/status')
    }

    async getCodexDuplicateSessions(payload: CodexDesktopSyncRequest): Promise<CodexDuplicateSessionsResponse> {
        if (this.usesNativeCoreRoutes()) {
            void payload
            const { nativeCodexDuplicateSessions } = await import('./coreAgentSessions')
            return await nativeCodexDuplicateSessions() as unknown as CodexDuplicateSessionsResponse
        }
        // 中文注释：重复会话检测只传本次用户勾选导入的 codexSessionId，避免把未选中的历史会话也纳入提示。
        return await this.request<CodexDuplicateSessionsResponse>('/api/codex/duplicate-sessions', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: null
        })
    }

    async mergeCodexDuplicateSessions(payload: CodexDesktopSyncRequest): Promise<CodexMergeDuplicateSessionsResponse> {
        if (this.usesNativeCoreRoutes()) {
            void payload
            const { nativeMergeCodexDuplicateSessions } = await import('./coreAgentSessions')
            return await nativeMergeCodexDuplicateSessions() as unknown as CodexMergeDuplicateSessionsResponse
        }
        // 中文注释：真正执行合并时沿用同一批选中 codexSessionId，保证检测范围与执行范围一致。
        return await this.request<CodexMergeDuplicateSessionsResponse>('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: null
        })
    }

    async restartCodexDesktop(): Promise<CodexDesktopScriptResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeRestartCodexDesktop } = await import('./coreAgentSessions')
            return await nativeRestartCodexDesktop() as unknown as CodexDesktopScriptResponse
        }
        // The hub gives the script on the machine 60s.
        return await this.request<CodexDesktopScriptResponse>('/api/codex/restart-desktop', {
            method: 'POST',
            timeoutMs: null
        })
    }

    async unsubscribePushNotifications(payload: PushUnsubscribePayload): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            await this.coreV1Request('DELETE', '/api/v1/push/subscriptions', {
                body: { endpoint: typeof payload.endpoint === 'string' ? payload.endpoint.trim() : '' }
            })
            return
        }
        await this.request('/api/push/subscribe', {
            method: 'DELETE',
            body: JSON.stringify(payload)
        })
    }

    async setVisibility(payload: VisibilityPayload): Promise<void> {
        // `keepalive`: when the tab hides or the phone locks, the report must survive
        // page suspension so the hub knows to tear down the held SSE connection.
        await this.request('/api/visibility', {
            method: 'POST',
            body: JSON.stringify(payload),
            keepalive: true
        })
    }

    async getSession(sessionId: string, options?: { signal?: AbortSignal }): Promise<SessionResponse> {
        return await this.request<SessionResponse>(`/api/sessions/${encodeURIComponent(sessionId)}`, options)
    }

    async getSessionExport(
        sessionId: string,
        options?: { force?: boolean; signal?: AbortSignal; timeoutMs?: number | null }
    ): Promise<BerrySessionExportResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeGetSessionExport } = await import('./coreSessionOps')
            return await nativeGetSessionExport(this.nativeCore(), sessionId, options)
        }
        const query = options?.force ? '?force=true' : ''
        return await this.request<BerrySessionExportResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/export${query}`,
            { signal: options?.signal, timeoutMs: options?.timeoutMs !== undefined ? options.timeoutMs : null }
        )
    }

    /** A messages query: the caller's options, plus what this client adds for its own needs. */
    protected messagesQuery(options: MessagesPageOptions): { query: string; latestPage: boolean; catchUp: boolean } {
        const params = new URLSearchParams()
        if (options.beforeAt !== undefined && options.beforeAt !== null) {
            params.set('beforeAt', `${options.beforeAt}`)
        }
        if (options.beforeSeq !== undefined && options.beforeSeq !== null) {
            params.set('beforeSeq', `${options.beforeSeq}`)
        }
        if (options.afterAt !== undefined && options.afterAt !== null) {
            params.set('afterAt', `${options.afterAt}`)
        }
        if (options.afterSeq !== undefined && options.afterSeq !== null) {
            params.set('afterSeq', `${options.afterSeq}`)
        }
        if (options.untilAt !== undefined && options.untilAt !== null) {
            params.set('untilAt', `${options.untilAt}`)
        }
        if (options.untilSeq !== undefined && options.untilSeq !== null) {
            params.set('untilSeq', `${options.untilSeq}`)
        }
        if (options.epoch !== undefined && options.epoch !== null) {
            params.set('epoch', `${options.epoch}`)
        }
        if (options.limit !== undefined && options.limit !== null) {
            params.set('limit', `${options.limit}`)
        }
        if (options.previewMode === true) {
            params.set('previewMode', '1')
        }
        // A short latest page is a first paint. When its rows are all tool
        // activity — which the web folds into one collapsed card — the hub
        // answers with the full-size page instead, and the client need not make
        // a second, serial request for the context before anything can show.
        // Full pages and cursor pages are left alone; older hubs ignore the flag.
        const shortPage = options.limit !== undefined && options.limit !== null && options.limit < MESSAGES_PAGE_MAX
        const latestPage = !params.has('beforeAt') && !params.has('afterAt') && !params.has('untilAt')
        const minConversation = options.minConversation ?? (shortPage && latestPage ? FIRST_PAINT_MIN_CONVERSATION : undefined)
        if (minConversation !== undefined) {
            params.set('minConversation', `${minConversation}`)
        }
        return {
            query: params.toString(),
            latestPage,
            catchUp: params.has('afterAt')
        }
    }

    protected messagesUrl(sessionId: string, query: string): string {
        return `/api/sessions/${encodeURIComponent(sessionId)}/messages${query ? `?${query}` : ''}`
    }

    protected async fetchMessagesPage(
        sessionId: string,
        query: string,
        fingerprinted: boolean,
        signal?: AbortSignal
    ): Promise<MessagesResponse> {
        // Tail rows carry the fingerprint of what was served, so that a later
        // reconcile can tell the rows that changed from the ones the window
        // already holds. Older hubs ignore the flag.
        const full = fingerprinted ? `${query}${query ? '&' : ''}withRowHashes=1` : query
        const prefetched = this.takePrefetchedPage(sessionId, full)
        if (prefetched) {
            this.cutPrefetchedWith(prefetched, signal)
            // A low-priority GET stuck before headers must not hold a tap for
            // the full transport deadline. Stop it before the one foreground
            // retry below. Never discard a downloading body or time out a tap
            // that started on the foreground in the first place.
            let handoff: ReturnType<typeof setTimeout> | undefined
            if (prefetched.headersArrived && !prefetched.headersArrived()) {
                const rtt = typeof navigator === 'undefined' ? 0
                    : (navigator as Navigator & { connection?: { rtt?: number } }).connection?.rtt ?? 0
                const budget = Math.min(4000, Math.max(350, 3 * rtt, 2 * (this.pageTimeEwma ?? 0)))
                handoff = setTimeout(() => {
                    if (!prefetched.headersArrived?.()) {
                        prefetched.abort(new SupersededRequestError('Slow background page ceded to foreground'))
                    }
                }, budget)
            }
            try {
                const result = await prefetched.response
                if (signal?.aborted) throw signal.reason
                if (!prefetched.isCurrent()) throw new SupersededRequestError('Prefetch identity changed')
                if (prefetched.stillRelevant?.() !== false) return result
            } catch (error) {
                // Speculative work must not turn an open into a failed load.
                if (prefetched.warmExpiresAt === undefined || signal?.aborted || !prefetched.isCurrent()) throw error
            } finally {
                clearTimeout(handoff)
            }
        }
        return await this.timedPage(() => this.request<MessagesResponse>(this.messagesUrl(sessionId, full), { signal }))
    }

    /**
     * Notes how long a page of messages took to come. Only pages that landed are noted: a page
     * that failed, was cut or timed out says nothing about how long the next one waits.
     */
    protected notePageTime(startedAt: number): void {
        // A single sample is bounded by the ceiling: a tab that was suspended, or a clock that
        // jumped, must not keep the wait long for page after page once the line is itself again.
        const took = Math.min(PREFETCHED_PAGE_TTL_MAX_MS, Math.max(0, Date.now() - startedAt))
        this.pageTimeEwma = this.pageTimeEwma === null ? took : this.pageTimeEwma + PAGE_TIME_EWMA_ALPHA * (took - this.pageTimeEwma)
    }

    /**
     * How long a page started on the tap waits for the session to ask for it: the line's
     * recent page time, times `PREFETCHED_PAGE_TTL_PAGE_TIMES`, between `PREFETCHED_PAGE_TTL_MS`
     * and `PREFETCHED_PAGE_TTL_MAX_MS`. Until a page has landed it is the least, as it always was.
     */
    getPrefetchedPageTtlMs(): number {
        if (this.pageTimeEwma === null) return PREFETCHED_PAGE_TTL_MS
        return Math.min(PREFETCHED_PAGE_TTL_MAX_MS, Math.max(PREFETCHED_PAGE_TTL_MS, this.pageTimeEwma * PREFETCHED_PAGE_TTL_PAGE_TIMES))
    }

    /** A page request of this client, timed for `getPrefetchedPageTtlMs` once it lands. */
    protected async timedPage<T>(start: () => Promise<T>): Promise<T> {
        const startedAt = Date.now()
        const response = await start()
        this.notePageTime(startedAt)
        return response
    }

    protected forgetPrefetchedPage(key: string, entry: PrefetchedPage): void {
        if (this.prefetchedPages.get(key) !== entry) return
        this.prefetchedPages.delete(key)
        entry.warm?.detach()
        entry.abort(new SupersededRequestError('The prefetched page is no longer current'))
    }

    protected dropExpiredPrefetchedPages(now: number = Date.now()): void {
        for (const [key, entry] of this.prefetchedPages) {
            const ttl = entry.warm ? WARM_PAGE_TTL_MS : this.getPrefetchedPageTtlMs()
            if (!entry.isCurrent() || now < entry.at || now - entry.at >= ttl
                || (entry.warmExpiresAt !== undefined && deadlinePassed(entry.warmExpiresAt, now))) {
                this.forgetPrefetchedPage(key, entry)
            }
        }
    }

    /** Invalidate speculative bytes immediately, even if new work is paused. */
    reconcileWarmMessages(versions: ReadonlyMap<string, string>): void {
        this.dropExpiredPrefetchedPages()
        for (const [key, entry] of this.prefetchedPages) {
            if (entry.warm && versions.get(entry.sessionId) !== entry.warm.version) {
                this.forgetPrefetchedPage(key, entry)
            }
        }
    }

    /** The page prefetched for `sessionId` when it is exactly the one now asked for. */
    protected takePrefetchedPage(sessionId: string, query: string): PrefetchedPage | null {
        this.dropExpiredPrefetchedPages()
        const key = ApiClientMessages.prefetchedKey(sessionId, query)
        const entry = this.prefetchedPages.get(key)
        if (!entry) return null
        if (entry.warm) {
            // No tap promoted it. A foreground validation must hit the Hub.
            this.forgetPrefetchedPage(key, entry)
            return null
        }
        // Taken once: the next request of this shape is a new request.
        this.prefetchedPages.delete(key)
        return entry
    }

    /**
     * The page's query is `options`, and is what the pagination fixtures record
     * (three platforms replay them); `signal` is the transport's own, and cuts
     * the request when it aborts.
     */
    async getMessages(sessionId: string, options: MessagesPageOptions, signal?: AbortSignal): Promise<MessagesResponse> {
        const { query, latestPage, catchUp } = this.messagesQuery(options)
        if (isFullLatestPage(options.limit ?? null, latestPage)) {
            const mark = takeReconcilePageMark(sessionId)
            if (mark) {
                return await this.getReconcilePage(sessionId, mark, signal)
            }
        }
        // History and catch-up pages may ride the negotiated range contract
        // (one POST instead of one GET). The latest page never does: its
        // widening and prefetch handoff are the GET's own.
        const intent = timelineRangeIntent(options)
        if (intent && this.timelineRangeAvailable()) {
            return await this.timelineRangePage(sessionId, options, intent, signal)
        }
        return await this.fetchMessagesPage(sessionId, query, (latestPage && options.limit != null) || catchUp, signal)
    }

    /**
     * Start a session's first page before anything asks for it. The session
     * page only asks once it has rendered the rows it already holds — 150 ms
     * and more on a slow phone — and the request then has to wait for the
     * network on top of that. The router calls this on the tap.
     *
     * The next `getMessages` for the session that asks for exactly this page
     * gets this response, in flight or not. A request of another shape leaves
     * it where it is: a session opened right after another one is asked for a
     * catch-up page first, and its first page must still be there when it
     * asks. An unconsumed page is dropped after `PREFETCHED_PAGE_TTL_MS`. A
     * failure of an unconsumed page is swallowed; a consumed one surfaces to
     * the caller like any failed request.
     */
    prefetchMessages(sessionId: string, options: MessagesPageOptions): void {
        const { query, latestPage } = this.messagesQuery(options)
        if (!latestPage) return
        const full = `${query}${query ? '&' : ''}withRowHashes=1`
        this.stashPrefetchedPage(sessionId, full)
    }

    /**
     * Start the reconcile's fingerprint list on the tap too, next to the first
     * page. The reconcile that follows an open's first page compares that list
     * with the rows the persisted window holds; it only needs the window's
     * epoch, which the tap already knows. By the time the first page has
     * landed the list has too, and the reconcile is a row request instead of
     * a list request and then a row request.
     *
     * The list is asked for under any epoch (see ./reconcilePage). A hub that
     * has moved the session's epoch on since the window read its rows — what
     * every settled streamed block does — answers it with the list as the
     * page is now, and the store checks the window against that list by id
     * and drops what it no longer holds. A hub that does not know the
     * parameter answers with the page itself, which the store checks by id
     * as before.
     */
    prefetchReconcileManifest(sessionId: string, epoch: number): void {
        if (this.currentTimeline()) return
        this.stashPrefetchedPage(sessionId, reconcileManifestQuery(epoch))
    }

    /** Start only the same first page the click path can take. No manifest,
     *  no window activation and no publication to any frontend store. */
    async warmMessages(
        sessionId: string,
        options: MessagesPageOptions,
        version: string,
        signal: AbortSignal,
        stillRelevant?: () => boolean
    ): Promise<MessagesResponse | undefined> {
        const { query, latestPage } = this.messagesQuery(options)
        if (!latestPage || !options.limit || signal.aborted || !this.getAuthToken()) return
        const full = `${query}&withRowHashes=1`
        this.dropExpiredPrefetchedPages()
        const key = ApiClientMessages.prefetchedKey(sessionId, full)
        const existing = this.prefetchedPages.get(key)
        if (existing && !existing.warm) return // foreground owns it
        if (existing?.warm?.version === version) {
            await existing.response
            return
        }
        if (existing) this.forgetPrefetchedPage(key, existing)
        const entry = this.stashPrefetchedPage(sessionId, full, true)
        const cancel = () => this.forgetPrefetchedPage(key, entry)
        const detach = () => signal.removeEventListener('abort', cancel)
        entry.stillRelevant = stillRelevant
        entry.warm = { version, bytes: 0, detach }
        signal.addEventListener('abort', cancel, { once: true })
        try {
            const result = await entry.response
            this.dropExpiredPrefetchedPages()
            if (!entry.warm || this.prefetchedPages.get(key) !== entry) return
            if (result.page.direction !== 'latest' || result.page.reset) {
                cancel()
                return
            }
            entry.warm.bytes = estimateStructuredBytes(result, MAX_WARM_PAGE_BYTES + 1)
            if (entry.warm.bytes > MAX_WARM_PAGE_BYTES) {
                cancel()
                return
            }
            let count = 0
            let bytes = 0
            for (const [otherKey, other] of [...this.prefetchedPages].reverse()) {
                if (!other.warm) continue
                bytes += other.warm.bytes
                if (++count > MAX_WARM_PAGES || bytes > WARM_PAGE_BUDGET) this.forgetPrefetchedPage(otherKey, other)
            }
            return this.prefetchedPages.get(key) === entry ? result : undefined
        } catch (error) {
            if (entry.warm && this.prefetchedPages.get(key) === entry) {
                cancel()
                throw error
            }
            return undefined
        } finally {
            detach()
        }
    }

    /**
     * One preview batch (`POST /api/sessions/previews`) under the negotiated
     * `previewBatch` contract: several sessions' provisional 20-row previews in
     * one request, each item presenting the base token a stored preview holds
     * so an unchanged tail answers `hit` and costs no rows.
     *
     * The data is provisional paint, never a read: its page carries no
     * `readThroughRevision` and no `rowHashes`, and its rows are truncated
     * content. Returns null when the contract is not negotiated for this
     * client's credentials and transport — the caller keeps the warm path it
     * always had. A disabled verdict (409 `timeline_unavailable`) revokes the
     * feature and still throws, so the dispatcher's backoff, not a silent
     * downgrade, decides what the next round does.
     */
    async fetchSessionPreviews(
        items: ReadonlyArray<{ sessionId: string; base?: string }>,
        options?: { maxBytes?: number; signal?: AbortSignal }
    ): Promise<import('@berry/protocol/timeline').PreviewBatchResponse | null> {
        const held = this.currentTimelineFeatures()
        if (!items.length || held?.previewBatch !== true) return null
        // Keep schema code off the initial bundle; the request itself is checked
        // against the same contract the hub validates it with.
        const { PreviewBatchQuerySchema, PreviewBatchResponseSchema } = await import('@berry/protocol/timeline')
        const body = {
            contract: 1,
            items: items.map(({ sessionId, base }) => (base === undefined ? { sessionId } : { sessionId, base })),
            ...(options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {})
        }
        const request = PreviewBatchQuerySchema.safeParse(body)
        if (!request.success) {
            throw new Error('Preview batch needs 1..8 distinct sessions')
        }
        let answer: unknown
        try {
            answer = await this.request<unknown>('/api/sessions/previews', {
                method: 'POST', signal: options?.signal, readOnlyPost: true, timeoutMs: READ_REQUEST_TIMEOUT_MS,
                priority: 'low', body: JSON.stringify(body),
                // Never send the batch under rotated credentials or a failover origin.
                onDispatch: (auth, endpoint) => {
                    if (held.token !== auth || held.origin !== endpoint) {
                        throw new SupersededRequestError('Timeline feature scope changed')
                    }
                }
            })
        } catch (error) {
            if (isTimelineUnavailableAnswer(error) && this.timelineFeatures === held) {
                this.revokeTimelineFeature('previewBatch')
            }
            throw error
        }
        if (options?.signal?.aborted) throw options.signal.reason
        if (held !== this.currentTimelineFeatures() || !held.previewBatch) {
            throw new SupersededRequestError('Timeline feature scope changed')
        }
        const parsed = PreviewBatchResponseSchema.safeParse(answer)
        if (!parsed.success) throw new Error('Invalid preview batch response')
        // The hub answers one item per request item, in order, keyed by the id
        // asked; `hit` is the base this item presented repeated back.
        const asked = request.data.items
        if (parsed.data.items.length !== asked.length || parsed.data.items.some((item, index) => (
            item.sessionId !== asked[index]?.sessionId
            || (item.status === 'hit' && item.next !== asked[index]?.base)
        ))) {
            throw new Error('Invalid preview batch response')
        }
        return parsed.data
    }

    /**
     * The saved-tail change check (`POST /api/sync/check`): for sessions whose
     * full-text tail baseline the caller holds, whether that baseline still
     * describes the tail. An item without a `base` is checked against the tail
     * baseline this client holds in memory (the `timelineRead` tail query's
     * token); an id with no current baseline is answered `unavailable` rather
     * than guessed. Available as a method; nothing calls it on a timer by
     * default — a surface that saves its own 200-row tail decides when a check
     * is worth a round trip. Returns null when the contract is not negotiated;
     * a disabled verdict revokes the feature and still throws.
     */
    async checkSessions(
        items: ReadonlyArray<{ sessionId: string; base?: string }>,
        options?: { signal?: AbortSignal }
    ): Promise<import('@berry/protocol/timeline').ChangeCheckResponse | null> {
        const held = this.currentTimelineFeatures()
        if (!items.length || held?.changeCheck !== true) return null
        if (items.length > 8 || new Set(items.map(item => item.sessionId)).size !== items.length) {
            throw new Error('Change check needs 1..8 distinct sessions')
        }
        const now = Date.now()
        // The in-memory tail baselines, under the credentials that earned them.
        const scope = this.currentTimeline()
        const remembered = new Map<string, string>()
        if (scope) {
            for (const [sessionId, entry] of scope.sessions) {
                if (entry.baseline && entry.expires > now) remembered.set(sessionId, entry.baseline.next)
            }
        }
        const asked: Array<{ sessionId: string; base: string }> = []
        const answer: import('@berry/protocol/timeline').ChangeCheckResponse = {
            contract: 1,
            items: items.map(({ sessionId, base }) => {
                const token = base ?? remembered.get(sessionId)
                if (token === undefined) return { sessionId, status: 'unavailable' }
                asked.push({ sessionId, base: token })
                // A stand-in only the hub's verdict below may leave in place.
                return { sessionId, status: 'unavailable' }
            })
        }
        if (!asked.length) return answer
        const { ChangeCheckQuerySchema, ChangeCheckResponseSchema } = await import('@berry/protocol/timeline')
        const body = { contract: 1, items: asked }
        const request = ChangeCheckQuerySchema.safeParse(body)
        if (!request.success) {
            throw new Error('Change check needs 1..8 distinct sessions')
        }
        let verdicts: unknown
        try {
            verdicts = await this.request<unknown>('/api/sync/check', {
                method: 'POST', signal: options?.signal, readOnlyPost: true, timeoutMs: READ_REQUEST_TIMEOUT_MS,
                body: JSON.stringify(body),
                // Never send the check under rotated credentials or a failover origin.
                onDispatch: (auth, endpoint) => {
                    if (held.token !== auth || held.origin !== endpoint) {
                        throw new SupersededRequestError('Timeline feature scope changed')
                    }
                }
            })
        } catch (error) {
            if (isTimelineUnavailableAnswer(error) && this.timelineFeatures === held) {
                this.revokeTimelineFeature('changeCheck')
            }
            throw error
        }
        if (options?.signal?.aborted) throw options.signal.reason
        if (held !== this.currentTimelineFeatures() || !held.changeCheck) {
            throw new SupersededRequestError('Timeline feature scope changed')
        }
        const parsed = ChangeCheckResponseSchema.safeParse(verdicts)
        if (!parsed.success) throw new Error('Invalid change check response')
        // One verdict per wire item, in order, keyed by the id asked.
        if (parsed.data.items.length !== asked.length || parsed.data.items.some((item, index) => (
            item.sessionId !== asked[index]?.sessionId
        ))) {
            throw new Error('Invalid change check response')
        }
        const byId = new Map(parsed.data.items.map(item => [item.sessionId, item]))
        answer.items = answer.items.map(item => byId.get(item.sessionId) ?? item)
        return answer
    }

    protected stashPrefetchedPage(sessionId: string, query: string, background = false): PrefetchedPage {
        this.dropExpiredPrefetchedPages()
        const key = ApiClientMessages.prefetchedKey(sessionId, query)
        const existing = this.prefetchedPages.get(key)
        if (existing?.warmExpiresAt !== undefined && existing.stillRelevant?.() !== false) {
            existing.warm?.detach()
            existing.warm = undefined
            existing.at = Date.now()
            return existing
        }
        if (existing) this.forgetPrefetchedPage(key, existing)
        const controller = new AbortController()
        const startedAt = Date.now()
        // Each ApiClient has an immutable logical Hub. Bind even a completed
        // handoff to the credentials that fetched it, not just the session id.
        const token = this.getAuthToken()
        const isCurrent = () => token === this.getAuthToken()
        let received = false
        const response = this.request<MessagesResponse>(this.messagesUrl(sessionId, query), {
            signal: controller.signal,
            ...(background ? { priority: 'low' as const, onHeaders: () => { received = true } } : {})
        }).then(result => {
            if (!isCurrent()) throw new SupersededRequestError('Prefetch identity changed')
            return result
        })
        const entry: PrefetchedPage = {
            sessionId, query, at: startedAt, response, isCurrent,
            warmExpiresAt: background ? startedAt + WARM_PAGE_TTL_MS : undefined,
            headersArrived: background ? () => received : undefined,
            abort: (reason: unknown) => controller.abort(reason)
        }
        this.prefetchedPages.set(key, entry)
        void response.then(() => {
            if (!background) this.notePageTime(startedAt)
        }, () => {
            // A speculative failure after a tap but before getMessages is not reusable.
            if (background && !entry.warm) this.forgetPrefetchedPage(key, entry)
        })
        return entry
    }

    /**
     * A prefetched page was started on the tap, before anything could hand it
     * a signal. While it is out the browser holds the page's address: Chrome
     * lets one request for an address through at a time and keeps the next one
     * waiting behind it (measured: with the first page held on the wire, every
     * later ask for it waited too, 20 s each, and none reached the hub). So
     * the consumer that gives up waiting cuts the request itself.
     */
    protected cutPrefetchedWith(page: PrefetchedPage, signal: AbortSignal | undefined): void {
        if (!signal) return
        if (signal.aborted) {
            page.abort(signal.reason)
            return
        }
        signal.addEventListener('abort', () => page.abort(signal.reason), { once: true })
    }

    /**
     * The fingerprint list prefetched for `sessionId`'s open, whatever the hub
     * answered with, if nobody took it yet: the latest one when the session
     * was tapped twice.
     */
    protected takePrefetchedManifest(sessionId: string): PrefetchedPage | null {
        this.dropExpiredPrefetchedPages()
        let newestKey: string | null = null
        let newest: PrefetchedPage | null = null
        for (const [key, entry] of this.prefetchedPages) {
            if (entry.sessionId !== sessionId || !isReconcileManifestQuery(entry.query)) continue
            if (!newest || entry.at > newest.at) {
                newestKey = key
                newest = entry
            }
        }
        if (newestKey === null || !newest) return null
        this.prefetchedPages.delete(newestKey)
        return newest
    }

    /** Recovery must not consume a tap's earlier snapshot or recurse through getMessages. */
    protected freshReconcilePage(sessionId: string, signal?: AbortSignal): Promise<MessagesResponse> {
        const query = `limit=${MESSAGES_PAGE_MAX}&withRowHashes=1`
        const prefetched = this.takePrefetchedPage(sessionId, query)
        prefetched?.abort(new SupersededRequestError('Reconcile needs a fresh page'))
        return this.timedPage(() => this.request<MessagesResponse>(this.messagesUrl(sessionId, query), { signal }))
    }

    /**
     * One range query (before / after / around) under the negotiated
     * `timelineRange` contract. Returns the validated answer, or null when
     * this caller must not speak the contract right now — not negotiated, the
     * hub's explicit 409 disabled verdict (which also revokes the feature), or
     * an answer the shared schema or the request identity does not recognize.
     * Every other failure is thrown as-is: a range page never falls back over
     * a line that answered, only over an answer it cannot trust.
     */
    protected async timelineRangeAnswer(
        sessionId: string,
        intent: TimelineRangeIntent,
        projection: 'messages.v1' | 'messages.preview.v1',
        signal?: AbortSignal
    ): Promise<import('@berry/protocol/timeline').TimelineRangeResponse | null> {
        const held = this.currentTimelineFeatures()
        if (held?.timelineRange !== true) return null
        // After the answer is in hand, nothing may fall back to the GET this
        // caller always had — or answer with what the POST brought — once the
        // credentials or transport have moved: the fallback would re-send this
        // request under an identity it was never made under.
        const stillHeld = () => {
            if (held.token !== this.getAuthToken() || held.origin !== this.getActiveTransportOrigin()) {
                throw new SupersededRequestError('Timeline feature scope changed')
            }
        }
        let answer: unknown
        try {
            answer = await this.timedPage(() => this.request<unknown>(
                `/api/sessions/${encodeURIComponent(sessionId)}/timeline/query`, {
                    method: 'POST', signal, timeoutMs: READ_REQUEST_TIMEOUT_MS, readOnlyPost: true,
                    body: JSON.stringify({ contract: 1, projection, intent }),
                    // Never send the contract under rotated credentials or a
                    // failover origin — a 401 retry re-dispatches as a new token.
                    onDispatch: (auth, endpoint) => {
                        if (held.token !== auth || held.origin !== endpoint) {
                            throw new SupersededRequestError('Timeline feature scope changed')
                        }
                    }
                }
            ))
        } catch (error) {
            if (isTimelineUnavailableAnswer(error)) {
                stillHeld()
                // Only the grant this request was dispatched under may be
                // revoked: a newer bootstrap's grant is not an old failure's
                // to take away.
                if (this.timelineFeatures === held) this.revokeTimelineFeature('timelineRange')
                return null
            }
            // A body that is not JSON is an answer this contract cannot trust,
            // same as one that does not parse — not a line failure.
            if (error instanceof SyntaxError) {
                stillHeld()
                return null
            }
            throw error
        }
        // Keep schema code off the initial bundle and out of the legacy path.
        let schema: typeof import('@berry/protocol/timeline').TimelineRangeResponseSchema | undefined
        try {
            ({ TimelineRangeResponseSchema: schema } = await import('@berry/protocol/timeline'))
        } catch {
            stillHeld()
            return null
        }
        const parsed = schema.safeParse(answer)
        if (parsed.success && parsed.data.sessionId === sessionId
            && parsed.data.projection === projection && parsed.data.kind === intent.kind
            && (intent.kind === 'around'
                || (parsed.data.kind !== 'around' && parsed.data.data.page.limit === intent.limit))) {
            return parsed.data
        }
        // A page of another size than the one asked for is not the page asked
        // for, whatever its other merits: one fresh GET, under this identity only.
        stillHeld()
        return null
    }

    /** A history or catch-up page: the range contract when negotiated, the GET this client always had otherwise. */
    protected async timelineRangePage(
        sessionId: string,
        options: MessagesPageOptions,
        intent: RangePageIntent,
        signal?: AbortSignal
    ): Promise<MessagesResponse> {
        const { query, latestPage, catchUp } = this.messagesQuery(options)
        const legacy = () => this.fetchMessagesPage(
            sessionId, query, (latestPage && options.limit != null) || catchUp, signal
        )
        const answer = await this.timelineRangeAnswer(
            sessionId, intent,
            options.previewMode === true ? 'messages.preview.v1' : 'messages.v1', signal
        )
        if (answer && answer.kind !== 'around') {
            return answer.data
        }
        // Exactly one GET: an untrusted POST answer costs one page, never two.
        return await legacy()
    }

    protected async timelineReconcile(
        scope: TimelineScope, sessionId: string, mark: ReconcileMark, signal?: AbortSignal
    ): Promise<MessagesResponse> {
        const now = Date.now()
        const { sessions, token, origin } = scope
        for (const [id, entry] of sessions) {
            if (entry.expires <= now) sessions.delete(id)
        }
        const entry = sessions.get(sessionId)
        const generation = entry ? { ...entry } : { expires: now + TIMELINE_BASE_TTL_MS }
        sessions.set(sessionId, generation)
        const prior = entry?.baseline
        const base = prior?.next
        const checkCurrent = () => {
            if (signal?.aborted) throw signal.reason
            if (scope !== this.currentTimeline() || sessions.get(sessionId) !== generation) {
                throw new SupersededRequestError('Timeline query superseded')
            }
        }
        let answer: unknown
        try {
            answer = await this.timedPage(() => this.request<unknown>(
                `/api/sessions/${encodeURIComponent(sessionId)}/timeline/query`, {
                    method: 'POST', signal, timeoutMs: READ_REQUEST_TIMEOUT_MS, readOnlyPost: true,
                    body: JSON.stringify({
                        contract: 1, intent: { kind: 'tail', limit: MESSAGES_PAGE_MAX },
                        projection: TIMELINE_PROJECTION, base
                    }),
                    // Never replay a base under rotated credentials or a failover origin.
                    onDispatch: (auth, endpoint) => {
                        if (token !== auth || origin !== endpoint) throw new SupersededRequestError('Timeline scope changed')
                    }
                }
            ))
        } catch (error) {
            // parseErrorCode also accepts free-form `error`; only an explicit code revokes a capability.
            const unavailable = isTimelineUnavailableAnswer(error)
            if (!unavailable && !(error instanceof SyntaxError)) throw error
            checkCurrent()
            if (unavailable) this.timeline = undefined
            sessions.delete(sessionId)
            return this.freshReconcilePage(sessionId, signal)
        }
        // Keep schema code off the initial bundle and out of the legacy path.
        const { TimelineQueryResponseSchema, validateTimelineRows } = await import('@berry/protocol/timeline')
        checkCurrent()
        const parsed = TimelineQueryResponseSchema.safeParse(answer)
        if (parsed.success) {
            const response = parsed.data
            const { page, messages, result, next } = response
            const full = result === 'replace' || result === 'reset'
            if (response.sessionId === sessionId && response.projection === TIMELINE_PROJECTION
                && response.base === base && page.limit === MESSAGES_PAGE_MAX
                && page.epoch >= Math.max(mark.epoch, mark.seenEpoch ?? 0, prior?.epoch ?? 0)
                && matchesTimelineBaseline(response, prior)
                && validateTimelineRows(response, mark.rows)) {
                const manifest = new Map(page.rowHashes.map(({ id, hash }) => [id, hash]))
                sessions.set(sessionId, {
                    baseline: { next, epoch: page.epoch, manifest },
                    expires: Date.now() + TIMELINE_BASE_TTL_MS
                })
                // The store interprets rowHashes as a partial page and may ask for
                // another GET on an epoch change. A complete answer already has it.
                if (full) {
                    const { rowHashes: _, ...whole } = page
                    return { page: whole, messages }
                }
                return { page, messages }
            }
        }
        sessions.delete(sessionId)
        return this.freshReconcilePage(sessionId, signal)
    }

    /**
     * The gap-recovery reconcile (see ./reconcilePage). The page metadata —
     * cursors, hasMore, snapshot head, epoch — is always the whole page's;
     * only `messages` narrows to what the window is missing or holds stale.
     * The list rides along on the page (`page.rowHashes`): read under another
     * epoch than the window's rows were, it is the page's range as the hub
     * holds it now, and the window store checks its rows against it.
     */
    protected async getReconcilePage(sessionId: string, mark: ReconcileMark, signal?: AbortSignal): Promise<MessagesResponse> {
        const scope = this.currentTimeline()
        if (scope) return this.timelineReconcile(scope, sessionId, mark, signal)
        const wholePage = `limit=${MESSAGES_PAGE_MAX}`
        const fetchWholePage = () => this.fetchMessagesPage(sessionId, wholePage, true, signal)
        // A cold open, or a window saved before the hub labelled pages, differs
        // in most of the page: the page itself is the cheaper request.
        if (labelledRowCount(mark) < RECONCILE_MIN_LABELLED_ROWS) {
            return await fetchWholePage()
        }
        const fetchList = () => this.timedPage(() => this.request<MessagesResponse>(this.messagesUrl(sessionId, reconcileManifestQuery(mark.epoch)), { signal }))
        const isList = (response: MessagesResponse): response is ListResponse => response.page.rowHashes !== undefined
        let list: MessagesResponse
        const prefetched = this.takePrefetchedManifest(sessionId)
        if (!prefetched) {
            list = await fetchList()
        } else {
            this.cutPrefetchedWith(prefetched, signal)
            let taken: MessagesResponse | null = null
            try {
                taken = await prefetched.response
            } catch {
                // A prefetch nobody owed anything to: ask again.
            }
            if (taken && !isList(taken)) {
                // The hub answered with the page itself: an older hub, which
                // does not know the list is wanted under any epoch, once the
                // session's epoch has moved on — or a reset verdict. That page
                // is the answer, as it always was.
                return taken
            }
            // The list was asked for on the tap, next to the first page. One
            // read under an earlier epoch than the window has read a page
            // under (the first page found the epoch moved on after the list
            // was read) predates a removal that page already lacks: it is not
            // this window's to be checked against, so the list is asked for
            // again — and is answered by the page itself unless the hub knows
            // the parameter.
            list = taken && isReconcileList(taken, mark) ? taken : await fetchList()
        }
        // An older hub answers the plain page. So does the hub for a list it
        // will not serve (a reset verdict): the page is the answer then.
        if (!isList(list)) {
            return list
        }
        if (!isReconcileList(list, mark)) {
            // Read under an epoch the window has already read a page under:
            // it may still list rows that page lacked. The page is the answer.
            return await fetchWholePage()
        }
        const hashes = new Map<string, string>()
        if (!Array.isArray(list.page.rowHashes)) return this.freshReconcilePage(sessionId, signal)
        for (const item of list.page.rowHashes) {
            if (typeof item?.id !== 'string' || !item.id || typeof item.hash !== 'string' || !item.hash || hashes.has(item.id)) {
                return this.freshReconcilePage(sessionId, signal)
            }
            hashes.set(item.id, item.hash)
        }
        const changed = rowsToFetch(mark, list.page.rowHashes)
        if (changed.length > RECONCILE_MAX_IDS) {
            return await fetchWholePage()
        }
        let messages: MessagesResponse['messages'] = []
        if (changed.length > 0) {
            // Asked for under the epoch the list named. The hub answers an id
            // list it has since left with the page itself: the page then.
            const rows = await this.timedPage(() => this.request<MessagesResponse>(
                this.messagesUrl(
                    sessionId,
                    `limit=${MESSAGES_PAGE_MAX}&knownEpoch=${list.page.epoch}&withRowHashes=1&ids=${changed.map(encodeURIComponent).join(',')}`
                ),
                { signal }
            ))
            if (rows.page.epoch !== list.page.epoch) {
                return rows
            }
            const pending = new Set(changed)
            if (!Array.isArray(rows.messages) || rows.messages.length !== pending.size
                || rows.messages.some(row => !pending.delete(row?.id) || hashes.get(row.id) !== row.rowHash)) {
                return this.freshReconcilePage(sessionId, signal)
            }
            messages = rows.messages
        }
        return { messages, page: list.page }
    }

    async getMessageContext(
        sessionId: string,
        messageId: string,
        options: { signal?: AbortSignal } = {}
    ): Promise<MessageContextResponse | null> {
        // The bounded context window is exactly the range contract's `around`
        // intent: one POST instead of one GET when negotiated. A null answer
        // (the searched row is gone) is the GET's null, not a failure.
        const answer = await this.timelineRangeAnswer(
            sessionId, { kind: 'around', messageId }, 'messages.v1', options.signal
        )
        if (answer?.kind === 'around') {
            return answer.data
        }
        if (this.usesNativeCoreRoutes()) {
            const { nativeGetMessageContext } = await import('./coreSessionOps')
            return await nativeGetMessageContext(this.nativeCore(), sessionId, messageId, { signal: options.signal })
        }
        return await this.request<MessageContextResponse | null>(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/context`,
            { signal: options.signal }
        )
    }

    async getMessage(
        sessionId: string,
        messageId: string,
        options: { signal?: AbortSignal } = {}
    ): Promise<{ message: DecryptedMessage }> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeGetMessage } = await import('./coreSearch')
            return await nativeGetMessage(this.nativeCore(), sessionId, messageId, { signal: options.signal })
        }
        return await this.request<{ message: DecryptedMessage }>(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}`,
            { signal: options.signal }
        )
    }

    async getGitStatus(sessionId: string, options?: { signal?: AbortSignal }): Promise<GitCommandResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeGitStatus } = await import('./coreMachine')
            return await nativeGitStatus(this.nativeCore(), sessionId, options)
        }
        return await this.request<GitCommandResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/git-status`, options)
    }

    async getGitDiffNumstat(sessionId: string, staged: boolean, options?: { signal?: AbortSignal }): Promise<GitCommandResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeGitDiffNumstat } = await import('./coreMachine')
            return await nativeGitDiffNumstat(this.nativeCore(), sessionId, staged, options)
        }
        const params = new URLSearchParams()
        params.set('staged', staged ? 'true' : 'false')
        return await this.request<GitCommandResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/git-diff-numstat?${params.toString()}`, options)
    }

    async getGitDiffFile(sessionId: string, path: string, staged?: boolean, options?: { signal?: AbortSignal }): Promise<GitCommandResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeGitDiffFile } = await import('./coreMachine')
            return await nativeGitDiffFile(this.nativeCore(), sessionId, path, staged, options)
        }
        const params = new URLSearchParams()
        params.set('path', path)
        if (staged !== undefined) {
            params.set('staged', staged ? 'true' : 'false')
        }
        return await this.request<GitCommandResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/git-diff-file?${params.toString()}`, options)
    }

    async searchSessionFiles(sessionId: string, query: string, limit?: number, signal?: AbortSignal): Promise<FileSearchResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeSearchSessionFiles } = await import('./coreMachine')
            return await nativeSearchSessionFiles(this.nativeCore(), sessionId, query, limit, signal)
        }
        const params = new URLSearchParams()
        if (query) {
            params.set('query', query)
        }
        if (limit !== undefined) {
            params.set('limit', `${limit}`)
        }
        const qs = params.toString()
        return await this.request<FileSearchResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/files${qs ? `?${qs}` : ''}`, { signal })
    }

    async getGeneratedImageBlob(
        sessionId: string,
        imageId: string,
        options?: GeneratedImageRequestOptions
    ): Promise<Blob> {
        return await this.fetchGeneratedImageBlob(sessionId, imageId, options, 0)
    }

    protected async fetchGeneratedImageBlob(
        sessionId: string,
        imageId: string,
        options?: GeneratedImageRequestOptions,
        attempt: number = 0,
        overrideToken?: string | null
    ): Promise<Blob> {
        const { signal, timeoutMs } = options ?? {}
        const waitMs = timeoutMs !== undefined ? timeoutMs : GENERATED_IMAGE_TIMEOUT_MS
        const headers = new Headers()
        const liveToken = this.getToken ? this.getToken() : null
        const authToken = overrideToken !== undefined
            ? (overrideToken ?? (liveToken ?? this.token))
            : (liveToken ?? this.token)
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        const requestOrigin = this.getActiveTransportOrigin()
        // Core mode: artifact.image ids can be Rust hub file ids — fetch the
        // hub's file content endpoint instead of the legacy generated-images
        // route (which the Rust hub does not expose).
        const url = isCoreModeEnabled()
            ? `${resolveCoreConfig().httpBase}/api/v1/files/${encodeURIComponent(imageId)}/content?inline=1`
            : this.buildUrl(`/api/sessions/${encodeURIComponent(sessionId)}/generated-images/${encodeURIComponent(imageId)}`, requestOrigin)
        const wait = beginWait(signal, waitMs, true)
        // Set once the answer was noted with its status: the pool hears of a failed request once, not again as the error thrown for it.
        let failureNoted = false
        try {
            const fetchInit: RequestInit = {
                headers,
                ...(wait.signal ? { signal: wait.signal } : {})
            }
            let res = await fetchThroughAuthProxy(url, fetchInit)
            // A 5xx is told to the pool once its body is read (below): whether it is the hub's own answer is in the body.
            if (!isTransportFailureStatus(res.status)) this.noteTransportResponse(requestOrigin, res.status)
            // Hub returns ETag + immutable Cache-Control (#927). Default fetch cache stores 200
            // responses so remounts avoid RPC; on 304 the body is empty — read from cache.
            if (res.status === 304) {
                res = await fetchThroughAuthProxy(url, { ...fetchInit, cache: 'force-cache' })
            }
            if (res.status === 401 && attempt === 0 && this.onUnauthorized) {
                wait.stopWaiting()
                const refreshed = await this.onUnauthorized()
                if (refreshed) {
                    this.token = refreshed
                    return await this.fetchGeneratedImageBlob(sessionId, imageId, options, attempt + 1, refreshed)
                }
            }
            if (!res.ok) {
                const body = await res.text().catch(() => undefined)
                // A 5xx with the hub's own error body (a session whose machine is offline: 503 `rpc_target_missing`) is the hub
                // answering, and the entry carried it — told as `request` tells it, from the body.
                if (isTransportFailureStatus(res.status)) this.noteFailedAnswer(requestOrigin, res.status, body ?? '')
                failureNoted = true
                const code = body ? parseErrorCode(body) : undefined
                throw new ApiError(`HTTP ${res.status}`, res.status, code, body)
            }
            return await res.blob()
        } catch (error) {
            const thrown = wait.gaveUp() ? new ApiTimeoutError('GET', waitMs as number) : error
            if (!failureNoted) this.noteTransportError(requestOrigin, thrown)
            throw thrown
        } finally {
            wait.stopWaiting()
        }
    }

    /**
     * Exchange authenticated credentials for a 120-second single-file download
     * ticket (`POST /api/v1/files/{id}/download-ticket`) so the browser or
     * mobile OS download manager can stream the file directly without putting
     * a bearer token in the URL or buffering large files in JS memory.
     */
    async createFileDownloadTicket(fileId: string): Promise<{
        fileId: string
        ticket: string
        expiresAt: number
        downloadUrl: string
        inlineUrl: string
    }> {
        const headers = new Headers({ 'content-type': 'application/json' })
        const liveToken = this.getToken ? this.getToken() : null
        const authToken = liveToken ?? this.token
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        const base = isCoreModeEnabled()
            ? resolveCoreConfig().httpBase.replace(/\/+$/, '')
            : (this.getActiveTransportOrigin() ?? '').replace(/\/+$/, '')
        const url = `${base}/api/v1/files/${encodeURIComponent(fileId)}/download-ticket`
        const res = await fetchThroughAuthProxy(url, { method: 'POST', headers })
        if (!res.ok) {
            const body = await res.text().catch(() => undefined)
            const code = body ? parseErrorCode(body) : undefined
            throw new ApiError(`HTTP ${res.status}`, res.status, code, body)
        }
        const data = await res.json() as {
            fileId: string
            ticket: string
            expiresAt: number
            downloadUrl: string
            inlineUrl: string
        }
        const resolveRel = (path: string) => (path.startsWith('http://') || path.startsWith('https://'))
            ? path
            : `${base}${path.startsWith('/') ? '' : '/'}${path}`
        return {
            ...data,
            downloadUrl: resolveRel(data.downloadUrl),
            inlineUrl: resolveRel(data.inlineUrl),
        }
    }

    /**
     * Update mutable file metadata such as `pinned` (`PATCH /api/v1/files/{id}`).
     */
    async patchFile(
        fileId: string,
        patch: { pinned?: boolean; title?: string; expiresAt?: number | null }
    ): Promise<{ file: Record<string, unknown> }> {
        const headers = new Headers({ 'content-type': 'application/json' })
        const liveToken = this.getToken ? this.getToken() : null
        const authToken = liveToken ?? this.token
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        const base = isCoreModeEnabled()
            ? resolveCoreConfig().httpBase.replace(/\/+$/, '')
            : (this.getActiveTransportOrigin() ?? '').replace(/\/+$/, '')
        const url = `${base}/api/v1/files/${encodeURIComponent(fileId)}`
        const res = await fetchThroughAuthProxy(url, {
            method: 'PATCH',
            headers,
            body: JSON.stringify(patch),
        })
        if (!res.ok) {
            const body = await res.text().catch(() => undefined)
            const code = body ? parseErrorCode(body) : undefined
            throw new ApiError(`HTTP ${res.status}`, res.status, code, body)
        }
        return await res.json() as { file: Record<string, unknown> }
    }

    /**
     * Create a time-limited, revocable public share link for a delivered file
     * (`POST /api/v1/files/{id}/share`, P11 Phase 3). The plaintext `token` is
     * returned once; `url` is resolved to an absolute `/s/{token}` link.
     */
    async createFileShare(
        fileId: string,
        options: { expiresInSeconds?: number; maxDownloads?: number } = {}
    ): Promise<{ share: FileShareLinkDto; token: string; url: string }> {
        const headers = new Headers({ 'content-type': 'application/json' })
        const liveToken = this.getToken ? this.getToken() : null
        const authToken = liveToken ?? this.token
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        const base = isCoreModeEnabled()
            ? resolveCoreConfig().httpBase.replace(/\/+$/, '')
            : (this.getActiveTransportOrigin() ?? '').replace(/\/+$/, '')
        const payload: { expiresInSeconds?: number; maxDownloads?: number } = {}
        if (options.expiresInSeconds !== undefined) payload.expiresInSeconds = options.expiresInSeconds
        if (options.maxDownloads !== undefined) payload.maxDownloads = options.maxDownloads
        const url = `${base}/api/v1/files/${encodeURIComponent(fileId)}/share`
        const res = await fetchThroughAuthProxy(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
        })
        if (!res.ok) {
            const body = await res.text().catch(() => undefined)
            const code = body ? parseErrorCode(body) : undefined
            throw new ApiError(`HTTP ${res.status}`, res.status, code, body)
        }
        const data = await res.json() as { share: FileShareLinkDto; token: string; url: string }
        const resolveRel = (path: string) => (path.startsWith('http://') || path.startsWith('https://'))
            ? path
            : `${base}${path.startsWith('/') ? '' : '/'}${path}`
        return { ...data, url: resolveRel(data.url) }
    }

    /** List share-link metadata for a file (`GET /api/v1/files/{id}/shares`). */
    async listFileShares(fileId: string): Promise<{ shares: FileShareLinkDto[] }> {
        const headers = new Headers()
        const liveToken = this.getToken ? this.getToken() : null
        const authToken = liveToken ?? this.token
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        const base = isCoreModeEnabled()
            ? resolveCoreConfig().httpBase.replace(/\/+$/, '')
            : (this.getActiveTransportOrigin() ?? '').replace(/\/+$/, '')
        const url = `${base}/api/v1/files/${encodeURIComponent(fileId)}/shares`
        const res = await fetchThroughAuthProxy(url, { method: 'GET', headers })
        if (!res.ok) {
            const body = await res.text().catch(() => undefined)
            const code = body ? parseErrorCode(body) : undefined
            throw new ApiError(`HTTP ${res.status}`, res.status, code, body)
        }
        return await res.json() as { shares: FileShareLinkDto[] }
    }

    /** Revoke a share link (`DELETE /api/v1/files/{id}/share/{shareId}`). */
    async revokeFileShare(fileId: string, shareId: string): Promise<{ share: FileShareLinkDto }> {
        const headers = new Headers()
        const liveToken = this.getToken ? this.getToken() : null
        const authToken = liveToken ?? this.token
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        const base = isCoreModeEnabled()
            ? resolveCoreConfig().httpBase.replace(/\/+$/, '')
            : (this.getActiveTransportOrigin() ?? '').replace(/\/+$/, '')
        const url = `${base}/api/v1/files/${encodeURIComponent(fileId)}/share/${encodeURIComponent(shareId)}`
        const res = await fetchThroughAuthProxy(url, { method: 'DELETE', headers })
        if (!res.ok) {
            const body = await res.text().catch(() => undefined)
            const code = body ? parseErrorCode(body) : undefined
            throw new ApiError(`HTTP ${res.status}`, res.status, code, body)
        }
        return await res.json() as { share: FileShareLinkDto }
    }

}
