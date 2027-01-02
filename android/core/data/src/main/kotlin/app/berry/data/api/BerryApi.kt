package app.berry.data.api

import java.util.UUID
import app.berry.data.compat.CompatHost
import app.berry.data.compat.CompatTimeout
import app.berry.data.compat.CoreCompatCallbacks
import app.berry.data.compat.LegacyCompatRouter
import app.berry.data.compat.CompatHostState
import java.util.concurrent.ConcurrentHashMap
import okio.Buffer

import app.berry.data.clock.HubClock
import app.berry.data.store.BotApi
import app.berry.data.store.WARM_BUDGET
import app.berry.data.store.WarmSessionCache
import app.berry.protocol.wire.BotDeletedResponse
import app.berry.protocol.wire.DbPruneCancelResponse
import app.berry.protocol.wire.DbPruneDryRunResponse
import app.berry.protocol.wire.DbPruneRunRequest
import app.berry.protocol.wire.DbPruneStartResponse
import app.berry.protocol.wire.DbPruneStatus
import app.berry.protocol.wire.SessionHistoryRetentionRequest
import app.berry.protocol.wire.GeminiTokenResponse
import app.berry.protocol.wire.QwenTokenResponse
import app.berry.protocol.wire.TranscriptionCredentialStatus
import app.berry.protocol.wire.TranscriptionCredentialsUpdate
import app.berry.protocol.wire.VoiceBackendResponse
import app.berry.protocol.wire.VoiceTokenResponse
import app.berry.protocol.wire.VoicesResponse
import app.berry.protocol.wire.BotItemCommentRequest
import app.berry.protocol.wire.BotItemEventsResponse
import app.berry.protocol.wire.BotItemListResponse
import app.berry.protocol.wire.BotListResponse
import app.berry.protocol.wire.BotResponse
import app.berry.protocol.wire.BotWorkersResponse
import app.berry.protocol.wire.CreateBotItemRequest
import app.berry.protocol.wire.CreateBotRequest
import app.berry.protocol.wire.NeedsYouResponse
import app.berry.protocol.wire.AddModelCatalogModelRequest
import app.berry.protocol.wire.AgentModelConfigStatusResponse
import app.berry.protocol.wire.ModelCallAuditResponse
import app.berry.protocol.wire.ModelCatalogStatusResponse
import app.berry.protocol.wire.SetModelCatalogModelsShownRequest
import app.berry.protocol.wire.UpdateBotItemRequest
import app.berry.protocol.wire.UpdateBotRequest
import app.berry.protocol.wire.UpdateModelCatalogModelRequest
import app.berry.protocol.wire.UpdateModelCatalogSourceRequest
import app.berry.protocol.wire.SessionReadStateRequest
import app.berry.protocol.wire.SessionRestartAllRequest
import app.berry.protocol.wire.SessionRestartCancelResponse
import app.berry.protocol.wire.SessionRestartDryRun
import app.berry.protocol.wire.SessionRestartPlanCounts
import app.berry.protocol.wire.SessionRestartStaleJob
import app.berry.protocol.wire.countsWithMeters
import app.berry.protocol.wire.SessionRestartCurrentRun
import app.berry.protocol.wire.SessionRestartOutcomes
import app.berry.protocol.wire.SessionRestartRequest
import app.berry.protocol.wire.SessionRestartResponse
import app.berry.protocol.wire.SessionRestartRun
import app.berry.protocol.wire.SessionRestartRunStarted
import app.berry.protocol.wire.SessionReadStateResponse
import app.berry.data.auth.HubUrls
import app.berry.protocol.wire.AgentAvailabilityResponse
import app.berry.protocol.wire.AgentDirectory
import app.berry.protocol.wire.HubCapabilities
import app.berry.protocol.wire.decodeAgentDirectory
import app.berry.protocol.wire.decodeAgentProfile
import app.berry.protocol.wire.AgentProfile
import app.berry.protocol.wire.ApprovePermissionRequest
import app.berry.protocol.wire.AuthRequest
import app.berry.data.auth.AuthMeResponse
import app.berry.data.auth.authResponseFromMe
import app.berry.protocol.wire.AuthResponse
import app.berry.protocol.wire.AgyModelsResponse
import app.berry.protocol.wire.CancelMessageResponse
import app.berry.protocol.wire.MessageContextResponse
import app.berry.protocol.wire.ModelErrorBridgeResponse
import app.berry.protocol.wire.RetryIndeterminateMessageResponse
import app.berry.protocol.wire.UpgradeRunnerRequest
import app.berry.protocol.wire.UpgradeRunnerResponse
import app.berry.protocol.wire.HubUpgradeCancelResponse
import app.berry.protocol.wire.HubUpgradeCheck
import app.berry.protocol.wire.HubUpgradeRequest
import app.berry.protocol.wire.HubUpgradeStatus
import app.berry.protocol.wire.UpgradeModes
import app.berry.protocol.wire.DeliverQueuedMessageNowResponse
import app.berry.protocol.wire.ForceStopRequest
import app.berry.protocol.wire.ForceStopResponse
import app.berry.protocol.wire.CursorChatStoreStatus
import app.berry.protocol.wire.CodexArchiveSessionRequest
import app.berry.protocol.wire.CodexArchiveSessionResponse
import app.berry.protocol.wire.CodexDesktopScriptResponse
import app.berry.protocol.wire.CodexDesktopStatusResponse
import app.berry.protocol.wire.CodexDesktopSyncRequest
import app.berry.protocol.wire.CodexDuplicateSessionsResponse
import app.berry.protocol.wire.CodexLocalSessionsResponse
import app.berry.protocol.wire.CodexMergeDuplicateSessionsResponse
import app.berry.protocol.wire.CodexModelsResponse
import app.berry.protocol.wire.CopilotModelsResponse
import app.berry.protocol.wire.CursorModelsResponse
import app.berry.protocol.wire.DeleteMessageRequest
import app.berry.protocol.wire.DeleteMessageResponse
import app.berry.protocol.wire.DeleteUploadRequest
import app.berry.protocol.wire.DeleteUploadResponse
import app.berry.protocol.wire.DenyPermissionRequest
import app.berry.protocol.wire.FileReadResponse
import app.berry.protocol.wire.FileSearchResponse
import app.berry.protocol.wire.GitCommandResponse
import app.berry.protocol.wire.GrokModelsResponse
import app.berry.protocol.wire.GrokReasoningEffortResponse
import app.berry.protocol.wire.BerryJson
import app.berry.protocol.wire.HubHealthResponse
import app.berry.protocol.wire.KimiModelsResponse
import app.berry.protocol.wire.ListDirectoryResponse
import app.berry.protocol.wire.MachineAgentQuotasResponse
import app.berry.protocol.wire.MachineListDirectoryRequest
import app.berry.protocol.wire.MachineListDirectoryResponse
import app.berry.protocol.wire.MachinePathsExistsRequest
import app.berry.protocol.wire.MachinePathsExistsResponse
import app.berry.protocol.wire.MachineRecoveryResponse
import app.berry.protocol.wire.AttendedUpgradesResponse
import app.berry.protocol.wire.DeliveryVerifyResponseWire
import app.berry.protocol.wire.MachinesResponse
import app.berry.protocol.wire.RestartRunnerResponse
import app.berry.protocol.wire.MessagesResponse
import app.berry.protocol.wire.TimelineTailResponse
import app.berry.protocol.wire.TimelineTailQuery
import app.berry.protocol.wire.TimelineRangeQuery
import app.berry.protocol.wire.TimelineRangeResponse
import app.berry.protocol.wire.TimelineRangeIntent
import app.berry.protocol.wire.TimelineCursor
import app.berry.protocol.wire.PreviewBatchQuery
import app.berry.protocol.wire.PreviewBatchResponse
import app.berry.protocol.wire.ChangeCheckQuery
import app.berry.protocol.wire.ChangeCheckResponse
import app.berry.protocol.wire.PREVIEW_BATCH_MAX_BYTES
import app.berry.protocol.wire.PREVIEW_MAX_BYTES_MIN
import app.berry.protocol.wire.TIMELINE_BATCH_MAX
import app.berry.protocol.wire.TIMELINE_PROJECTION_FULL
import app.berry.protocol.wire.TIMELINE_PROJECTION_PREVIEW
import app.berry.protocol.wire.TIMELINE_RANGE_VERSION
import app.berry.protocol.wire.timelineBaseTokenValid
import app.berry.protocol.wire.timelineSessionKeyValid
import app.berry.protocol.window.TimelineRangeValidation
import app.berry.protocol.wire.OpencodeModelsResponse
import app.berry.protocol.wire.OpencodeModelVariantsResponse
import app.berry.protocol.wire.OpencodeReasoningEffortResponse
import app.berry.protocol.wire.BranchConversationRequest
import app.berry.protocol.wire.BranchConversationResponse
import app.berry.protocol.wire.ClaudeModelsResponse
import app.berry.protocol.wire.PiModelsResponse
import app.berry.protocol.wire.DshModelsResponse
import app.berry.protocol.wire.HermesModelsResponse
import app.berry.protocol.wire.ZcodeModelsResponse
import app.berry.protocol.wire.PiImportSessionsRequest
import app.berry.protocol.wire.LocalImportFlavor
import app.berry.protocol.wire.LocalImportRequest
import app.berry.protocol.wire.LocalImportResponse
import app.berry.protocol.wire.LocalSessionsResponse
import app.berry.protocol.wire.PiImportSessionsResponse
import app.berry.protocol.wire.PiLocalSessionsResponse
import app.berry.protocol.wire.PasskeyListResponse
import app.berry.protocol.wire.PasskeyLoginResponse
import app.berry.protocol.wire.PasskeyLoginVerifyRequest
import app.berry.protocol.wire.PasskeyOptionsRequest
import app.berry.protocol.wire.PasskeyRegisterVerifyRequest
import app.berry.protocol.wire.QueuedStateRequest
import app.berry.protocol.wire.QueuedStateResponse
import app.berry.protocol.wire.CreateSessionTaskRequest
import app.berry.protocol.wire.SessionTaskDeleteResponse
import app.berry.protocol.wire.SessionTaskListResponse
import app.berry.protocol.wire.SessionTaskResponse
import app.berry.protocol.wire.SessionTaskRunListResponse
import app.berry.protocol.wire.UpdateSessionTaskRequest
import app.berry.protocol.wire.toJson
import app.berry.protocol.wire.RegisterDeviceRequest
import app.berry.protocol.wire.RenameMachineRequest
import app.berry.protocol.wire.AttachedJob
import app.berry.protocol.wire.ClearStaleSessionJobRequest
import app.berry.protocol.wire.ForkBoundary
import app.berry.protocol.wire.ForkConversationRequest
import app.berry.protocol.wire.ForkConversationResponse
import app.berry.protocol.wire.ForkPreviewRequest
import app.berry.protocol.wire.ForkPreviewResponse
import app.berry.protocol.wire.SetSessionTranslateInputRequest
import app.berry.protocol.wire.ExternalRefsResponse
import app.berry.protocol.wire.FeaturesResponse
import app.berry.protocol.wire.GithubPrExternalRef
import app.berry.protocol.wire.UpdateFeaturesRequest
import app.berry.protocol.wire.UpsertExternalRefRequest
import app.berry.protocol.wire.HubSettingsResponse
import app.berry.protocol.wire.ReopenSessionResponse
import app.berry.protocol.wire.ResumeSessionRequest
import app.berry.protocol.wire.ResumeSessionResponse
import app.berry.protocol.wire.RewindConversationRequest
import app.berry.protocol.wire.RewindConversationResponse
import app.berry.protocol.wire.ScratchlistEntriesResponse
import app.berry.protocol.wire.ScratchlistSessionIdsResponse
import app.berry.protocol.wire.ScratchlistEntryCreateRequest
import app.berry.protocol.wire.ScratchlistEntryResponse
import app.berry.protocol.wire.ScratchlistEntryUpdateRequest
import app.berry.protocol.wire.ScratchlistLimitsResponse
import app.berry.protocol.wire.ScratchlistUploadResponse
import app.berry.protocol.wire.SESSION_EXPORT_SCHEMA_VERSION
import app.berry.protocol.wire.SendMessageRequest
import app.berry.protocol.wire.SessionCommandReceipt
import app.berry.protocol.wire.SessionCommandRequest
import app.berry.protocol.wire.requireSessionCommandId
import app.berry.protocol.wire.sessionCommandId
import app.berry.protocol.wire.SessionContentMatchesResponse
import app.berry.protocol.wire.SessionContentSearchRequest
import app.berry.protocol.wire.SessionContentSearchResponse
import app.berry.protocol.wire.SessionExportResponse
import app.berry.protocol.wire.SessionResponse
import app.berry.protocol.wire.SessionJobsResponse
import app.berry.protocol.wire.SessionsResponse
import app.berry.protocol.wire.SetSessionPinRequest
import app.berry.protocol.wire.HubSettings
import app.berry.protocol.wire.SessionTitleSuggestionResponse
import app.berry.protocol.wire.SkillsResponse
import app.berry.protocol.wire.SlashCommandsResponse
import app.berry.protocol.wire.SpawnResponse
import app.berry.protocol.wire.SpawnSessionRequest
import app.berry.protocol.wire.SqliteStorageUsageResponse
import app.berry.protocol.wire.SteerQueuedMessageResponse
import app.berry.protocol.wire.RealtimeTranscriptionTokenRequest
import app.berry.protocol.wire.RealtimeTranscriptionTokenResponse
import app.berry.protocol.wire.TranscriptionProvidersResponse
import app.berry.protocol.wire.TranscriptionResponse
import app.berry.protocol.wire.UnregisterDeviceRequest
import app.berry.protocol.wire.UpdateHubSettingsRequest
import app.berry.protocol.wire.UpdateSessionSummaryRequest
import app.berry.protocol.wire.AbortChunkedUploadResponse
import app.berry.protocol.wire.InitChunkedUploadRequest
import app.berry.protocol.wire.InitChunkedUploadResponse
import app.berry.protocol.wire.SingleMessageResponse
import app.berry.protocol.wire.UploadChunkResponse
import app.berry.protocol.wire.UploadFileRequest
import app.berry.protocol.wire.UploadFileResponse
import app.berry.protocol.wire.UsageQuotasResponse
import app.berry.protocol.wire.UsageSummaryResponse
import app.berry.protocol.wire.VisibilityRequest
import java.io.IOException
import java.io.InterruptedIOException
import java.net.SocketTimeoutException
import java.util.Base64
import java.util.concurrent.TimeUnit
import kotlin.coroutines.cancellation.CancellationException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.SerializationException
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

/** Raw generated-image payload (`GET /api/sessions/:id/generated-images/:imageId`). */
class GeneratedImage(
    val bytes: ByteArray,
    /** `Content-Type` response header, e.g. `image/png`. */
    val mimeType: String?,
)

/**
 * A message attachment's inline preview bytes
 * (`GET /api/sessions/:id/messages/:messageId/attachments/:attachmentId/preview`):
 * the hub serves the image the message page left out, typed as an image.
 */
class MessageAttachmentPreview(
    val bytes: ByteArray,
    /** `Content-Type` response header, e.g. `image/jpeg`. */
    val mimeType: String?,
)

/** Raw scratchlist-attachment payload (`GET /api/sessions/:id/scratchlist/attachments/:attachmentId`). */
class ScratchlistAttachmentFile(
    val bytes: ByteArray,
    /** `Content-Type` response header (stored attachment metadata). */
    val mimeType: String?,
)

/**
 * Typed REST surface of one hub — plain OkHttp + kotlinx.serialization
 * ([BerryJson]), one suspend method per endpoint, all funneled through
 * [request]. Paths/queries/bodies per `docs/api/client-contract/rest.md`;
 * `web/src/api/client.ts` is the reference consumer.
 *
 * - [client] carries `AuthInterceptor` + `TokenAuthenticator` (silent 401
 *   re-auth); every `/api` method uses it.
 * - [imageClient] is [client] plus a disk `Cache` for the immutable
 *   generated-image bytes (the hub sends `ETag` + `immutable`, so OkHttp
 *   revalidates with `If-None-Match` and answers 304s from disk).
 * - [authClient] is the bare client: `POST /api/auth` (unauthenticated by
 *   definition, and must not recurse into the authenticator) and `GET /health`
 *   (outside `/api`, no auth).
 *
 * Non-2xx responses throw [ApiError]. RPC-wrapped endpoints (slash-commands,
 * skills, uploads, list-directory, spawn, …) can also fail with HTTP 200 +
 * `{success: false}` — callers must check the envelope
 * (`docs/api/client-contract/errors.md#rpc-wrapped-endpoints`).
 */
class BerryApi internal constructor(
    baseUrl: HttpUrl,
    private val client: OkHttpClient,
    private val imageClient: OkHttpClient = client,
    private val authClient: OkHttpClient = client,
    internal val callTimeouts: BerryCallTimeouts = BerryCallTimeouts.DEFAULT,
    private val uploadRetryDelayMs: suspend (Long) -> Unit = { delay(it) },
    /**
     * The hub's clock, sampled from `GET /api/sessions`'s `serverTime` (web
     * `ApiClient.getSessions`): a reservation is taken before the request and the
     * answer observed against it. Null keeps this client's answers unsampled (tests).
     */
    private val hubClock: HubClock? = null,
    private val clockMs: () -> Long = System::currentTimeMillis,
    private val scopeTokenProvider: () -> String? = { null },
    private val pairedClient: Boolean = false,
) : ChatSessionApi, SessionTasksApi, BotApi, ModelCatalogApi, VoiceApi {
    /** Public production entry point: cleartext hub origins are rejected. */
    constructor(
        hubUrl: String,
        client: OkHttpClient,
        imageClient: OkHttpClient = client,
        authClient: OkHttpClient = client,
        hubClock: HubClock? = null,
    ) : this(
        baseUrl = requireHttpsBaseUrl(hubUrl),
        client = client,
        imageClient = imageClient,
        authClient = authClient,
        callTimeouts = BerryCallTimeouts.DEFAULT,
        hubClock = hubClock,
    )

    private val baseUrl: HttpUrl = baseUrl.newBuilder()
        .encodedPath("/")
        .query(null)
        .fragment(null)
        .build()

    /** Normalized hub origin this instance talks to. */
    val hubUrl: String = baseUrl.toString().removeSuffix("/")

    // ------------------------------------------------------ legacy→v1 compat --

    private val compatRouter = LegacyCompatRouter()
    private val compatState = CompatHostState()
    private val compatOnlineMachines = ConcurrentHashMap<String, Set<String>>()
    private val compatSessionDtos = ConcurrentHashMap<String, JsonObject>()

    /**
     * Route legacy `/api/...` calls through the Berry Protocol v1 compat layer
     * (the Android twin of web's `?core=rust` facade). Off until
     * [enableLegacyCompat] is called by the hub graph; legacy JVM tests keep
     * talking to their mock servers untouched.
     */
    fun enableLegacyCompat(callbacks: CoreCompatCallbacks = CoreCompatCallbacks()) {
        compatState.callbacks = callbacks
    }

    val legacyCompatEnabled: Boolean get() = compatState.callbacks != null

    private val compatHost = object : CompatHost {
        override suspend fun v1(
            method: String,
            path: String,
            query: Map<String, String?>,
            body: String?,
            tier: CompatTimeout,
        ): String = compatV1(method, path, query, body, tier)

        override suspend fun viewJson(sessionId: String): String? =
            compatState.callbacks?.viewJson?.invoke(sessionId)

        override fun publish(sessionId: String, event: app.berry.protocol.wire.SyncEvent) {
            compatState.callbacks?.publish?.invoke(sessionId, event)
        }

        override fun setVisibility(visible: Boolean) {
            compatState.callbacks?.setVisibility?.invoke(visible) ?: Unit
        }

        override fun now(): Long = clockMs()

        override fun namespace(): String? = compatState.callbacks?.namespace?.invoke()

        override fun appVersion(): String = compatState.callbacks?.appVersion?.invoke() ?: ""

        override fun cachedOnlineMachineIds(): Set<String>? = compatOnlineMachines[hubUrl]

        override fun rememberOnlineMachineIds(ids: Set<String>?) {
            if (ids == null) compatOnlineMachines.remove(hubUrl) else compatOnlineMachines[hubUrl] = ids
        }

        override fun rememberSessionDto(sessionId: String, dto: JsonObject) {
            compatSessionDtos[sessionId] = dto
            if (compatSessionDtos.size > 512) {
                val iterator = compatSessionDtos.keys.iterator()
                if (iterator.hasNext()) {
                    iterator.next()
                    iterator.remove()
                }
            }
        }

        override fun cachedSessionDto(sessionId: String): JsonObject? = compatSessionDtos[sessionId]
    }

    private suspend fun compatV1(
        method: String,
        path: String,
        query: Map<String, String?>,
        body: String?,
        tier: CompatTimeout,
    ): String {
        val builder = baseUrl.newBuilder()
        for (segment in path.split('/')) {
            if (segment.isNotEmpty()) {
                builder.addPathSegment(java.net.URLDecoder.decode(segment, "UTF-8"))
            }
        }
        for ((key, value) in query) {
            if (value != null) builder.addQueryParameter(key, value)
        }
        val requestBody = body?.toRequestBody(JSON_MEDIA_TYPE)
        val callTier = when (tier) {
            CompatTimeout.DEFAULT -> CallTimeoutTier.DEFAULT
            CompatTimeout.MODEL_SWITCH -> CallTimeoutTier.MODEL_SWITCH
            CompatTimeout.ARCHIVE -> CallTimeoutTier.ARCHIVE
            CompatTimeout.FORK_CONFIRM -> CallTimeoutTier.FORK_CONFIRM
            CompatTimeout.EXEMPT -> CallTimeoutTier.EXEMPT
        }
        return executeRaw(method, builder.build(), requestBody, client, callTier)
    }

    private fun isLegacyCompatPath(segments: List<String>): Boolean {
        if (segments.size < 2 || segments[0] != "api") return false
        val second = segments[1]
        if (second == "v1" || second == "auth" || second == "passkey") return false
        return true
    }

    /** Short-timeout client for `POST /api/visibility` (shares pool & dispatcher). */
    internal val visibilityClient: OkHttpClient = client.newBuilder()
        .callTimeout(callTimeouts.visibilityMs, TimeUnit.MILLISECONDS)
        .build()

    /** Message page / context fetch client (20 s total call timeout, shares pool & dispatcher). */
    internal val messagesClient: OkHttpClient = client.newBuilder()
        .callTimeout(callTimeouts.messagesMs, TimeUnit.MILLISECONDS)
        .build()

    /** Regular write operations client (30 s total call timeout, shares pool & dispatcher). */
    internal val writeClient: OkHttpClient = client.newBuilder()
        .callTimeout(callTimeouts.writeMs, TimeUnit.MILLISECONDS)
        .build()

    /**
     * Model switch client (40 s total call timeout, and a read timeout of at least that; shares pool & dispatcher).
     * Longer than [writeClient] because the hub's `POST /sessions/:id/model`
     * answers no earlier than the session's process does: up to its 4 s
     * capability wait plus the 30 s deadline of the config RPC it sends
     * (`SyncEngine.CAPABILITY_WAIT_MS` + `DEFAULT_RPC_TIMEOUT_MS`). A client
     * that gave up at 30 s reported a switch as not confirmed while the hub
     * went on to apply it (MS-hubclients-1).
     */
    internal val modelSwitchClient: OkHttpClient = client.newBuilder()
        // The budget is the tier's own, as the archive tier's is: a read timeout of the client it is built from that is
        // under it would end the wait first — as a SocketTimeoutException, which is not the "no answer within N s" of a
        // call timeout, and would come before the hub's answer to its longest ordinary path.
        .readTimeout(maxOf(client.readTimeoutMillis.toLong(), callTimeouts.modelSwitchMs), TimeUnit.MILLISECONDS)
        .callTimeout(callTimeouts.modelSwitchMs, TimeUnit.MILLISECONDS)
        .build()

    /** Auth write operations client (`POST /api/auth`, passkey login, 30 s total call timeout). */
    private val authWriteClient: OkHttpClient = authClient.newBuilder()
        .callTimeout(callTimeouts.writeMs, TimeUnit.MILLISECONDS)
        .build()

    /** Archive operations client (120 s total call timeout & read timeout, shares pool & dispatcher). */
    internal val archiveClient: OkHttpClient = client.newBuilder()
        .readTimeout(maxOf(client.readTimeoutMillis.toLong(), callTimeouts.archiveMs), TimeUnit.MILLISECONDS)
        .callTimeout(callTimeouts.archiveMs, TimeUnit.MILLISECONDS)
        .build()

    /** Fork confirmation client (240 s total call timeout & read timeout — covers Hub's 225 s DSH fork + spawn + bind budget). */
    internal val forkConfirmClient: OkHttpClient = client.newBuilder()
        .readTimeout(maxOf(client.readTimeoutMillis.toLong(), callTimeouts.forkConfirmMs), TimeUnit.MILLISECONDS)
        .callTimeout(callTimeouts.forkConfirmMs, TimeUnit.MILLISECONDS)
        .build()

    /**
     * Catalog recollect client (180 s total call timeout & read timeout, shares pool & dispatcher).
     * The hub asks every online machine in turn and answers only once they have all reported,
     * so this one waits out a whole fleet rather than one machine.
     */
    internal val catalogCollectClient: OkHttpClient = client.newBuilder()
        .readTimeout(maxOf(client.readTimeoutMillis.toLong(), callTimeouts.catalogCollectMs), TimeUnit.MILLISECONDS)
        .callTimeout(callTimeouts.catalogCollectMs, TimeUnit.MILLISECONDS)
        .build()

    /** Exempt client for large uploads / exports (no call timeout, shares pool & dispatcher). */
    internal val exemptClient: OkHttpClient = client.newBuilder()
        .callTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    // ---------------------------------------------------------------- core --

    internal enum class CallTimeoutTier {
        /** GET uses the passed client as-is; non-GET writes apply the 30 s write callTimeout. */
        DEFAULT,
        /** Message page / context fetches (20 s). */
        MESSAGES,
        /** Archive endpoints (120 s). */
        ARCHIVE,
        /** Fork confirmation endpoints (240 s — outlasts Hub's 225 s DSH fork + spawn + bind budget). */
        FORK_CONFIRM,
        /** Visibility heartbeats (5 s). */
        VISIBILITY,
        /** Model switches: outlast the hub's 4 s capability wait + 30 s config RPC (40 s). */
        MODEL_SWITCH,
        /** Recollecting every online machine's model list from the settings page (180 s). */
        CATALOG_COLLECT,
        /** Large uploads / exports (exempt from callTimeout). */
        EXEMPT,
    }

    private fun resolveClientAndTimeout(
        method: String,
        base: OkHttpClient,
        tier: CallTimeoutTier,
    ): Pair<OkHttpClient, Long?> = when (tier) {
        CallTimeoutTier.MESSAGES -> messagesClient to callTimeouts.messagesMs
        CallTimeoutTier.ARCHIVE -> archiveClient to callTimeouts.archiveMs
        CallTimeoutTier.FORK_CONFIRM -> forkConfirmClient to callTimeouts.forkConfirmMs
        CallTimeoutTier.VISIBILITY -> visibilityClient to callTimeouts.visibilityMs
        CallTimeoutTier.MODEL_SWITCH -> modelSwitchClient to callTimeouts.modelSwitchMs
        CallTimeoutTier.CATALOG_COLLECT -> catalogCollectClient to callTimeouts.catalogCollectMs
        CallTimeoutTier.EXEMPT -> exemptClient to null
        CallTimeoutTier.DEFAULT -> {
            if (method.equals("GET", ignoreCase = true)) {
                base to base.callTimeoutMillis.takeIf { it > 0 }?.toLong()
            } else {
                val writeTarget = if (base === authClient) authWriteClient else writeClient
                writeTarget to callTimeouts.writeMs
            }
        }
    }

    private suspend fun executeRaw(
        method: String,
        url: HttpUrl,
        body: RequestBody?,
        baseClient: OkHttpClient,
        tier: CallTimeoutTier,
        cancellableBodyRead: Boolean = false,
        bearer: String? = null,
    ): String {
        if (compatState.callbacks != null && bearer == null) {
            val segments = url.pathSegments.filter { it.isNotEmpty() }
            if (isLegacyCompatPath(segments)) {
                val bodyText = body?.let { requestBody ->
                    val buffer = Buffer()
                    requestBody.writeTo(buffer)
                    buffer.readUtf8()
                }
                val query = LinkedHashMap<String, String>()
                for (name in url.queryParameterNames) {
                    url.queryParameter(name)?.let { query[name] = it }
                }
                val response = compatRouter.handle(compatHost, method, segments, query, bodyText)
                if (response.status >= 400) throw ApiError.from(response.status, response.body)
                return response.body
            }
        }
        return executeRawWith(method, url, body, baseClient, tier, cancellableBodyRead, bearer = bearer, read = ::readResponseText)
    }

    /** [executeRaw] with the response read whole by [read] — status included, for an endpoint that reads the hub's refusal as its answer. */
    private suspend fun <T> executeRawWith(
        method: String,
        url: HttpUrl,
        body: RequestBody?,
        baseClient: OkHttpClient,
        tier: CallTimeoutTier,
        cancellableBodyRead: Boolean,
        singleAttempt: Boolean = false,
        bearer: String? = null,
        read: (Response) -> T,
    ): T {
        val (callClient, timeoutMs) = resolveClientAndTimeout(method, baseClient, tier)
        val requestBuilder = Request.Builder().url(url).method(method, body)
        if (!bearer.isNullOrEmpty()) requestBuilder.header("Authorization", "Bearer $bearer")
        val request = requestBuilder.build()
        // A pooled connection can drop after the hub accepted a POST. Reconcile
        // commands explicitly rather than letting OkHttp silently resubmit them.
        val transport = if (singleAttempt) callClient.newBuilder()
            .retryOnConnectionFailure(false)
            .followRedirects(false)
            .build() else callClient
        val call = transport.newCall(request)
        try {
            if (cancellableBodyRead) {
                // That path reads the body itself and only ever yields its text.
                @Suppress("UNCHECKED_CAST")
                return call.awaitResponseText() as T
            }
            return call.await().use(read)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: IOException) {
            currentCoroutineContext().ensureActive()
            val timedOut = timeoutMs != null && timeoutMs > 0L && (
                (error is InterruptedIOException && error !is SocketTimeoutException && error.message == "timeout") ||
                    call.isCanceled()
                )
            if (timedOut) {
                throw RequestTimedOutException(((timeoutMs!! + 999L) / 1_000L).coerceAtLeast(1L))
            }
            throw error
        }
    }

    /**
     * Shared transport: build → await → status check → decode. `Unit` reads
     * skip decoding (the many `{ok: true}` bodies carry no information beyond
     * 2xx). OkHttp follows the request's `Accept-Encoding: gzip` default, so
     * hub-gzipped JSON is decompressed transparently.
     */
    @Suppress("UNCHECKED_CAST")
    private suspend inline fun <reified T> request(
        method: String,
        url: HttpUrl,
        body: RequestBody? = null,
        client: OkHttpClient = this.client,
        tier: CallTimeoutTier = CallTimeoutTier.DEFAULT,
        cancellableBodyRead: Boolean = false,
    ): T {
        val text: String = executeRaw(method, url, body, client, tier, cancellableBodyRead)
        return if (T::class == Unit::class) Unit as T else BerryJson.decodeFromString(text)
    }

    /** [request] without decoding: the 2xx body text verbatim (WebAuthn options pass-through). */
    private suspend fun requestText(
        method: String,
        url: HttpUrl,
        body: RequestBody? = null,
        client: OkHttpClient = this.client,
        tier: CallTimeoutTier = CallTimeoutTier.DEFAULT,
    ): String = executeRaw(method, url, body, client, tier)

    /** URL builder; each segment is percent-encoded (`encodeURIComponent` twin). */
    private fun url(vararg segments: String): HttpUrl.Builder =
        baseUrl.newBuilder().apply { segments.forEach(::addPathSegment) }

    private inline fun <reified T> T.toJsonBody(): RequestBody =
        BerryJson.encodeToString(this).toRequestBody(JSON_MEDIA_TYPE)

    private fun jsonBody(element: JsonElement): RequestBody =
        element.toString().toRequestBody(JSON_MEDIA_TYPE)

    // ------------------------------------------------------ health & auth --

    @Volatile
    override var supportsTimelineRead: Boolean = false
        private set

    /** `timelineRange:1` — range reads (before/after/around) of the timeline query endpoint. */
    @Volatile
    var supportsTimelineRange: Boolean = false
        private set

    /** `previewBatch:1` — `POST /api/sessions/previews` batched preview prewarm. */
    @Volatile
    var supportsPreviewBatch: Boolean = false
        private set

    /** `changeCheck:1` — `POST /api/sync/check` batched tail-page baseline checks. */
    @Volatile
    var supportsChangeCheck: Boolean = false
        private set

    private val directoryEnabled = MutableStateFlow(false)
    override val agentDirectoryGrant = directoryEnabled.asStateFlow()
    val supportsAgentDirectory: Boolean get() = directoryEnabled.value

    @Volatile
    var supportsSessionCommands: Boolean = false
        private set

    private val discoveryLock = Any()
    private var discoveryGeneration = 0L

    /** Invalidate old-origin work before the first request crosses to a fallback. */
    fun invalidateDiscovery() {
        synchronized(discoveryLock) {
            discoveryGeneration++
            applyCapabilities(null)
        }
        clearPrefetchedMessages()
    }

    private fun publishDiscovery(generation: Long, capabilities: HubCapabilities?) {
        synchronized(discoveryLock) {
            if (generation == discoveryGeneration) applyCapabilities(capabilities)
        }
    }

    /** Anonymous pairing never requests a JWT. A paired client resolves only the explicit v1 canary hint. */
    suspend fun health(): HubHealthResponse = discover(retryScoped = false)

    /** Lifecycle discovery can retry a transient scoped read; pairing and settings
     * still receive the public health result even if the optional read fails. */
    suspend fun refreshDiscovery() { discover(retryScoped = true) }

    private suspend fun discover(retryScoped: Boolean): HubHealthResponse {
        val generation = synchronized(discoveryLock) { ++discoveryGeneration }
        val health = request<HubHealthResponse>("GET", url("health").build(), client = authClient)
        val advertised = health.capabilities
        val capabilities = if (advertised?.scopedCapabilities == null) advertised else {
            if (pairedClient && advertised.scopedCapabilities == JsonPrimitive(1)) {
                try {
                    val scoped = request<JsonObject>("GET", url("api", "client-capabilities").build())
                    if (scoped["contract"] == JsonPrimitive(1)) {
                        (scoped["capabilities"] as? JsonObject)?.let { BerryJson.decodeFromJsonElement<HubCapabilities>(it) }
                    } else null
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (error: Exception) {
                    if (retryScoped && (error is IOException || error is ApiError && error.status in 502..504)) {
                        publishDiscovery(generation, null)
                        throw error
                    }
                    // A failed optional read leaves the original, authenticated legacy paths intact.
                    null
                }
            } else null
        }
        currentCoroutineContext().ensureActive()
        publishDiscovery(generation, capabilities)
        return health
    }

    private fun applyCapabilities(capabilities: HubCapabilities?) {
        supportsTimelineRead = capabilities?.supportsTimelineRead == true
        supportsTimelineRange = capabilities?.supportsTimelineRange == true
        supportsPreviewBatch = capabilities?.supportsPreviewBatch == true
        supportsChangeCheck = capabilities?.supportsChangeCheck == true
        supportsSessionCommands = capabilities?.supportsSessionCommands == true
        directoryEnabled.value = capabilities?.supportsAgentDirectory == true
    }

    /**
     * The opt-out every timeline surface shares: an explicit 409 whose JSON
     * body carries `code: timeline_unavailable` (a bare `error` string with
     * the same words is never a machine code). Permission, transport and
     * every other status propagate untouched.
     */
    private fun isTimelineUnavailable409(error: ApiError): Boolean {
        if (error.status != 409 || error.code != TIMELINE_UNAVAILABLE_CODE) return false
        val body = error.body?.let { text ->
            try {
                BerryJson.parseToJsonElement(text) as? JsonObject
            } catch (_: SerializationException) {
                null
            }
        }
        return body?.get("code") == JsonPrimitive(TIMELINE_UNAVAILABLE_CODE)
    }

    override suspend fun queryTail(
        sessionId: String,
        query: TimelineTailQuery,
    ): TimelineTailResponse? {
        if (!supportsTimelineRead) return null
        return try {
            request<TimelineTailResponse>(
                "POST", url("api", "sessions", sessionId, "timeline", "query").build(),
                query.toJsonBody(), tier = CallTimeoutTier.MESSAGES, cancellableBodyRead = true,
            )
        } catch (error: ApiError) {
            // ApiError.code also accepts a fallback `error` string, but this opt-out requires an explicit code.
            if (!isTimelineUnavailable409(error)) throw error
            supportsTimelineRead = false
            null
        }
    }

    /**
     * One range query of `POST /api/sessions/:id/timeline/query`. Null when
     * the capability is off, the request cannot be expressed in the range
     * contract, the hub opted out through an explicit 409
     * `timeline_unavailable`, or the success answer is not trustworthy —
     * each of those means "perform exactly one legacy GET". Permission and
     * transport errors propagate: they never degrade the read.
     */
    private suspend fun timelineRangeQuery(
        sessionId: String,
        query: TimelineRangeQuery,
    ): TimelineRangeResponse? {
        if (!supportsTimelineRange) return null
        if (!TimelineRangeValidation.rangeIntentExpressible(query.intent)) return null
        return try {
            request<TimelineRangeResponse>(
                "POST", url("api", "sessions", sessionId, "timeline", "query").build(),
                query.toJsonBody(), tier = CallTimeoutTier.MESSAGES, cancellableBodyRead = true,
            )
        } catch (error: ApiError) {
            if (!isTimelineUnavailable409(error)) throw error
            supportsTimelineRange = false
            null
        } catch (_: SerializationException) {
            // An untrusted success shape: one direct legacy read recovers it.
            null
        }
    }

    /** A range read for a [MessagesQuery.Before]/[MessagesQuery.After]; null ⇒ one legacy GET. */
    private suspend fun timelineRangePage(
        sessionId: String,
        query: TimelineRangeQuery,
    ): MessagesResponse? {
        val response = timelineRangeQuery(sessionId, query) ?: return null
        return TimelineRangeValidation.rangePage(sessionId, query, response)
    }

    /**
     * `POST /api/sessions/previews` — one batched preview prewarm request
     * (`previewBatch` capability): at most [TIMELINE_BATCH_MAX] sessions,
     * fixed 20-row latest-direction preview pages without a read-through
     * bound. The answer is provisional cold-paint material only — it can
     * never stand in for a full direct read, and the authoritative tail sync
     * on open is unchanged.
     *
     * The request is validated strictly, never silently repaired: an item
     * count outside 1..[TIMELINE_BATCH_MAX], a duplicate session, an
     * inexpressible session key or base token, or a `maxBytes` outside
     * 4096..[PREVIEW_BATCH_MAX_BYTES] throws [IllegalArgumentException]
     * before any byte hits the network. Null then means only: capability
     * off, explicit 409 `timeline_unavailable`, or an untrusted answer — the
     * per-session warmup path stays the fallback. Permission and transport
     * errors propagate.
     */
    suspend fun previewSessions(
        items: List<PreviewBatchQuery.Item>,
        maxBytes: Int? = null,
    ): PreviewBatchResponse? {
        if (!supportsPreviewBatch) return null
        require(items.size in 1..TIMELINE_BATCH_MAX) {
            "preview batch accepts 1..$TIMELINE_BATCH_MAX items, got ${items.size}"
        }
        require(items.map { it.sessionId }.toSet().size == items.size) { "duplicate session in preview batch" }
        for (item in items) {
            require(timelineSessionKeyValid(item.sessionId)) { "inexpressible preview batch session key: ${item.sessionId}" }
            require(item.base?.let(::timelineBaseTokenValid) != false) { "invalid preview base token for ${item.sessionId}" }
        }
        require(maxBytes == null || maxBytes in PREVIEW_MAX_BYTES_MIN..PREVIEW_BATCH_MAX_BYTES) {
            "maxBytes must be $PREVIEW_MAX_BYTES_MIN..$PREVIEW_BATCH_MAX_BYTES, got $maxBytes"
        }
        val query = PreviewBatchQuery(contract = TIMELINE_RANGE_VERSION, items = items, maxBytes = maxBytes)
        val response = try {
            request<PreviewBatchResponse>(
                "POST", url("api", "sessions", "previews").build(),
                query.toJsonBody(), tier = CallTimeoutTier.MESSAGES, cancellableBodyRead = true,
            )
        } catch (error: ApiError) {
            if (!isTimelineUnavailable409(error)) throw error
            supportsPreviewBatch = false
            return null
        } catch (_: SerializationException) {
            return null
        }
        return response.takeIf { TimelineRangeValidation.validPreviewBatch(query, it) }
    }

    /**
     * `POST /api/sync/check` — one batched check of up to
     * [TIMELINE_BATCH_MAX] sessions against their fixed 200-row full-text
     * tail-page baseline tokens (`changeCheck` capability). For callers that
     * ask; this client never polls it by default.
     *
     * The request is validated strictly, never silently repaired: item
     * count, duplicates, session keys and baseline tokens must all fit the
     * contract or the call throws [IllegalArgumentException] before any
     * network activity. Null then means only: capability off, explicit 409
     * `timeline_unavailable`, or an untrusted answer. Permission and
     * transport errors propagate.
     */
    suspend fun syncCheck(items: List<ChangeCheckQuery.Item>): ChangeCheckResponse? {
        if (!supportsChangeCheck) return null
        require(items.size in 1..TIMELINE_BATCH_MAX) {
            "sync check accepts 1..$TIMELINE_BATCH_MAX items, got ${items.size}"
        }
        require(items.map { it.sessionId }.toSet().size == items.size) { "duplicate session in sync check" }
        for (item in items) {
            require(timelineSessionKeyValid(item.sessionId)) { "inexpressible sync check session key: ${item.sessionId}" }
            require(timelineBaseTokenValid(item.base)) { "invalid sync check baseline token for ${item.sessionId}" }
        }
        val query = ChangeCheckQuery(contract = TIMELINE_RANGE_VERSION, items = items)
        val response = try {
            request<ChangeCheckResponse>(
                "POST", url("api", "sync", "check").build(),
                query.toJsonBody(), tier = CallTimeoutTier.MESSAGES, cancellableBodyRead = true,
            )
        } catch (error: ApiError) {
            if (!isTimelineUnavailable409(error)) throw error
            supportsChangeCheck = false
            return null
        } catch (_: SerializationException) {
            return null
        }
        return response.takeIf { TimelineRangeValidation.validChangeCheck(query, it) }
    }

    override suspend fun refetchLatest(sessionId: String, query: MessagesQuery.Latest): MessagesResponse =
        fetchLatestMeasured(sessionId, query)

    /**
     * Verifies a pairing token against the Rust hub: `GET /api/v1/auth/me`
     * with `Authorization: Bearer <accessToken>` names the caller (admin for
     * the static token, an account for a user token) and the token itself is
     * the bearer the app carries from then on (no `POST /api/auth` exchange
     * exists on the v1 hub). 401 means the token was rejected (re-pair).
     */
    suspend fun authenticate(accessToken: String): AuthResponse {
        val token = accessToken.trim()
        val text = executeRaw(
            "GET",
            url("api", "v1", "auth", "me").build(),
            null,
            authClient,
            CallTimeoutTier.DEFAULT,
            bearer = token,
        )
        val me = BerryJson.decodeFromString<AuthMeResponse>(text)
        return authResponseFromMe(token, me)
    }

    // ------------------------------------------------------------ passkeys --
    // Native passkeys use the shared RP ID `auth.hapi.run`; every call sends
    // `{"client":"native"}` and exchanges base64url WebAuthn JSON with the
    // platform credential provider. Hub: `hub/src/web/routes/passkey.ts`.

    /**
     * `POST /api/passkey/register/options` (JWT required) — `PublicKeyCredentialCreationOptionsJSON`.
     * Returned verbatim: Credential Manager takes it as `requestJson`.
     */
    suspend fun passkeyRegisterOptions(): String =
        requestText(
            "POST",
            url("api", "passkey", "register", "options").build(),
            PasskeyOptionsRequest.Native.toJsonBody(),
        )

    /**
     * `POST /api/passkey/register/verify` — stores the credential under the
     * caller's namespace. Errors: 400 `Passkey challenge expired` /
     * `Passkey verification failed`, 409 `Passkey already registered`.
     */
    suspend fun passkeyRegisterVerify(response: JsonObject, name: String?): Unit =
        request<Unit>(
            "POST",
            url("api", "passkey", "register", "verify").build(),
            PasskeyRegisterVerifyRequest(response = response, name = name).toJsonBody(),
        )

    /**
     * `POST /api/passkey/login/verify` (no JWT) — JWT + passkey session. The
     * assertion signs a client-generated challenge
     * (`NativePasskeys.nativeLoginOptions`); there is no options request.
     */
    suspend fun passkeyLoginVerify(response: JsonObject): PasskeyLoginResponse =
        request(
            "POST",
            url("api", "passkey", "login", "verify").build(),
            PasskeyLoginVerifyRequest(response = response).toJsonBody(),
            authClient,
        )

    /** `GET /api/passkeys` — the caller's namespace passkeys, native and web. */
    suspend fun getPasskeys(): PasskeyListResponse =
        request("GET", url("api", "passkeys").build())

    /** `DELETE /api/passkeys/:id` — revokes the passkey and its sessions; 404 when gone. */
    suspend fun deletePasskey(id: String) {
        request<Unit>("DELETE", url("api", "passkeys", id).build())
    }

    // ------------------------------------------------------------ sessions --

    /**
     * `GET /api/sessions?view=slim&jobStates=true` — `order = "updatedAt"` for pure recency.
     *
     * `jobStates=true` asks the hub for its own verdict beside each row
     * (`attachedJobState` + `attachedJobLiveUntil`, web `getSessions`): "busy?" and
     * "clearable?" answered once, by the hub, instead of re-derived per client from a
     * heartbeat and the phone's clock (`SessionJobVerdict` ages the answer). A request
     * that did not opt in gets the bytes it got before, which is why the switch is
     * explicit; a hub older than it ignores the parameter and the row answers from the
     * shared predicate.
     *
     * The answer's `serverTime` is a clock sample (web `getSessions`): the reservation is taken
     * before the request, so an answer that took a while is still placed correctly against a
     * newer one that landed while it was on the wire.
     */
    suspend fun getSessions(limit: Int? = null, order: String? = null): SessionsResponse {
        val target = url("api", "sessions").apply {
            addQueryParameter("view", "slim")
            addQueryParameter("jobStates", "true")
            limit?.let { addQueryParameter("limit", it.toString()) }
            order?.let { addQueryParameter("order", it) }
        }
        val reservation = hubClock?.beginSample()
        val response: SessionsResponse = request("GET", target.build())
        val serverTime = response.serverTime
        if (serverTime != null && reservation != null) hubClock.observe(serverTime, reservation)
        return response
    }

    /** `POST /api/sessions/content-search` — scoped search, batched for large scopes. */
    suspend fun searchSessionContent(query: String, limit: Int, sessionIds: List<String>): SessionContentSearchResponse {
        val normalizedQuery = query.trim()
        val scope = sessionIds.map { it.trim() }.filter { it.isNotEmpty() }.distinct()
        val chunks = SessionContentSearchChunking.chunkSessionIds(scope)
        val target = url("api", "sessions", "content-search").build()
        suspend fun postChunk(ids: List<String>): SessionContentSearchResponse =
            request(
                "POST",
                target,
                SessionContentSearchRequest(normalizedQuery, limit, ids).toJsonBody(),
                cancellableBodyRead = true,
            )

        if (chunks.size <= 1) return postChunk(chunks.firstOrNull().orEmpty())

        val responses = coroutineScope {
            val permits = Semaphore(4)
            chunks.map { chunk -> async { permits.withPermit { postChunk(chunk) } } }.awaitAll()
        }
        // Apply the hub's limit bounds to the combined result, not just to each chunk.
        return SessionContentSearchChunking.merge(responses, limit.coerceIn(1, 100))
    }

    override suspend fun searchSessionContentMatches(
        sessionId: String,
        query: String,
        limit: Int,
    ): SessionContentMatchesResponse {
        val target = url("api", "sessions", sessionId, "content-search").apply {
            addQueryParameter("query", query.trim())
            addQueryParameter("limit", limit.toString())
        }
        return request("GET", target.build(), cancellableBodyRead = true)
    }

    /** `GET /api/sessions/:id`. */
    suspend fun updateSessionReadState(sessionId: String, state: SessionReadStateRequest): SessionReadStateResponse =
        request("PUT", url("api", "sessions", sessionId, "read-state").build(), state.toJsonBody())

    suspend fun getSession(sessionId: String): SessionResponse =
        request("GET", url("api", "sessions", sessionId).build())

    /**
     * `GET /api/sessions/:id/export[?force=true]` — 200 answers either the
     * full payload ([SessionExportResponse.Full], raw element kept for the
     * JSON outlet) or the over-limit warning (unforced requests past the
     * message threshold). The 413 hard cap still throws [ApiError] with code
     * `session_export_too_large`; parse details via
     * [app.berry.protocol.wire.SessionExportTooLarge.fromBody].
     */
    suspend fun getSessionExport(sessionId: String, force: Boolean = false): SessionExportResponse {
        val target = url("api", "sessions", sessionId, "export").apply {
            if (force) addQueryParameter("force", "true")
        }
        val parsed = SessionExportResponse.from(
            request<JsonElement>("GET", target.build(), tier = CallTimeoutTier.EXEMPT),
        )
        if (parsed is SessionExportResponse.Full &&
            parsed.export.schemaVersion != SESSION_EXPORT_SCHEMA_VERSION
        ) {
            // zod's literal(2) rejects mismatches loudly; mirror that.
            throw SerializationException(
                "Unsupported session export schema version ${parsed.export.schemaVersion}",
            )
        }
        return parsed
    }

    /**
     * `GET /api/sessions/:id/messages`. Cursors are `(seq, at)` pairs that
     * always travel together; `epoch` accompanies the `after` cursor and a
     * mismatch makes the hub answer the latest page with `reset: true`
     * (`docs/api/client-contract/pagination.md`). Parameters pass through
     * unvalidated, like the web reference — the hub 400s bad combinations.
     */
    suspend fun getMessages(
        sessionId: String,
        limit: Int? = null,
        beforeSeq: Long? = null,
        beforeAt: Long? = null,
        afterSeq: Long? = null,
        afterAt: Long? = null,
        untilSeq: Long? = null,
        untilAt: Long? = null,
        epoch: Long? = null,
        minConversation: Int? = null,
        withRowHashes: Boolean = false,
        rowHashes: Boolean = false,
        knownEpoch: Long? = null,
        manifestAnyEpoch: Boolean = false,
        ids: List<String>? = null,
        previewMode: Boolean = false,
    ): MessagesResponse {
        val target = url("api", "sessions", sessionId, "messages").apply {
            beforeAt?.let { addQueryParameter("beforeAt", it.toString()) }
            beforeSeq?.let { addQueryParameter("beforeSeq", it.toString()) }
            afterAt?.let { addQueryParameter("afterAt", it.toString()) }
            afterSeq?.let { addQueryParameter("afterSeq", it.toString()) }
            untilAt?.let { addQueryParameter("untilAt", it.toString()) }
            untilSeq?.let { addQueryParameter("untilSeq", it.toString()) }
            epoch?.let { addQueryParameter("epoch", it.toString()) }
            limit?.let { addQueryParameter("limit", it.toString()) }
            minConversation?.let { addQueryParameter("minConversation", it.toString()) }
            if (withRowHashes) addQueryParameter("withRowHashes", "1")
            if (rowHashes) addQueryParameter("rowHashes", "1")
            knownEpoch?.let { addQueryParameter("knownEpoch", it.toString()) }
            if (manifestAnyEpoch) addQueryParameter("manifestAnyEpoch", "1")
            if (!ids.isNullOrEmpty()) addQueryParameter("ids", ids.joinToString(","))
            if (previewMode) addQueryParameter("previewMode", "1")
        }
        return request("GET", target.build(), tier = CallTimeoutTier.MESSAGES)
    }

    // ---------------------------------------- warm & tap prefetch handoff --

    private data class PrefetchPageKey(
        val sessionId: String,
        val limit: Int,
        val minConversation: Int?,
        val previewMode: Boolean,
    )

    private enum class PrefetchKind { Tap, Warm }

    private class PrefetchedPageEntry(
        val key: PrefetchPageKey,
        val kind: PrefetchKind,
        val version: String?,
        val startedAt: Long,
        val expiresAt: Long,
        val stillRelevant: () -> Boolean,
        val scopeToken: String?,
    ) {
        @Volatile
        var promoted: Boolean = kind == PrefetchKind.Tap

        @Volatile
        var headersReceived: Boolean = false

        val headersSignal = CompletableDeferred<Unit>()
        val result = CompletableDeferred<Result<MessagesResponse>>()

        @Volatile
        var call: Call? = null

        fun cancelCall() {
            call?.cancel()
            if (!result.isCompleted) {
                result.complete(Result.failure(CancellationException("Prefetched page cancelled")))
            }
        }
    }

    private val prefetchLock = Any()
    private val prefetchedPages = LinkedHashMap<PrefetchPageKey, PrefetchedPageEntry>()

    @Volatile
    private var rttEwmaMs: Long = 0L

    @Volatile
    private var pageTimeEwmaMs: Long = 0L

    /** Adaptive header-wait budget for promoted warm requests: `min(4000, max(350, 3*rtt, 2*pageTimeEwma))`. */
    fun computeWarmHeaderWaitMs(): Long =
        minOf(
            WARM_HANDOFF_MAX_WAIT_MS,
            maxOf(WARM_HANDOFF_MIN_WAIT_MS, 3L * rttEwmaMs, 2L * pageTimeEwmaMs),
        )

    /** Adaptive TTL for tap-started prefetched pages (5 s floor, 20 s cap). */
    fun getPrefetchedPageTtlMs(): Long =
        minOf(
            PREFETCHED_PAGE_TTL_MAX_MS,
            maxOf(PREFETCHED_PAGE_TTL_MS, 2L * pageTimeEwmaMs),
        )

    /**
     * Speculative background warmup for [sessionId] (port of Web
     * `ApiClient.warmMessages`).
     *
     * - Coalesces duplicate calls for the same `(sessionId, query, version)`.
     * - Never replaces an active tap prefetch or already-promoted warm entry.
     * - Bounded to [MAX_WARM_PAGES] (50) unpromoted warm entries without
     *   evicting foreground tap entries.
     * - Rejects responses exceeding [WARM_BUDGET.perWindowBytes] (1 MiB) or
     *   whose [stillRelevant] predicate turned false before delivery.
     * - Cancelling the background caller after [prefetchMessages] has promoted
     *   the entry does NOT abort the in-flight HTTP call.
     */
    suspend fun warmMessages(
        sessionId: String,
        query: MessagesQuery.Latest,
        version: String,
        stillRelevant: () -> Boolean = { true },
    ): MessagesResponse? {
        val key = PrefetchPageKey(sessionId, query.limit, query.minConversation, query.previewMode)
        val scopeToken = scopeTokenProvider()
        val entry: PrefetchedPageEntry = synchronized(prefetchLock) {
            pruneExpiredPrefetchesLocked()
            val existing = prefetchedPages[key]
            if (existing != null) {
                val sameScope = existing.scopeToken == scopeToken
                if (existing.kind == PrefetchKind.Tap || existing.promoted) {
                    return null
                }
                if (sameScope && existing.version == version) {
                    existing
                } else {
                    prefetchedPages.remove(key)
                    existing.cancelCall()
                    createAndStartPrefetchLocked(key, PrefetchKind.Warm, version, stillRelevant, scopeToken)
                }
            } else {
                createAndStartPrefetchLocked(key, PrefetchKind.Warm, version, stillRelevant, scopeToken)
            }
        }
        return try {
            val outcome = entry.result.await()
            outcome.getOrNull()?.takeIf { entry.stillRelevant() }
        } catch (cancellation: CancellationException) {
            synchronized(prefetchLock) {
                // Once promoted to a foreground tap, stopping background work must not abort it.
                if (!entry.promoted && prefetchedPages[key] === entry) {
                    prefetchedPages.remove(key)
                    entry.cancelCall()
                }
            }
            throw cancellation
        }
    }

    /**
     * Reconcile unpromoted warm entries against the current session-list
     * versions (port of Web `ApiClient.reconcileWarmMessages`): drops and
     * cancels any unpromoted warm entry whose version moved on or vanished,
     * leaving foreground tap and promoted entries untouched.
     */
    fun reconcileWarmMessages(activeVersions: Map<String, String>) {
        synchronized(prefetchLock) {
            pruneExpiredPrefetchesLocked()
            val iterator = prefetchedPages.entries.iterator()
            while (iterator.hasNext()) {
                val (_, entry) = iterator.next()
                if (entry.kind == PrefetchKind.Warm && !entry.promoted) {
                    if (activeVersions[entry.key.sessionId] != entry.version) {
                        iterator.remove()
                        entry.cancelCall()
                    }
                }
            }
        }
    }

    /**
     * Foreground tap prefetch (port of Web `ApiClient.prefetchMessages`):
     * promotes a fresh in-flight or settled warm entry into the foreground
     * tap slot without extending its original 30 s warm deadline, or starts a
     * new normal-priority foreground prefetch when none is reusable.
     */
    fun prefetchMessages(sessionId: String, query: MessagesQuery.Latest) {
        val key = PrefetchPageKey(sessionId, query.limit, query.minConversation, query.previewMode)
        val scopeToken = scopeTokenProvider()
        synchronized(prefetchLock) {
            pruneExpiredPrefetchesLocked()
            val existing = prefetchedPages[key]
            if (existing != null && existing.scopeToken == scopeToken) {
                if (existing.kind == PrefetchKind.Warm) {
                    // Promote in place without extending expiresAt.
                    existing.promoted = true
                    return
                }
                return
            }
            if (existing != null) {
                prefetchedPages.remove(key)
                existing.cancelCall()
            }
            createAndStartPrefetchLocked(key, PrefetchKind.Tap, version = null, stillRelevant = { true }, scopeToken = scopeToken)
        }
    }

    /** Cancel and discard all cached prefetch/warm entries (e.g. on scope/account switch). */
    fun clearPrefetchedMessages() {
        synchronized(prefetchLock) {
            val entries = prefetchedPages.values.toList()
            prefetchedPages.clear()
            entries.forEach { it.cancelCall() }
        }
    }

    private fun pruneExpiredPrefetchesLocked() {
        val now = clockMs()
        val iterator = prefetchedPages.entries.iterator()
        while (iterator.hasNext()) {
            val (_, entry) = iterator.next()
            if (now > entry.expiresAt) {
                iterator.remove()
                entry.cancelCall()
            }
        }
    }

    private fun evictWarmOverflowLocked() {
        var unpromotedWarmCount = prefetchedPages.values.count { it.kind == PrefetchKind.Warm && !it.promoted }
        if (unpromotedWarmCount < MAX_WARM_PAGES) return
        val iterator = prefetchedPages.entries.iterator()
        while (iterator.hasNext() && unpromotedWarmCount >= MAX_WARM_PAGES) {
            val (_, candidate) = iterator.next()
            if (candidate.kind == PrefetchKind.Warm && !candidate.promoted) {
                iterator.remove()
                candidate.cancelCall()
                unpromotedWarmCount -= 1
            }
        }
    }

    private fun createAndStartPrefetchLocked(
        key: PrefetchPageKey,
        kind: PrefetchKind,
        version: String?,
        stillRelevant: () -> Boolean,
        scopeToken: String?,
    ): PrefetchedPageEntry {
        if (kind == PrefetchKind.Warm) {
            evictWarmOverflowLocked()
        }
        val now = clockMs()
        val ttl = if (kind == PrefetchKind.Warm) WARM_PAGE_TTL_MS else getPrefetchedPageTtlMs()
        val entry = PrefetchedPageEntry(
            key = key,
            kind = kind,
            version = version,
            startedAt = now,
            expiresAt = now + ttl,
            stillRelevant = stillRelevant,
            scopeToken = scopeToken,
        )
        prefetchedPages[key] = entry
        val target = buildLatestMessagesUrl(
            sessionId = key.sessionId,
            limit = key.limit,
            minConversation = key.minConversation,
            withRowHashes = true,
            previewMode = key.previewMode,
        )
        val reqBuilder = Request.Builder().url(target).get()
        if (kind == PrefetchKind.Warm) {
            // Hint low priority to cooperative intermediaries/tests; ignored by older hubs.
            reqBuilder.header("X-Berry-Priority", "low")
        }
        val call = messagesClient.newCall(reqBuilder.build())
        entry.call = call
        call.enqueue(object : Callback {
            override fun onResponse(call: Call, response: Response) {
                entry.headersReceived = true
                entry.headersSignal.complete(Unit)
                recordRttSample(maxOf(0L, clockMs() - entry.startedAt))
                val decoded = runCatching {
                    val text = response.use(::readResponseText)
                    BerryJson.decodeFromString(MessagesResponse.serializer(), text)
                }
                recordPageTimeSample(maxOf(0L, clockMs() - entry.startedAt))
                val page = decoded.getOrNull()
                if (page != null && kind == PrefetchKind.Warm) {
                    val bytes = WarmSessionCache.estimateWarmResponseBytes(page, WARM_BUDGET.perWindowBytes + 1L)
                    if (bytes > WARM_BUDGET.perWindowBytes) {
                        synchronized(prefetchLock) {
                            if (prefetchedPages[key] === entry) prefetchedPages.remove(key)
                        }
                        entry.result.complete(Result.failure(IllegalStateException("Warm page exceeds 1 MiB budget")))
                        return
                    }
                }
                if (decoded.isFailure) {
                    synchronized(prefetchLock) {
                        if (prefetchedPages[key] === entry) prefetchedPages.remove(key)
                    }
                }
                entry.result.complete(decoded)
            }

            override fun onFailure(call: Call, e: IOException) {
                synchronized(prefetchLock) {
                    if (prefetchedPages[key] === entry) prefetchedPages.remove(key)
                }
                entry.result.complete(Result.failure(e))
            }
        })
        return entry
    }

    private fun recordRttSample(sampleMs: Long) {
        val current = rttEwmaMs
        rttEwmaMs = if (current == 0L) sampleMs else (current * 7L + sampleMs * 3L) / 10L
    }

    private fun recordPageTimeSample(sampleMs: Long) {
        val current = pageTimeEwmaMs
        pageTimeEwmaMs = if (current == 0L) sampleMs else (current * 7L + sampleMs * 3L) / 10L
    }

    private fun buildLatestMessagesUrl(
        sessionId: String,
        limit: Int,
        minConversation: Int?,
        withRowHashes: Boolean,
        previewMode: Boolean,
    ): HttpUrl = url("api", "sessions", sessionId, "messages").apply {
        addQueryParameter("limit", limit.toString())
        minConversation?.let { addQueryParameter("minConversation", it.toString()) }
        if (withRowHashes) addQueryParameter("withRowHashes", "1")
        if (previewMode) addQueryParameter("previewMode", "1")
    }.build()

    private suspend fun takePromotedOrTapLatest(
        sessionId: String,
        query: MessagesQuery.Latest,
    ): MessagesResponse? {
        val key = PrefetchPageKey(sessionId, query.limit, query.minConversation, query.previewMode)
        val scopeToken = scopeTokenProvider()
        val entry: PrefetchedPageEntry = synchronized(prefetchLock) {
            pruneExpiredPrefetchesLocked()
            val candidate = prefetchedPages.remove(key) ?: return null
            if (candidate.kind == PrefetchKind.Warm && !candidate.promoted) {
                // Direct getMessages must NEVER consume an unpromoted speculative warm entry.
                candidate.cancelCall()
                return null
            }
            if (candidate.scopeToken != scopeToken || clockMs() > candidate.expiresAt) {
                candidate.cancelCall()
                return null
            }
            candidate
        }
        if (entry.kind == PrefetchKind.Tap) {
            return entry.result.await().getOrThrow()
        }
        // Promoted warm handoff: wait up to adaptive header-wait timeout while headers have not arrived.
        if (!entry.headersReceived && !entry.result.isCompleted) {
            val waitMs = computeWarmHeaderWaitMs()
            withTimeoutOrNull(waitMs) { entry.headersSignal.await() }
            if (!entry.headersReceived) {
                entry.cancelCall()
                return null
            }
        }
        val outcome = entry.result.await()
        val page = outcome.getOrNull() ?: return null
        if (!entry.stillRelevant() || clockMs() > entry.expiresAt) {
            return null
        }
        return page
    }

    private suspend fun fetchLatestMeasured(
        sessionId: String,
        query: MessagesQuery.Latest,
    ): MessagesResponse {
        val startedAt = clockMs()
        val target = buildLatestMessagesUrl(
            sessionId = sessionId,
            limit = query.limit,
            minConversation = query.minConversation,
            withRowHashes = true,
            previewMode = query.previewMode,
        )
        val call = messagesClient.newCall(Request.Builder().url(target).get().build())
        val text = call.awaitResponseTextWithHeaderSignal {
            recordRttSample(maxOf(0L, clockMs() - startedAt))
        }
        recordPageTimeSample(maxOf(0L, clockMs() - startedAt))
        return BerryJson.decodeFromString(MessagesResponse.serializer(), text)
    }

    /** [MessagesApi] seam over [getMessages] — the window store's transport. */
    override suspend fun getMessages(sessionId: String, query: MessagesQuery): MessagesResponse = when (query) {
        is MessagesQuery.Latest -> takePromotedOrTapLatest(sessionId, query) ?: fetchLatestMeasured(sessionId, query)
        is MessagesQuery.Manifest -> getMessages(
            sessionId,
            limit = query.limit,
            withRowHashes = true,
            rowHashes = true,
            knownEpoch = query.knownEpoch,
            manifestAnyEpoch = query.manifestAnyEpoch,
        )
        is MessagesQuery.ByIds -> getMessages(
            sessionId,
            limit = query.limit,
            withRowHashes = true,
            knownEpoch = query.knownEpoch,
            ids = query.ids,
            previewMode = query.previewMode,
        )
        is MessagesQuery.Before -> timelineRangePage(
            sessionId,
            TimelineRangeQuery(
                contract = TIMELINE_RANGE_VERSION,
                projection = timelineProjection(query.previewMode),
                intent = TimelineRangeIntent.Before(
                    cursor = TimelineCursor(at = query.beforeAt, seq = query.beforeSeq),
                    limit = query.limit,
                ),
            ),
        ) ?: getMessages(
            sessionId,
            limit = query.limit,
            beforeSeq = query.beforeSeq,
            beforeAt = query.beforeAt,
            withRowHashes = true,
            previewMode = query.previewMode,
        )
        is MessagesQuery.After -> timelineRangePage(
            sessionId,
            TimelineRangeQuery(
                contract = TIMELINE_RANGE_VERSION,
                projection = timelineProjection(query.previewMode),
                intent = TimelineRangeIntent.After(
                    cursor = TimelineCursor(at = query.afterAt, seq = query.afterSeq),
                    limit = query.limit,
                    until = timelineCursorOrNull(query.untilAt, query.untilSeq),
                    epoch = query.epoch,
                ),
            ),
        ) ?: getMessages(
            sessionId,
            limit = query.limit,
            afterSeq = query.afterSeq,
            afterAt = query.afterAt,
            untilSeq = query.untilSeq,
            untilAt = query.untilAt,
            epoch = query.epoch,
            withRowHashes = true,
            previewMode = query.previewMode,
        )
    }

    /** `messages.preview.v1` is the range projection of the GET's `previewMode=1`. */
    private fun timelineProjection(previewMode: Boolean): String =
        if (previewMode) TIMELINE_PROJECTION_PREVIEW else TIMELINE_PROJECTION_FULL

    private fun timelineCursorOrNull(at: Long?, seq: Long?): TimelineCursor? =
        if (at == null || seq == null) null else TimelineCursor(at = at, seq = seq)

    /**
     * `GET /api/sessions/:id/messages/:messageId/context` — a bounded history
     * window centered on one message, or null when it does not resolve
     * ([MessagesApi] seam over the same call — the recovery sweep's
     * transport).
     *
     * When the hub advertises `timelineRange`, the `around` intent of
     * `POST /api/sessions/:id/timeline/query` serves the same read: a
     * validated answer (including a bare `null` for "does not resolve") is
     * applied directly; an untrusted answer or the explicit 409
     * `timeline_unavailable` falls back to exactly one legacy GET.
     * Permission and transport errors propagate.
     */
    override suspend fun getMessageContext(sessionId: String, messageId: String): MessageContextResponse? {
        if (supportsTimelineRange) {
            val response = timelineRangeQuery(
                sessionId,
                TimelineRangeQuery(
                    contract = TIMELINE_RANGE_VERSION,
                    projection = TIMELINE_PROJECTION_FULL,
                    intent = TimelineRangeIntent.Around(messageId = messageId),
                ),
            )
            if (response != null) {
                when (val outcome = TimelineRangeValidation.contextOutcome(sessionId, response)) {
                    is TimelineRangeValidation.ContextOutcome.Resolved -> return outcome.data
                    // A bare null data is the hub's own "does not resolve" — never re-read.
                    TimelineRangeValidation.ContextOutcome.Unresolved -> return null
                    TimelineRangeValidation.ContextOutcome.Invalid -> Unit
                }
            }
        }
        return request("GET", url("api", "sessions", sessionId, "messages", messageId, "context").build(), tier = CallTimeoutTier.MESSAGES)
    }

    /**
     * `GET /api/sessions/:id/messages/:messageId` — fetches one full,
     * untruncated message (`R3-12`) for on-demand expansion of `previewMode=1`
     * rows. Returns `null` on 404 (older hub or pruned message) so callers
     * degrade gracefully without error banners.
     */
    override suspend fun getMessage(sessionId: String, messageId: String): SingleMessageResponse? = try {
        request(
            "GET",
            url("api", "sessions", sessionId, "messages", messageId).build(),
            tier = CallTimeoutTier.MESSAGES,
        )
    } catch (error: ApiError) {
        if (error.status == 404) null else throw error
    }

    /**
     * `GET /api/sessions/:id/messages/:messageId/attachments/:attachmentId/preview`
     * — the inline image preview a message page left out (`hasPreview`). Raw
     * bytes on [imageClient]: the hub serves them `private, immutable`, so a
     * repeat look is a disk hit and never a second round-trip.
     */
    override suspend fun messageAttachmentPreview(
        sessionId: String,
        messageId: String,
        attachmentId: String,
    ): MessageAttachmentPreview {
        val target = url("api", "sessions", sessionId, "messages", messageId, "attachments", attachmentId, "preview").build()
        return imageClient.newCall(Request.Builder().url(target).build()).await().use { response ->
            if (!response.isSuccessful) {
                throw ApiError.from(response.code, response.body?.string().orEmpty())
            }
            MessageAttachmentPreview(
                bytes = response.body?.bytes() ?: ByteArray(0),
                mimeType = response.header("Content-Type"),
            )
        }
    }

    /**
     * 同一路由，按流读响应体：每读一块报一次进度。预览是一整张图（通常几十到几百 KB），
     * 用 [imageClient] 的磁盘缓存不变；`Content-Length` 拿不到时只报已收字节。
     */
    override suspend fun messageAttachmentPreviewWithProgress(
        sessionId: String,
        messageId: String,
        attachmentId: String,
        onProgress: (loaded: Long, total: Long?) -> Unit,
    ): MessageAttachmentPreview {
        val target = url("api", "sessions", sessionId, "messages", messageId, "attachments", attachmentId, "preview").build()
        return imageClient.newCall(Request.Builder().url(target).build()).await().use { response ->
            if (!response.isSuccessful) {
                throw ApiError.from(response.code, response.body?.string().orEmpty())
            }
            val body = response.body ?: return@use MessageAttachmentPreview(bytes = ByteArray(0), mimeType = response.header("Content-Type"))
            val total = body.contentLength().takeIf { it > 0 }
            val out = java.io.ByteArrayOutputStream()
            onProgress(0L, total)
            body.byteStream().use { input ->
                val buffer = ByteArray(16 * 1024)
                var loaded = 0L
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    out.write(buffer, 0, read)
                    loaded += read
                    onProgress(loaded, total)
                }
            }
            MessageAttachmentPreview(bytes = out.toByteArray(), mimeType = response.header("Content-Type"))
        }
    }

    /** Explicit reconciliation is available even if /health has since revoked new commands. */
    suspend fun getSessionCommandReceipt(sessionId: String, commandId: String): SessionCommandReceipt {
        requireSessionCommandId(commandId)
        currentCoroutineContext().ensureActive()
        return commandReceipt(sessionId, commandId, null, CallTimeoutTier.DEFAULT)
    }

    private suspend fun commandReceipt(
        sessionId: String,
        commandId: String,
        body: RequestBody?,
        tier: CallTimeoutTier,
    ): SessionCommandReceipt {
        val endpoint = url("api", "sessions", sessionId, "commands")
        if (body == null) endpoint.addPathSegment(commandId)
        val text = executeRawWith(
            if (body == null) "GET" else "POST", endpoint.build(), body, client, tier,
            cancellableBodyRead = false, singleAttempt = true,
        ) { response ->
            val raw = response.body?.string().orEmpty()
            if (response.code != 200) throw ApiError.from(response.code, raw)
            raw
        }
        val receipt = BerryJson.decodeFromString<SessionCommandReceipt>(text)
        require(receipt.sessionId == sessionId && receipt.commandId == commandId)
        return receipt
    }

    @PublishedApi
    internal fun currentCommandGeneration(): Long? = synchronized(discoveryLock) {
        if (!supportsSessionCommands) null else discoveryGeneration
    }

    /** null alone permits the legacy write. Ambiguous writes get one read, never another write. */
    @PublishedApi
    internal suspend fun submitCommand(
        sessionId: String,
        kind: String,
        payload: JsonObject,
        localId: String?,
        tier: CallTimeoutTier,
        generation: Long,
    ): JsonObject? {
        val id = sessionCommandId(localId)
        val body = SessionCommandRequest(id, kind, payload, contract = 1).toJsonBody()
        val receipt = try {
            commandReceipt(sessionId, id, body, tier)
        } catch (original: Exception) {
            currentCoroutineContext().ensureActive()
            if (original is ApiError) {
                // ApiError.code falls back to `error`, which must never authorize a replay.
                val code = original.body?.let { raw ->
                    runCatching { (BerryJson.parseToJsonElement(raw) as? JsonObject)?.get("code") }.getOrNull()
                }
                when {
                    original.status == 409 && code == JsonPrimitive("commands_unavailable") -> {
                        synchronized(discoveryLock) {
                            if (generation == discoveryGeneration) supportsSessionCommands = false
                        }
                        return null
                    }
                    original.status == 409 && code == JsonPrimitive("command_pending") -> Unit
                    original.status == 503 && code == JsonPrimitive("command_unknown") -> Unit
                    else -> throw original
                }
            } else if (original !is IOException) throw original

            val recovered = try {
                getSessionCommandReceipt(sessionId, id)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                currentCoroutineContext().ensureActive()
                throw original
            }
            if (recovered.kind != kind || recovered.state != "completed") throw original
            recovered
        }
        require(receipt.kind == kind && receipt.state == "completed")
        return requireNotNull(receipt.result)
    }

    private suspend inline fun <reified T> sessionWrite(
        sessionId: String,
        kind: String,
        payload: JsonObject,
        localId: String? = null,
        tier: CallTimeoutTier = CallTimeoutTier.DEFAULT,
        legacy: () -> T,
    ): T {
        currentCoroutineContext().ensureActive()
        val generation = currentCommandGeneration() ?: return legacy()
        val result = submitCommand(sessionId, kind, payload, localId, tier, generation) ?: return legacy()
        @Suppress("UNCHECKED_CAST")
        return if (T::class == Unit::class) Unit as T else BerryJson.decodeFromJsonElement(result)
    }

    private suspend inline fun <reified T> send(sessionId: String, message: SendMessageRequest): T {
        val payload = BerryJson.encodeToJsonElement(message).jsonObject
        return sessionWrite(sessionId, "send", payload, message.localId) {
            request<T>("POST", url("api", "sessions", sessionId, "messages").build(), jsonBody(payload))
        }
    }

    override suspend fun sendMessage(sessionId: String, message: SendMessageRequest) = send<Unit>(sessionId, message)

    private suspend inline fun <reified T> messageAction(
        sessionId: String,
        messageId: String,
        kind: String,
        automatic: Boolean = false,
    ): T {
        val payload = buildJsonObject {
            put("messageId", messageId)
            if (automatic) put("automatic", true)
        }
        return sessionWrite(sessionId, kind, payload) {
            val endpoint = url("api", "sessions", sessionId, "messages", messageId)
            if (automatic) endpoint.setQueryParameter("automatic", "1")
            if (kind == "cancel") request<T>("DELETE", endpoint.build())
            else request<T>("POST", endpoint.addPathSegment(kind).build(), EMPTY_JSON)
        }
    }

    override suspend fun cancelMessage(sessionId: String, messageId: String): CancelMessageResponse =
        messageAction(sessionId, messageId, "cancel")

    override suspend fun cancelMessageOfThePage(sessionId: String, messageId: String): CancelMessageResponse =
        messageAction(sessionId, messageId, "cancel", automatic = true)

    override suspend fun retryIndeterminateMessage(sessionId: String, messageId: String): RetryIndeterminateMessageResponse =
        messageAction(sessionId, messageId, "retry")

    override suspend fun steerMessage(sessionId: String, messageId: String): SteerQueuedMessageResponse =
        messageAction(sessionId, messageId, "steer")

    override suspend fun deliverQueuedMessageNow(sessionId: String, messageId: String): DeliverQueuedMessageNowResponse =
        messageAction(sessionId, messageId, "deliver-now")

    /** `POST /api/sessions/:id/messages/:messageId/delete` — delete a message or turn. */
    override suspend fun deleteMessage(
        sessionId: String,
        messageId: String,
        request: DeleteMessageRequest,
    ): DeleteMessageResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "messages", messageId, "delete").build(),
            request.toJsonBody(),
        )

    override suspend fun readOutboxReceipt(sessionId: String, commandId: String): SessionCommandReceipt =
        getSessionCommandReceipt(sessionId, commandId)

    override suspend fun postOutboxedMessage(
        sessionId: String,
        message: SendMessageRequest,
        beforeSend: suspend (OutboxTransition) -> Unit,
    ): Boolean {
        val payload = BerryJson.encodeToJsonElement(message).jsonObject
        val commandGeneration = currentCommandGeneration()
        val useCommands = commandGeneration != null
        beforeSend(if (useCommands) OutboxTransition.Command else OutboxTransition.Legacy)
        currentCoroutineContext().ensureActive()
        val command = if (useCommands && commandGeneration != null) {
            try {
                submitCommand(sessionId, "send", payload, message.localId, CallTimeoutTier.DEFAULT, commandGeneration)
            } catch (error: ApiError) {
                // These responses explicitly precede dispatch (or release the claim).
                // Do not infer non-delivery from auth, timeout, conflict or a bare error string.
                if (error.isPreDispatchRejection()) beforeSend(OutboxTransition.NotDispatched)
                throw error
            }
        } else null
        if (useCommands && command == null) {
            // Explicit commands_unavailable. Persist the actual route before the legacy POST.
            beforeSend(OutboxTransition.LegacyFallback)
            currentCoroutineContext().ensureActive()
        }
        val answer: JsonElement = command ?: request("POST", url("api", "sessions", sessionId, "messages").build(), jsonBody(payload))
        return (answer as? JsonObject)?.get("cancelledBeforeArrival") != JsonPrimitive(true)
    }

    /** The send, read: the hub's `cancelledBeforeArrival` says it took nothing in (web `cancelledBeforeArrival`). */
    override suspend fun postMessage(sessionId: String, message: SendMessageRequest): Boolean {
        val answer: JsonElement = send(sessionId, message)
        val turnedAway = (answer as? JsonObject)?.get("cancelledBeforeArrival") as? JsonPrimitive
        return turnedAway?.content != "true"
    }

    /** `POST /api/sessions/:id/messages/queued-state` — resync optimistic sends after reconnect. */
    override suspend fun getQueuedState(sessionId: String, localIds: List<String>): QueuedStateResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "messages", "queued-state").build(),
            QueuedStateRequest(localIds).toJsonBody(),
        )

    // ------------------------------------------------------ session tasks --
    // The session's repeat and queue tasks (`SessionTasksApi`); the web's `listSessionTasks` … `listSessionTaskRuns`.
    // A hub without the routes answers 404, which [app.berry.data.store.SessionTaskStore] tells from a failed read.

    override suspend fun listSessionTasks(sessionId: String): SessionTaskListResponse =
        request("GET", url("api", "sessions", sessionId, "tasks").build())

    override suspend fun createSessionTask(sessionId: String, request: CreateSessionTaskRequest): SessionTaskResponse =
        request("POST", url("api", "sessions", sessionId, "tasks").build(), request.toJsonBody())

    // (`body`, not the interface's `request`: the name is the transport's here.)
    override suspend fun updateSessionTask(sessionId: String, taskId: String, body: UpdateSessionTaskRequest): SessionTaskResponse =
        // The body is built by hand: a run limit removed is a `null` on purpose, which the app's JSON would leave out.
        request("PATCH", url("api", "sessions", sessionId, "tasks", taskId).build(), jsonBody(body.toJson()))

    /** Sends the task's next prompt now. The hub answers 409 `prompt_pending` while one of its prompts waits. */
    override suspend fun runSessionTaskNow(sessionId: String, taskId: String): SessionTaskResponse =
        request("POST", url("api", "sessions", sessionId, "tasks", taskId, "run").build(), EMPTY_JSON)

    override suspend fun deleteSessionTask(sessionId: String, taskId: String): SessionTaskDeleteResponse =
        request("DELETE", url("api", "sessions", sessionId, "tasks", taskId).build())

    override suspend fun listSessionTaskRuns(sessionId: String, limit: Int?): SessionTaskRunListResponse {
        val path = url("api", "sessions", sessionId, "tasks", "history")
        if (limit != null) path.addQueryParameter("limit", limit.toString())
        return request("GET", path.build())
    }

    /** `POST /api/sessions/:id/clear` — shared sessions; returns an independent root. */
    override suspend fun clearConversation(sessionId: String): ResumeSessionResponse =
        request("POST", url("api", "sessions", sessionId, "clear").build(), EMPTY_JSON)

    /** CLI validates the proposal, switches to Default, then queues implementation. */
    override suspend fun implementCodexPlan(sessionId: String, planId: String) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "codex", "plan", "implement").build(),
            jsonBody(buildJsonObject { put("planId", planId) }),
        )
    }

    /** `POST /api/sessions/:id/abort` — active sessions only. */
    override suspend fun abortSession(sessionId: String) {
        request<Unit>("POST", url("api", "sessions", sessionId, "abort").build(), EMPTY_JSON)
    }

    /** `POST /api/sessions/:id/force-stop` — says which way the stop went. */
    override suspend fun forceStopSession(sessionId: String, request: ForceStopRequest): ForceStopResponse =
        this.request("POST", url("api", "sessions", sessionId, "force-stop").build(), request.toJsonBody())

    /** `POST /api/sessions/:id/switch` — hand a terminal-controlled session to remote control. */
    override suspend fun switchSession(sessionId: String) {
        request<Unit>("POST", url("api", "sessions", sessionId, "switch").build(), EMPTY_JSON)
    }

    // ------------------------------------------------------- restart a session --
    // 2026-12-10, web `web/src/api/client.ts` (`restartSession` … `cancelSessionRestartRun`).
    // A restart of one session is answered with what it came to (200, or the refusal's own status
    // and body — a session left alone is not a failure); a restart of many is a run the hub carries
    // out itself and this only watches. The hub's own budget for one session is 90 s, so the writes
    // are exempt from the client's callTimeout, as the web's `timeoutMs: null` is.

    private fun singleUse(body: RequestBody): RequestBody {
        // A 503 with Retry-After: 0 can replay even with connection retries disabled.
        return object : RequestBody() {
            override fun contentType() = body.contentType()
            override fun contentLength() = body.contentLength()
            override fun writeTo(sink: okio.BufferedSink) = body.writeTo(sink)
            override fun isOneShot() = true
        }
    }

    /**
     * `POST /api/sessions/:id/restart` — the session's process is ended and the
     * session opened again in a process of the build its machine's runner starts
     * now. `includeBusy` is the operator's word that a turn in flight goes too.
     */
    suspend fun restartSession(
        sessionId: String,
        request: SessionRestartRequest = SessionRestartRequest(),
    ): SessionRestartResponse {
        val text = try {
            executeRawWith(
                "POST", url("api", "sessions", sessionId, "restart").build(), singleUse(request.toJsonBody()),
                client, CallTimeoutTier.EXEMPT, cancellableBodyRead = false, singleAttempt = true,
                read = { response ->
                    // An accepted (202) command is not a terminal receipt.
                    if (response.isSuccessful && response.code != 200) throw IOException("Missing final restart receipt")
                    readResponseText(response)
                },
            )
        } catch (error: ApiError) {
            // A structured skip is an outcome, distinct from a run_in_progress refusal on the same status.
            if (error.status != 409) throw error
            val receipt = error.body?.let { runCatching { BerryJson.decodeFromString<SessionRestartResponse>(it) }.getOrNull() }
            return receipt?.takeIf { !it.ok && it.outcome == SessionRestartOutcomes.SKIPPED } ?: throw error
        }
        return BerryJson.decodeFromString(text)
    }

    /**
     * `POST /api/maintenance/sessions/restart-all` — starts a run (202) and
     * answers the run to watch, not the work done. Owner only: anyone else gets
     * `403 namespace_forbidden`; a second run while one is going gets
     * `409 run_in_progress` with the running run's id (see
     * [sessionRestartRunInProgressId]).
     */
    suspend fun runSessionRestartAll(
        request: SessionRestartAllRequest = SessionRestartAllRequest(),
    ): SessionRestartRunStarted =
        this.request(
            "POST",
            url("api", "maintenance", "sessions", "restart-all").build(),
            request.toJsonBody(),
            tier = CallTimeoutTier.EXEMPT,
        )

    /**
     * `POST /api/maintenance/sessions/restart-all` with `dryRun: true` — the
     * hub's own plan for this ask (200) and nothing started: how many sessions a
     * run would restart of the ones it looked at, how many it leaves alone and
     * why, and the stale background-job records it would leave behind (web
     * `previewSessionRestartAll`).
     *
     * The count of online sessions a page happens to hold is not this number:
     * the two differ by every session a restart would not touch (2026-12-11
     * audit, R-14/C5).
     */
    suspend fun previewSessionRestartAll(
        request: SessionRestartAllRequest = SessionRestartAllRequest(),
    ): SessionRestartPlanCounts =
        this.request<SessionRestartDryRun>(
            "POST",
            url("api", "maintenance", "sessions", "restart-all").build(),
            SessionRestartAllRequest(
                machineIds = request.machineIds,
                sessionIds = request.sessionIds,
                includeBusy = request.includeBusy,
                dryRun = true,
            ).toJsonBody(),
            tier = CallTimeoutTier.EXEMPT,
        ).countsWithMeters()

    /**
     * `POST /api/sessions/:id/jobs/:jobKey/clear-stale` for a record the
     * restart plan named (web `clearStaleSessionJob`): the key in the path and
     * the generation, start and heartbeat in the body, all four of which the hub
     * compares with the row it holds. `409 job_changed` when the record moved —
     * a key reused by a newer run, or a heartbeat that went on — which is the
     * hub saying what it has, not the click failing.
     */
    suspend fun clearRestartStaleJob(sessionId: String, meter: SessionRestartStaleJob) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "jobs", meter.jobKey, "clear-stale").build(),
            ClearStaleSessionJobRequest(
                runId = meter.runId,
                startedAt = meter.startedAt,
                heartbeatAt = meter.heartbeatAt,
            ).toJsonBody(),
        )
    }

    /**
     * `GET /api/maintenance/sessions/restart-all` — the run of the moment in
     * this namespace, or null. A page opens with it: a run another page left
     * going is one this page keeps watching rather than a second confirm.
     */
    suspend fun getCurrentSessionRestartRun(): SessionRestartRun? =
        request<SessionRestartCurrentRun>("GET", url("api", "maintenance", "sessions", "restart-all").build()).current

    /** `GET /api/maintenance/sessions/restart-all/:runId` — one run, running or finished; 404 once the hub drops it. */
    suspend fun getSessionRestartRun(runId: String): SessionRestartRun =
        request("GET", url("api", "maintenance", "sessions", "restart-all", runId).build())

    /**
     * `POST /api/maintenance/sessions/restart-all/:runId/cancel` — stops a run
     * from starting anything more. What is in flight is not interrupted (it is
     * ending a process, and half of that is worse than none), which is why the
     * answer says `cancelling`.
     */
    suspend fun cancelSessionRestartRun(runId: String): SessionRestartCancelResponse =
        request(
            "POST",
            url("api", "maintenance", "sessions", "restart-all", runId, "cancel").build(),
            EMPTY_JSON,
            tier = CallTimeoutTier.EXEMPT,
        )

    // ---------------------------------------------------------- hub upgrade --

    /**
     * `POST /api/maintenance/hub-upgrade` with `check: true` — what an upgrade
     * would move the Core to, and nothing started: the running version, the
     * release the signed OTA manifest names (null when none was reachable —
     * which is "no target", never "already current"), and the hub's own
     * sentence. Owner-only: anyone else gets `403 namespace_forbidden`.
     */
    suspend fun hubUpgradeCheck(version: String? = null): HubUpgradeCheck =
        request(
            "POST",
            url("api", "maintenance", "hub-upgrade").build(),
            HubUpgradeRequest(version = version, check = true).toJsonBody(),
            tier = CallTimeoutTier.EXEMPT,
        )

    /**
     * `POST /api/maintenance/hub-upgrade` — starts the Core's own upgrade in
     * one of the two modes ([UpgradeModes]): `idle` stages the swap for the
     * first quiet window, `forced` stops the busy conversations first. Answers
     * `202` with the [HubUpgradeStatus] to watch — which is a receipt of the
     * ask, never the upgrade's outcome (the detached executor's status is read
     * through [hubUpgradeStatus]). A refusal throws [ApiError]: 400
     * `invalid_request`, 409 `busy`/`already_running`, 502
     * `no_target`/`not_newer`.
     */
    suspend fun startHubUpgrade(mode: String, version: String? = null): HubUpgradeStatus =
        request(
            "POST",
            url("api", "maintenance", "hub-upgrade").build(),
            HubUpgradeRequest(version = version, mode = mode).toJsonBody(),
            tier = CallTimeoutTier.EXEMPT,
        )

    /**
     * `GET /api/maintenance/hub-upgrade` — one upgrade's progress (the live
     * phase while it runs), the last one's receipt, or `idle`. Owner-only
     * (`403` for another namespace). The GET failing while the Core is
     * restarting is itself the "switching" signal — the caller keeps asking
     * rather than reading it as a failure.
     */
    suspend fun hubUpgradeStatus(): HubUpgradeStatus =
        request("GET", url("api", "maintenance", "hub-upgrade").build())

    /**
     * `POST /api/maintenance/hub-upgrade/cancel` — takes back an idle upgrade
     * that is still only waiting; a forced one is past deciding. `409
     * not_waiting` (as [ApiError]) when nothing is waiting.
     */
    suspend fun cancelHubUpgrade(): HubUpgradeCancelResponse =
        request(
            "POST",
            url("api", "maintenance", "hub-upgrade", "cancel").build(),
            EMPTY_JSON,
            tier = CallTimeoutTier.EXEMPT,
        )

    /** `GET /api/maintenance/db-prune` — status, policy, and DB metrics (owner-only). */
    suspend fun dbPruneStatus(): DbPruneStatus =
        request("GET", url("api", "maintenance", "db-prune").build())

    /** `POST /api/maintenance/db-prune {dryRun: true}` — turn-aligned prune preview (owner-only). */
    suspend fun dbPruneDryRun(request: DbPruneRunRequest = DbPruneRunRequest(dryRun = true)): DbPruneDryRunResponse =
        request(
            "POST",
            url("api", "maintenance", "db-prune").build(),
            request.copy(dryRun = true).toJsonBody(),
        )

    /** `POST /api/maintenance/db-prune {dryRun: false}` — start background micro-batch prune (owner-only). */
    suspend fun dbPruneStart(request: DbPruneRunRequest = DbPruneRunRequest(dryRun = false)): DbPruneStartResponse =
        request(
            "POST",
            url("api", "maintenance", "db-prune").build(),
            request.copy(dryRun = false).toJsonBody(),
        )

    /** `POST /api/maintenance/db-prune/cancel` — cancel an active DB prune pass (owner-only). */
    suspend fun dbPruneCancel(): DbPruneCancelResponse =
        request(
            "POST",
            url("api", "maintenance", "db-prune", "cancel").build(),
            EMPTY_JSON,
        )

    /**
     * `POST /api/sessions/:id/resume`. The returned `sessionId` may differ
     * from [sessionId] (superseding spawn) — migrate drafts and navigation.
     */
    override suspend fun resumeSession(sessionId: String, permissionMode: String?): ResumeSessionResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "resume").build(),
            ResumeSessionRequest(permissionMode).toJsonBody(),
        )

    /** `GET /api/sessions/:id/cursor-chat-store` — Cursor reopen-gate probe (see [ChatSessionApi]). */
    override suspend fun getCursorChatStoreStatus(sessionId: String): CursorChatStoreStatus =
        request("GET", url("api", "sessions", sessionId, "cursor-chat-store").build())

    /** `POST /api/sessions/:id/reopen` — same superseding-id caveat as resume; 422 when metadata is incomplete. */
    suspend fun reopenSession(sessionId: String): ReopenSessionResponse =
        request("POST", url("api", "sessions", sessionId, "reopen").build(), EMPTY_JSON)

    /** `POST /api/sessions/:id/fork-preview` — returns preview rows + boundary token. */
    override suspend fun forkPreview(
        sessionId: String,
        intent: String,
        messageLocalId: String?,
    ): ForkPreviewResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "fork-preview").build(),
            ForkPreviewRequest(intent = intent, messageLocalId = messageLocalId).toJsonBody(),
            tier = CallTimeoutTier.ARCHIVE,
        )

    /**
     * `POST /api/sessions/:id/fork`. `messageLocalId == null` omits the field
     * (fork the current head — web parity: `messageLocalId ? {messageLocalId} : {}`;
     * [BerryJson] `explicitNulls = false` already elides nulls).
     */
    override suspend fun forkConversation(
        sessionId: String,
        messageLocalId: String?,
        latestCompleted: Boolean?,
        boundary: ForkBoundary?,
    ): ForkConversationResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "fork").build(),
            ForkConversationRequest(
                messageLocalId = messageLocalId,
                latestCompleted = latestCompleted?.takeIf { it },
                boundary = boundary,
            ).toJsonBody(),
            tier = CallTimeoutTier.FORK_CONFIRM,
        )

    override suspend fun branchConversation(
        sessionId: String,
        request: BranchConversationRequest,
    ): BranchConversationResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "branch").build(),
            request.toJsonBody(),
            tier = CallTimeoutTier.ARCHIVE,
        )

    /** `POST /api/sessions/:id/rewind` — truncates at the invoked boundary. */
    override suspend fun rewindConversation(
        sessionId: String,
        messageLocalId: String,
        boundary: ForkBoundary?,
    ): RewindConversationResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "rewind").build(),
            RewindConversationRequest(messageLocalId = messageLocalId, boundary = boundary).toJsonBody(),
        )

    /** `POST /api/sessions/:id/archive` — 409 for a plain inactive session. */
    suspend fun archiveSession(sessionId: String) {
        request<Unit>("POST", url("api", "sessions", sessionId, "archive").build(), EMPTY_JSON, tier = CallTimeoutTier.ARCHIVE)
    }

    /** `DELETE /api/sessions/:id` — 409 while active (archive first) or a running attached job outlives the session. */
    suspend fun deleteSession(sessionId: String) {
        request<Unit>("DELETE", url("api", "sessions", sessionId).build())
    }

    /*
     * Session-attached long-running jobs (upstream #1404). The row's
     * `attachedJob` is only the primary running one; the delete flow lists
     * the whole set so it can drop the records that are *stale* before
     * `deleteSession`. A meter whose supervisor still reports belongs to the
     * hub: `DELETE .../jobs/:key` refuses it with 409 `attached_job_running`
     * unless the caller names the record it is erasing.
     */

    /**
     * `GET /api/sessions/:id/jobs` — every job of the session plus the row's primary.
     *
     * The answer carries the hub's `primaryState` (the liveness verdict this client
     * must not recompute) and its `serverTime`, which is a clock sample exactly as
     * `GET /api/sessions`' is (web `ApiClient.listSessionJobs`'s `primaryState`): the
     * reservation is taken before the request so an answer that took a while is still
     * placed correctly, and a phone whose wall clock is off ages these rows against the
     * hub's clock, not its own.
     */
    suspend fun listSessionJobs(sessionId: String): SessionJobsResponse {
        val reservation = hubClock?.beginSample()
        val response: SessionJobsResponse =
            request("GET", url("api", "sessions", sessionId, "jobs").build())
        val serverTime = response.serverTime
        if (serverTime != null && reservation != null) hubClock.observe(serverTime, reservation)
        return response
    }

    /**
     * `DELETE /api/sessions/:id/jobs/:jobKey` — `{ok:true}`; 404 when the job
     * already reached its terminal state. [expectedRunId] fences the erase to
     * one generation of the key (`409` when another run reused it); 409
     * `attached_job_running` when the meter is still reporting (web
     * `deleteSessionJob`, whose `expectedRunId` is the same query parameter).
     */
    suspend fun deleteSessionJob(sessionId: String, jobKey: String, expectedRunId: String? = null) {
        val target = url("api", "sessions", sessionId, "jobs", jobKey)
        expectedRunId?.let { target.addQueryParameter("expectedRunId", it) }
        request<Unit>("DELETE", target.build())
    }

    /**
     * `POST /api/sessions/:id/jobs/:jobKey/clear-stale` (web
     * `clearStaleSessionJob`): removes the record of a job the hub said is a
     * leftover — `GET /sessions/:id/jobs`'s `primaryState: "stale"`, or a meter
     * the restart plan named — echoing the generation and heartbeat of the exact
     * job the operator confirmed. The hub answers 409 `job_changed` when the
     * record moved under the confirmation, and an older hub without the route
     * never sees this as an unconditional clear. A session delete's 409 names a
     * *live* meter instead, which is not this: nothing is cleared on that path
     * (2026-12-11 audit, B). The process itself is not stopped; the row's meter
     * goes via the SSE `attachedJob` patch the hub emits.
     */
    suspend fun clearStaleSessionJob(sessionId: String, job: AttachedJob) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "jobs", job.key, "clear-stale").build(),
            ClearStaleSessionJobRequest(runId = job.runId, startedAt = job.startedAt, heartbeatAt = job.heartbeatAt).toJsonBody(),
        )
    }

    /**
     * `PATCH /api/sessions/:id` — the rename dialog's save (web
     * `renameSession(name, titleLocked)`, `RenameSessionRequestSchema`): a
     * string [name] sets the custom name (1–255 chars); `null` clears it back
     * to the conversation's own title — sent as an explicit JSON `null`,
     * which [BerryJson] would elide from a DTO, and the hub answers by dropping
     * the name and its lock. [titleLocked] goes as given: the padlock's state
     * with a name, `false` with a clear; `null` leaves the lock alone.
     */
    suspend fun renameSession(sessionId: String, name: String?, titleLocked: Boolean? = null) {
        request<Unit>(
            "PATCH",
            url("api", "sessions", sessionId).build(),
            jsonBody(
                buildJsonObject {
                    put("name", name?.let(::JsonPrimitive) ?: JsonNull)
                    titleLocked?.let { put("titleLocked", it) }
                },
            ),
        )
    }

    /** `PATCH /api/sessions/:id {titleLocked}` — the padlock alone, the name left as it is (web `onRename(undefined, titleLocked)`). */
    suspend fun setSessionTitleLock(sessionId: String, titleLocked: Boolean) {
        request<Unit>(
            "PATCH",
            url("api", "sessions", sessionId).build(),
            buildJsonObject { put("titleLocked", titleLocked) }.let(::jsonBody),
        )
    }

    /** `PATCH /api/sessions/:id {translateInput}` — hub-owned per-session input translation. */
    override suspend fun setSessionTranslateInput(sessionId: String, enabled: Boolean) {
        request<Unit>(
            "PATCH",
            url("api", "sessions", sessionId).build(),
            SetSessionTranslateInputRequest(enabled).toJsonBody(),
        )
    }

    /** `PATCH /api/sessions/:id/retention {historyRetention}` — hub-owned history retention pin. */
    override suspend fun setSessionHistoryRetention(sessionId: String, historyRetention: String) {
        request<Unit>(
            "PATCH",
            url("api", "sessions", sessionId, "retention").build(),
            SessionHistoryRetentionRequest(historyRetention).toJsonBody(),
        )
    }

    suspend fun setCursorAutoRetry(enabled: Boolean): HubSettingsResponse {
        val (_, hubPatch) = hubSettingsOverlay.applyPut(
            buildJsonObject { put("autoBridgeTransientModelErrors", enabled) },
        )
        if (hubPatch.isNotEmpty()) {
            request<JsonObject>("PUT", url("api", "v1", "hub", "settings").build(), jsonBody(hubPatch))
        }
        return BerryJson.decodeFromJsonElement(HubSettingsResponse.serializer(), hubSettingsOverlay.project())
    }

    /** `GET /api/features`. */
    override suspend fun getFeatures(): FeaturesResponse {
        // Rust hub `/api/v1/features` -> the legacy feature shape (previously
        // bridged by the deleted compat/CompatRoutes.kt).
        val raw = runCatching { request<JsonObject>("GET", url("api", "v1", "features").build()) }.getOrNull()
        return BerryJson.decodeFromJsonElement(
            FeaturesResponse.serializer(),
            app.berry.data.compat.CompatProjection.projectFeatures(raw),
        )
    }

    /** `PATCH /api/features` (web `patchFeatures`): the GitHub PR awareness, on or off; the hub answers with its features. */
    suspend fun patchFeatures(request: UpdateFeaturesRequest): FeaturesResponse = getFeatures()

    /** `GET /api/hub-settings` as every namespace may read it (the few fields the chat branches on). */
    override suspend fun getPublicHubSettings(): HubSettingsResponse =
        BerryJson.decodeFromJsonElement(HubSettingsResponse.serializer(), projectedHubSettings())

    /** `PATCH /api/sessions/:id/summary` (1–255 chars), with the padlock's state when the dialog sent one. */
    suspend fun updateSessionSummary(sessionId: String, text: String, titleLocked: Boolean? = null) {
        request<Unit>(
            "PATCH",
            url("api", "sessions", sessionId, "summary").build(),
            UpdateSessionSummaryRequest(text, titleLocked).toJsonBody(),
        )
    }

    /** `POST /api/sessions/:id/title-suggestion` — hub capability `titleSuggestion`. */
    suspend fun suggestSessionTitle(sessionId: String): SessionTitleSuggestionResponse =
        request("POST", url("api", "sessions", sessionId, "title-suggestion").build(), EMPTY_JSON)

    /** `POST /api/sessions/:id/external-refs/upsert` (`upsertSessionExternalRef`). */
    suspend fun upsertSessionExternalRef(sessionId: String, ref: GithubPrExternalRef): ExternalRefsResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "external-refs", "upsert").build(),
            UpsertExternalRefRequest(ref).toJsonBody(),
        )

    /** `POST /api/sessions/:id/external-refs/remove-primary` (`removePrimarySessionExternalRef`). */
    suspend fun removePrimarySessionExternalRef(sessionId: String): ExternalRefsResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "external-refs", "remove-primary").build(),
            EMPTY_JSON,
        )

    // --------------------------------------------------------- hub settings --

    /** `GET /api/hub-settings` — readable by every authenticated namespace. */
    override suspend fun getHubSettings(): HubSettings =
        BerryJson.decodeFromJsonElement(HubSettings.serializer(), projectedHubSettings())

    /** `PUT /api/hub-settings` — owner-only patch; at least one field. */
    suspend fun updateHubSettings(settings: UpdateHubSettingsRequest): HubSettings {
        val body = BerryJson.encodeToJsonElement(UpdateHubSettingsRequest.serializer(), settings) as? JsonObject
            ?: JsonObject(emptyMap())
        val (changed, hubPatch) = hubSettingsOverlay.applyPut(body)
        if (!changed) throw ApiError(400, code = "invalid_request")
        if (hubPatch.isNotEmpty()) {
            request<JsonObject>("PUT", url("api", "v1", "hub", "settings").build(), jsonBody(hubPatch))
        }
        return BerryJson.decodeFromJsonElement(HubSettings.serializer(), hubSettingsOverlay.project())
    }

    private val hubSettingsOverlay = app.berry.data.compat.CompatProjection.HubSettingsOverlay()

    private suspend fun projectedHubSettings(): JsonObject {
        try {
            val hub = request<JsonObject>("GET", url("api", "v1", "hub", "settings").build())
            hubSettingsOverlay.applyHub(hub)
        } catch (error: ApiError) {
            if (error.status == 401 || error.status == 0) throw error
        }
        return hubSettingsOverlay.project()
    }

    /** `PUT /api/sessions/:id/pin` — mode `'none' | 'project' | 'global'`. */
    suspend fun setSessionPinMode(sessionId: String, mode: String) {
        request<Unit>("PUT", url("api", "sessions", sessionId, "pin").build(), SetSessionPinRequest(mode).toJsonBody())
    }

    // --------------------------------------------------------- permissions --

    /**
     * `POST /api/sessions/:id/permissions/:requestId/approve`. 404 when the
     * request is no longer pending; 409 `session_inactive` on an inactive
     * session (offer Reopen).
     */
    override suspend fun approvePermission(
        sessionId: String,
        requestId: String,
        options: ApprovePermissionRequest,
    ) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "permissions", requestId, "approve").build(),
            options.toJsonBody(),
        )
    }

    /** `POST /api/sessions/:id/permissions/:requestId/deny`. */
    override suspend fun denyPermission(sessionId: String, requestId: String, decision: String?) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "permissions", requestId, "deny").build(),
            DenyPermissionRequest(decision).toJsonBody(),
        )
    }

    // ------------------------------------------- session config (per flavor) --
    // All respond `{ok: true}`; wrong flavor → 400, apply-failure → 409.
    // Clearing endpoints need an explicit JSON `null`, which BerryJson's
    // `explicitNulls = false` would drop from a DTO — hence raw JsonObjects.

    /** `POST /api/sessions/:id/permission-mode` — allowed set per flavor (`modes.ts`). */
    override suspend fun setPermissionMode(sessionId: String, mode: String) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "permission-mode").build(),
            jsonBody(buildJsonObject { put("mode", mode) }),
        )
    }

    /**
     * `POST /api/sessions/:id/model` — string id, or null to clear back to the agent default.
     * Waits on the model switch budget ([BerryCallTimeouts.modelSwitchMs]), not the write one.
     */
    override suspend fun setModel(sessionId: String, model: String?) {
        setModelElement(sessionId, model?.let(::JsonPrimitive) ?: JsonNull)
    }

    /**
     * `POST /api/sessions/:id/model` — the pick with the effort sent in the
     * same request (web `setModel(model, { effort })`): agy's level is part
     * of its model pick, so the session never runs the new model with an
     * effort it does not offer. [effort] null clears it. Same budget.
     */
    override suspend fun setModelAndEffort(sessionId: String, model: String?, effort: String?) {
        switchModel(sessionId, buildJsonObject {
            put("model", model?.let(::JsonPrimitive) ?: JsonNull)
            put("effort", effort?.let(::JsonPrimitive) ?: JsonNull)
        })
    }

    /** `POST /api/sessions/:id/model` — `{provider, modelId}` variant (pi), on the same budget. */
    suspend fun setModel(sessionId: String, provider: String, modelId: String) {
        setModelElement(
            sessionId,
            buildJsonObject {
                put("provider", provider)
                put("modelId", modelId)
            },
        )
    }

    /** [SessionConfigModesApi.setPiModel]: the session's sheet posts it through the same request. */
    override suspend fun setPiModel(sessionId: String, provider: String, modelId: String) =
        setModel(sessionId, provider, modelId)

    private suspend fun setModelElement(sessionId: String, model: JsonElement) {
        switchModel(sessionId, buildJsonObject { put("model", model) })
    }

    private suspend fun switchModel(sessionId: String, payload: JsonObject) {
        sessionWrite<Unit>(sessionId, "model", payload, tier = CallTimeoutTier.MODEL_SWITCH) {
            request<Unit>(
                "POST", url("api", "sessions", sessionId, "model").build(), jsonBody(payload),
                tier = CallTimeoutTier.MODEL_SWITCH,
            )
        }
    }

    /**
     * `POST /api/sessions/:id/model-reasoning-effort` (codex, opencode) — null clears.
     * Not a model pick: the hub passes it to the process without the capability wait,
     * so it stays on the write budget.
     */
    override suspend fun setModelReasoningEffort(sessionId: String, modelReasoningEffort: String?) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "model-reasoning-effort").build(),
            jsonBody(
                buildJsonObject {
                    put("modelReasoningEffort", modelReasoningEffort?.let(::JsonPrimitive) ?: JsonNull)
                }
            ),
        )
    }

    /** `POST /api/sessions/:id/effort` (claude, grok, pi) — null clears. */
    override suspend fun setEffort(sessionId: String, effort: String?) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "effort").build(),
            jsonBody(buildJsonObject { put("effort", effort?.let(::JsonPrimitive) ?: JsonNull) }),
        )
    }

    /** `POST /api/sessions/:id/service-tier` (codex) — `'fast' | 'standard'` (standard = explicit off), null clears. */
    override suspend fun setServiceTier(sessionId: String, serviceTier: String?) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "service-tier").build(),
            jsonBody(
                buildJsonObject {
                    put("serviceTier", serviceTier?.let(::JsonPrimitive) ?: JsonNull)
                }
            ),
        )
    }

    /** `POST /api/sessions/:id/collaboration-mode` (codex) — `'default' | 'plan'`. */
    override suspend fun setCollaborationMode(sessionId: String, mode: String) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "collaboration-mode").build(),
            jsonBody(buildJsonObject { put("mode", mode) }),
        )
    }

    /** `POST /api/sessions/:id/copilot-agent-mode` (copilot). */
    override suspend fun setCopilotAgentMode(sessionId: String, mode: String) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "copilot-agent-mode").build(),
            jsonBody(buildJsonObject { put("mode", mode) }),
        )
    }

    /**
     * `GET /api/sessions/:id/codex-models` — active codex session's model
     * catalog (RPC-wrapped: check `success`; 400 on other flavors).
     */
    override suspend fun getSessionCodexModels(sessionId: String): CodexModelsResponse =
        catalogRead(sessionId, "codex")

    /**
     * `GET /api/sessions/:id/opencode-reasoning-effort-options` — dynamic
     * efforts of the active opencode model (empty list ⇒ hide the section).
     */
    override suspend fun getSessionOpencodeReasoningEffortOptions(sessionId: String): OpencodeReasoningEffortResponse =
        catalogRead(sessionId, "opencode", "efforts")

    /**
     * `GET /api/sessions/:id/grok-reasoning-effort-options` — dynamic efforts
     * of the active grok model (static fallback list when empty).
     */
    override suspend fun getSessionGrokReasoningEffortOptions(sessionId: String): GrokReasoningEffortResponse =
        catalogRead(sessionId, "grok", "efforts")

    /** `GET /api/sessions/:id/pi-models` — the active Pi session's model catalog. */
    override suspend fun getSessionPiModels(sessionId: String): PiModelsResponse =
        catalogRead(sessionId, "pi")

    /**
     * `GET /api/sessions/:id/dsh-models` — the active DSH session's model
     * catalog (RPC-wrapped). Ids are opaque ACP config-option values
     * (`["provider","model"]` tuples flattened server-side) that must be sent
     * back verbatim when switching.
     */
    override suspend fun getSessionDshModels(sessionId: String): DshModelsResponse =
        catalogRead(sessionId, "dsh")

    /**
     * `GET /api/sessions/:id/hermes-models` — the active Hermes session's
     * model catalog (RPC-wrapped). Ids are opaque `provider:model` picker
     * values that must be sent back verbatim when switching.
     */
    override suspend fun getSessionHermesModels(sessionId: String): HermesModelsResponse =
        catalogRead(sessionId, "hermes")

    /**
     * `GET /api/sessions/:id/zcode-models` — the active ZCode session's
     * model catalog (RPC-wrapped, session-scoped like hermes). Ids are
     * opaque `providerId\modelId` config-option values that must be sent
     * back verbatim when switching.
     */
    override suspend fun getSessionZcodeModels(sessionId: String): ZcodeModelsResponse =
        catalogRead(sessionId, "zcode")

    /** `GET /api/sessions/:id/cursor-models` — ACP wires + CLI skus of the active cursor session. */
    override suspend fun getSessionCursorModels(sessionId: String): CursorModelsResponse =
        catalogRead(sessionId, "cursor")

    // -------------------------------------------------- copilot & kimi (session) --
    // The running session's own catalogs (web `useCopilotModels`,
    // `useKimiModelsForSession`, `useCopilotReasoningEffortOptions`,
    // `useKimiReasoningEffortOptions`), as the conversation's settings sheet
    // asks for them. Not the create form's machine-level, cwd-scoped probes
    // ([getMachineCopilotModels], [getMachineKimiModels]), which stay their own.

    /**
     * `GET /api/sessions/:id/copilot-models` — RPC-wrapped: check `success`.
     * 400 on another flavor; 409 `session_inactive` once the session stops.
     */
    override suspend fun getSessionCopilotModels(sessionId: String): CopilotModelsResponse =
        catalogRead(sessionId, "copilot")

    /**
     * `GET /api/sessions/:id/kimi-models` — the session discovers its models
     * over its own connection (web: `kimi provider list --json`), so this
     * works without a background runner. RPC-wrapped.
     */
    override suspend fun getSessionKimiModels(sessionId: String): KimiModelsResponse =
        catalogRead(sessionId, "kimi")

    /**
     * `GET /api/sessions/:id/copilot-reasoning-effort-options` — the effort
     * levels Copilot's ACP `thought_level` option offers for the active
     * model (the `GrokReasoningEffortResponse` shape). The CLI answers
     * `success: false` until a switch has been applied, so a false is "none
     * yet", not a failure to report.
     */
    override suspend fun getSessionCopilotReasoningEffortOptions(sessionId: String): GrokReasoningEffortResponse =
        catalogRead(sessionId, "copilot", "efforts")

    /** `GET /api/sessions/:id/kimi-reasoning-effort-options` — Kimi's `thought_level` for the active model, same shape and contract. */
    override suspend fun getSessionKimiReasoningEffortOptions(sessionId: String): GrokReasoningEffortResponse =
        catalogRead(sessionId, "kimi", "efforts")

    // --------------------------------------------------------- model error --
    // Web `acknowledgeModelError` / `bridgeModelError` (`api/client.ts`); the
    // banner's two ways out (`components/ModelErrorBanner.tsx`).

    /** `POST /api/sessions/:id/model-error/acknowledge` `{eventId}` — `{ok: true}`; 409/500 `{error}` when the record moved under it. */
    override suspend fun acknowledgeModelError(sessionId: String, eventId: String) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "model-error", "acknowledge").build(),
            jsonBody(buildJsonObject { put("eventId", eventId) }),
        )
    }

    /**
     * `POST /api/sessions/:id/model-error/bridge` `{eventId}` — `{ok, reason?}`:
     * the CLI took the bridge, or (409) says in `reason` why it would not —
     * that one is the hub's answer, not a failure (web returns it as such).
     * Any other refusal is an [ApiError]: 409 `{error}` (not a Cursor
     * session, not active, not transient…), 400, 500. So is a 2xx that is
     * not the `{ok}` envelope: an auth gateway's page at 200 never reached
     * the hub, and reporting `ok` of it would leave "Bridging…" latched for
     * ever (web throws the same way).
     */
    override suspend fun bridgeModelError(sessionId: String, eventId: String): ModelErrorBridgeResponse {
        val answer: StatusText = executeRawWith(
            "POST",
            url("api", "sessions", sessionId, "model-error", "bridge").build(),
            jsonBody(buildJsonObject { put("eventId", eventId) }),
            client,
            CallTimeoutTier.DEFAULT,
            cancellableBodyRead = false,
        ) { response -> StatusText(response.code, response.body?.string().orEmpty()) }
        val envelope = ModelErrorBridgeResponse.parse(answer.text)
        return when {
            answer.code == 409 && envelope != null -> envelope
            answer.code !in 200..299 -> throw ApiError.from(answer.code, answer.text)
            envelope != null -> envelope
            else -> throw ApiError(answer.code, answer.text, message = "HTTP ${answer.code}: unexpected bridge response")
        }
    }

    // ------------------------------------------------- commands & skills --

    /** `GET /api/sessions/:id/slash-commands` (RPC-wrapped: check `success`). */
    override suspend fun getSlashCommands(sessionId: String): SlashCommandsResponse =
        request("GET", url("api", "sessions", sessionId, "slash-commands").build())

    /** `GET /api/sessions/:id/skills` (RPC-wrapped: check `success`). */
    override suspend fun getSkills(sessionId: String): SkillsResponse =
        request("GET", url("api", "sessions", sessionId, "skills").build())

    // ------------------------------------------------------------ machines --

    /** `GET /api/machines` — online machines in the caller's namespace. */
    suspend fun getMachines(): MachinesResponse =
        request("GET", url("api", "machines").build())

    /**
     * `GET /api/machines/attended-upgrade` — the devices this hub cannot upgrade over the wire, with the command that
     * fixes each. A separate read from [getMachines] on purpose: that payload is ETagged, and a version change is
     * exactly what makes a row appear.
     */
    /**
     * `POST /api/sessions/:id/messages/verify-delivery` — ask the agent whether it holds these rows and let the Core
     * settle them (web `api.verifyDelivery`). It never resends: a row proved never received waits for a person.
     */
    override suspend fun verifyDelivery(sessionId: String, localIds: List<String>): DeliveryVerifyResponseWire =
        request(
            "POST",
            url("api", "sessions", sessionId, "messages", "verify-delivery").build(),
            body = jsonBody(buildJsonObject {
                put("sid", sessionId)
                put("localIds", JsonArray(localIds.map { JsonPrimitive(it) }))
            })
        )

    suspend fun getAttendedUpgrades(): AttendedUpgradesResponse =
        request("GET", url("api", "machines", "attended-upgrade").build())

    /** `PATCH /api/machines/:id` — empty [displayName] clears back to the hostname. */
    suspend fun renameMachine(machineId: String, displayName: String) {
        request<Unit>(
            "PATCH",
            url("api", "machines", machineId).build(),
            RenameMachineRequest(displayName).toJsonBody(),
        )
    }

    /**
     * `POST /api/machines/:id/restart-runner` — the skew banner's manual
     * exit: the hub stops a supervised runner so its supervisor relaunches it
     * with the newer on-disk CLI. Fails (HTTP error) when the runner is not
     * supervised or not newer-on-disk.
     */
    suspend fun restartMachineRunner(machineId: String): RestartRunnerResponse =
        request("POST", url("api", "machines", machineId, "restart-runner").build(), EMPTY_JSON)

    /** `POST /api/machines/:id/upgrade-runner` — remote OTA upgrade via GitHub Release + atomic handoff. */
    suspend fun upgradeMachineRunner(
        machineId: String,
        upgrade: UpgradeRunnerRequest = UpgradeRunnerRequest(),
    ): UpgradeRunnerResponse =
        request(
            "POST",
            url("api", "machines", machineId, "upgrade-runner").build(),
            upgrade.toJsonBody(),
            tier = CallTimeoutTier.CATALOG_COLLECT,
        )

    /**
     * `GET /api/machines/:id/recovery` (RFC 002): the read-only recovery
     * report of one device, scoped by the hub to this account's namespace.
     * No write, no retry of anything — the caller renders what the hub says.
     *
     * A 404 is an older Core without the route (or a machine the Core does
     * not list): it stays an [ApiError]; the caller must not read it as
     * "nothing to recover" — silence is not an empty report, let alone a
     * clean one.
     */
    suspend fun getMachineRecovery(machineId: String): MachineRecoveryResponse =
        request("GET", url("api", "machines", machineId, "recovery").build())

    /**
     * `POST /api/machines/:id/spawn`. The response discriminates on `type`,
     * not HTTP status — a failed spawn is still HTTP 200 with `type: 'error'`.
     */
    suspend fun spawnSession(machineId: String, spawn: SpawnSessionRequest): SpawnResponse {
        val withRequestId = if (spawn.requestId != null) spawn else spawn.copy(requestId = UUID.randomUUID().toString())
        val text = executeRawWith(
            "POST", url("api", "machines", machineId, "spawn").build(), singleUse(withRequestId.toJsonBody()),
            client, CallTimeoutTier.DEFAULT, cancellableBodyRead = false, singleAttempt = true,
            read = ::readResponseText,
        )
        return BerryJson.decodeFromString(text)
    }

    /** Read-only reconciliation. A 404 (including an old Core) is not permission to repeat a spawn. */
    suspend fun lookupSpawn(machineId: String, requestId: String): SpawnResponse {
        return request("GET", url("api", "machines", machineId, "spawn", requestId).build())
    }

    /** Installed/static-configured Agents reported by the selected runner. */
    suspend fun getMachineAgentAvailability(machineId: String): AgentAvailabilityResponse =
        request("GET", url("api", "machines", machineId, "agent-availability").build())

    // ------------------------------------------------------------------ bots --

    override suspend fun listBots(): BotListResponse =
        request("GET", url("api", "bots").build())

    override suspend fun createBot(request: CreateBotRequest): BotResponse =
        request("POST", url("api", "bots").build(), request.toJsonBody())

    override suspend fun getBot(botId: String): BotResponse =
        request("GET", url("api", "bots", botId).build())

    override suspend fun updateBot(botId: String, request: UpdateBotRequest): BotResponse =
        request("PATCH", url("api", "bots", botId).build(), request.toJsonBody())

    override suspend fun archiveBot(botId: String): BotDeletedResponse =
        request("DELETE", url("api", "bots", botId).build())

    override suspend fun listBotItems(botId: String): BotItemListResponse =
        request("GET", url("api", "bots", botId, "items").build())

    override suspend fun createBotItem(botId: String, request: CreateBotItemRequest) {
        request<Unit>("POST", url("api", "bots", botId, "items").build(), request.toJsonBody())
    }

    override suspend fun updateBotItem(botId: String, itemId: String, request: UpdateBotItemRequest) {
        request<Unit>("PATCH", url("api", "bots", botId, "items", itemId).build(), request.toJsonObject().toJsonBody())
    }

    override suspend fun commentBotItem(botId: String, itemId: String, request: BotItemCommentRequest) {
        request<Unit>("POST", url("api", "bots", botId, "items", itemId, "comments").build(), request.toJsonBody())
    }

    override suspend fun listBotItemEvents(botId: String, itemId: String): BotItemEventsResponse =
        request("GET", url("api", "bots", botId, "items", itemId, "events").build())

    override suspend fun getBotNeedsYou(botId: String): NeedsYouResponse =
        request("GET", url("api", "bots", botId, "needs-you").build())

    override suspend fun listBotWorkers(botId: String): BotWorkersResponse =
        request("GET", url("api", "bots", botId, "workers").build())

    // ------------------------------------------------------------ model catalog

    /** Owner-only legacy agent model-config status used by the Machines badges. */
    suspend fun getAgentModelConfig(): AgentModelConfigStatusResponse =
        AgentModelConfigStatusResponse()

    /**
     * `GET /api/v1/model-catalog`: the Rust hub puts a sentence in `broken`
     * where the page has a fixed word (`migration-failed`), so the model gets
     * the word plus `brokenReason` beside it (previously bridged by the deleted
     * `compat/CompatCatalogRoutes.kt`).
     */
    override suspend fun getModelCatalog(): ModelCatalogStatusResponse {
        val raw = request<JsonObject>("GET", url("api", "v1", "model-catalog").build())
        val brokenReason = (raw["broken"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()?.takeIf { it.isNotEmpty() }
        if (brokenReason == null) return BerryJson.decodeFromJsonElement(ModelCatalogStatusResponse.serializer(), raw)
        val mapped = JsonObject(
            LinkedHashMap(raw).apply {
                put("broken", JsonPrimitive("migration-failed"))
                put("brokenReason", JsonPrimitive(brokenReason))
            },
        )
        return BerryJson.decodeFromJsonElement(ModelCatalogStatusResponse.serializer(), mapped)
    }

    override suspend fun getModelCatalogCalls(machineId: String): ModelCallAuditResponse =
        request("GET", url("api", "v1", "model-catalog", "calls").addQueryParameter("machineId", machineId).build())

    override suspend fun updateModelCatalogSource(
        sourceId: String,
        request: UpdateModelCatalogSourceRequest,
    ): ModelCatalogStatusResponse =
        request("PATCH", url("api", "v1", "model-catalog", "sources", sourceId).build(), request.toJsonObject().toJsonBody())

    override suspend fun addModelCatalogModel(request: AddModelCatalogModelRequest): ModelCatalogStatusResponse =
        request("POST", url("api", "v1", "model-catalog", "models").build(), request.toJsonBody())

    override suspend fun updateModelCatalogModel(
        modelId: String,
        request: UpdateModelCatalogModelRequest,
    ): ModelCatalogStatusResponse =
        request("PATCH", url("api", "v1", "model-catalog", "models", modelId).build(), request.toJsonObject().toJsonBody())

    override suspend fun setModelCatalogModelsShown(
        request: SetModelCatalogModelsShownRequest,
    ): ModelCatalogStatusResponse =
        request("POST", url("api", "v1", "model-catalog", "models", "shown").build(), request.toJsonBody())

    override suspend fun discoverModelCatalogSource(sourceId: String): ModelCatalogStatusResponse =
        request("POST", url("api", "v1", "model-catalog", "sources", sourceId, "discover").build(), "{}".toJsonBody())

    override suspend fun recollectModelCatalog(): ModelCatalogStatusResponse =
        request(
            "POST",
            url("api", "v1", "model-catalog", "collect").build(),
            "{}".toJsonBody(),
            tier = CallTimeoutTier.CATALOG_COLLECT,
        )

    override suspend fun recollectModelCatalogMachine(machineId: String): ModelCatalogStatusResponse =
        request("POST", url("api", "v1", "model-catalog", "machines", machineId, "collect").build(), "{}".toJsonBody())

    override suspend fun probeModelCatalogMachine(machineId: String): ModelCatalogStatusResponse =
        request("POST", url("api", "v1", "model-catalog", "machines", machineId, "probe").build(), "{}".toJsonBody())

    override suspend fun deleteModelCatalogSource(sourceId: String): ModelCatalogStatusResponse =
        request("DELETE", url("api", "v1", "model-catalog", "sources", sourceId).build())

    override suspend fun deleteModelCatalogMachine(machineId: String): ModelCatalogStatusResponse =
        request("DELETE", url("api", "v1", "model-catalog", "machines", machineId).build())

    override suspend fun acknowledgeModelCatalogUnreadable(): ModelCatalogStatusResponse =
        request("POST", url("api", "v1", "model-catalog", "unreadable", "acknowledge").build(), "{}".toJsonBody())

    override suspend fun deleteModelCatalogModel(modelId: String): ModelCatalogStatusResponse =
        request("DELETE", url("api", "v1", "model-catalog", "models", modelId).build())

    override suspend fun deleteModelCatalog(): ModelCatalogStatusResponse =
        request("DELETE", url("api", "v1", "model-catalog").build())

    // ------------------------------------------------------------ voice

    override suspend fun getVoiceBackend(): VoiceBackendResponse =
        VoiceBackendResponse()

    override suspend fun getVoices(): VoicesResponse =
        request("GET", url("api", "voice", "voices").build())

    override suspend fun getTranscriptionCredentials(): TranscriptionCredentialStatus =
        request("GET", url("api", "voice", "transcription", "credentials").build())

    override suspend fun updateTranscriptionCredentials(
        update: TranscriptionCredentialsUpdate,
    ): TranscriptionCredentialStatus =
        request(
            "PUT",
            url("api", "voice", "transcription", "credentials").build(),
            update.toJsonObject().toJsonBody(),
        )

    override suspend fun postVoiceToken(agentId: String?): VoiceTokenResponse {
        val body = if (agentId != null) {
            kotlinx.serialization.json.buildJsonObject {
                put("agentId", kotlinx.serialization.json.JsonPrimitive(agentId))
            }
        } else {
            kotlinx.serialization.json.buildJsonObject {}
        }
        return request("POST", url("api", "voice", "token").build(), body.toJsonBody())
    }

    override suspend fun postQwenToken(): QwenTokenResponse =
        request("POST", url("api", "voice", "qwen-token").build(), "{}".toJsonBody())

    override suspend fun postGeminiToken(): GeminiTokenResponse =
        request("POST", url("api", "voice", "gemini-token").build(), "{}".toJsonBody())

    /** `POST /api/machines/:id/list-directory` (RPC-wrapped: check `success`). */
    suspend fun listMachineDirectory(
        machineId: String,
        path: String,
        includeHidden: Boolean = false,
    ): MachineListDirectoryResponse =
        request(
            "POST",
            url("api", "machines", machineId, "list-directory").build(),
            MachineListDirectoryRequest(path, includeHidden).toJsonBody(),
        )

    /** `POST /api/machines/:id/paths/exists` (≤ 1000 paths). */
    suspend fun checkMachinePathsExist(machineId: String, paths: List<String>): MachinePathsExistsResponse =
        request(
            "POST",
            url("api", "machines", machineId, "paths", "exists").build(),
            MachinePathsExistsRequest(paths).toJsonBody(),
        )

    /**
     * `GET /api/machines/:id/codex-models` — pre-spawn codex model catalog
     * (RPC-wrapped: check `success`). A runner without the machine RPC answers
     * 503 with code `rpc_target_missing` → [ApiError]; callers hide the picker
     * (web ref: `useCodexModels`). Added in B-M3d.
     */
    override suspend fun getMachineCodexModels(machineId: String): CodexModelsResponse =
        catalogRead(machineId, "codex", machine = true)

    /**
     * `GET /api/machines/:id/grok-models?cwd=` — directory-scoped Grok probe
     * (RPC-wrapped). Consumed for `autoPermissionModeSupported` (create-form
     * Auto gate, web ref: `useGrokModelsForCwd`); the cwd must exist.
     */
    suspend fun getMachineGrokModelsForCwd(machineId: String, cwd: String): GrokModelsResponse =
        getMachineGrokModels(machineId, cwd)

    // Only malformed 200s and explicit withdrawal permit a legacy read. In particular,
    // do not swallow timeouts, cancellation, permission or runner failures.
    private suspend fun <T> directoryRead(target: HttpUrl, decode: (String) -> T): T? {
        if (!supportsAgentDirectory) return null
        currentCoroutineContext().ensureActive()
        val text = try {
            requestText("GET", target)
        } catch (e: ApiError) {
            if (e.status != 409) throw e
            val code = e.body?.let { raw -> runCatching { BerryJson.parseToJsonElement(raw).jsonObject["code"] }.getOrNull() }
            if (code != JsonPrimitive("agent_directory_unavailable")) throw e
            directoryEnabled.value = false
            return null
        }
        currentCoroutineContext().ensureActive()
        return try { decode(text) } catch (_: IllegalArgumentException) { null }
    }

    suspend fun getAgentDirectory(
        id: String, flavor: String, section: String = "models", machine: Boolean = false,
        cwd: String? = null, refresh: Boolean = false,
    ): AgentDirectory? {
        require(section in setOf("models", "efforts", "variants"))
        val scope = if (machine) "machine" else "session"
        val target = url("api", "${scope}s", id, "agent-directory")
            .addQueryParameter("flavor", flavor).addQueryParameter("section", section)
        if (cwd != null) target.addQueryParameter("cwd", cwd)
        if (refresh) target.addQueryParameter("refresh", "true")
        return directoryRead(target.build()) { decodeAgentDirectory(it, scope, id, flavor, section) }
    }

    override suspend fun getAgentProfile(sessionId: String, flavor: String): AgentProfile? =
        directoryRead(url("api", "sessions", sessionId, "agent-profile").build()) {
            decodeAgentProfile(it, sessionId, flavor)
        }

    private suspend inline fun <reified T> catalogRead(
        id: String, flavor: String, section: String = "models", machine: Boolean = false,
        cwd: String? = null, refresh: Boolean = false,
    ): T {
        val directory = getAgentDirectory(id, flavor, section, machine, cwd, refresh)
        if (directory != null) {
            try {
                return BerryJson.decodeFromJsonElement<T>(directory.restore())
            } catch (_: IllegalArgumentException) {
                // Bad provider-specific fields: fall back once, just like an invalid envelope.
            }
        }
        currentCoroutineContext().ensureActive()
        val suffix = when (section) {
            "efforts" -> "reasoning-effort-options"
            "variants" -> "model-variants"
            else -> "models"
        }
        val target = url("api", if (machine) "machines" else "sessions", id, "$flavor-$suffix")
        if (cwd != null) target.addQueryParameter("cwd", cwd)
        if (refresh) target.addQueryParameter("refresh", "true")
        return request("GET", target.build())
    }

    suspend fun getSessionOpencodeModels(sessionId: String): OpencodeModelsResponse = catalogRead(sessionId, "opencode")
    suspend fun getSessionGrokModels(sessionId: String): GrokModelsResponse = catalogRead(sessionId, "grok")

    // Pre-spawn per-flavor model catalogs (web ref: `web/src/api/client.ts`,
    // `web/src/components/NewSession/index.tsx`). All RPC-wrapped — check
    // `success`; a runner without the machine RPC answers 503 `rpc_target_missing`
    // → [ApiError] and callers hide/fall back the picker.

    /** `GET /api/machines/:id/agy-models?refresh=true` — refresh skips the machine's catalog cache (Retry only). */
    override suspend fun getMachineAgyModels(machineId: String, refresh: Boolean): AgyModelsResponse =
        catalogRead(machineId, "agy", machine = true, refresh = refresh)

    /** `GET /api/machines/:id/pi-models`. */
    suspend fun getMachinePiModels(machineId: String): PiModelsResponse =
        catalogRead(machineId, "pi", machine = true)

    /**
     * `GET /api/machines/:id/claude-models` — the machine's Claude model
     * list (RPC-wrapped). From the hub's model catalog its rows are
     * `src_xxxxxxxx:` values, each with its gateway and whether this machine
     * can reach it (`catalogRevision` present).
     */
    override suspend fun getMachineClaudeModels(machineId: String): ClaudeModelsResponse =
        catalogRead(machineId, "claude", machine = true)

    /**
     * `GET /api/machines/:id/dsh-models` — pre-spawn DSH model catalog
     * (RPC-wrapped; spawns a probe agent briefly). Ids are opaque ACP
     * config-option values sent back verbatim at spawn.
     */
    suspend fun getMachineDshModels(machineId: String): DshModelsResponse =
        catalogRead(machineId, "dsh", machine = true)

    /** `GET /api/machines/:id/cursor-models` — also merged into the session cursor catalog. */
    override suspend fun getMachineCursorModels(machineId: String): CursorModelsResponse =
        catalogRead(machineId, "cursor", machine = true)

    /** `GET /api/machines/:id/opencode-models?cwd=` — catalog is cwd-scoped. */
    suspend fun getMachineOpencodeModels(machineId: String, cwd: String): OpencodeModelsResponse =
        catalogRead(machineId, "opencode", machine = true, cwd = cwd)

    /** `GET /api/machines/:id/opencode-model-variants?cwd=` — null [cwd] omits the query. */
    suspend fun getMachineOpencodeModelVariants(machineId: String, cwd: String? = null): OpencodeModelVariantsResponse =
        catalogRead(machineId, "opencode", "variants", machine = true, cwd = cwd)

    /** `GET /api/machines/:id/grok-models?cwd=` — catalog is cwd-scoped. */
    suspend fun getMachineGrokModels(machineId: String, cwd: String): GrokModelsResponse =
        catalogRead(machineId, "grok", machine = true, cwd = cwd)

    /** `GET /api/machines/:id/copilot-models?cwd=` — catalog is cwd-scoped. */
    suspend fun getMachineCopilotModels(machineId: String, cwd: String): CopilotModelsResponse =
        catalogRead(machineId, "copilot", machine = true, cwd = cwd)

    /** `GET /api/machines/:id/kimi-models?cwd=` — catalog is cwd-scoped. */
    suspend fun getMachineKimiModels(machineId: String, cwd: String): KimiModelsResponse =
        catalogRead(machineId, "kimi", machine = true, cwd = cwd)
    // ------------------------------------------------------ codex sync (A) --

    /**
     * `GET /api/codex/sessions?cwd=&machineId=` — local Codex sessions on the
     * target machine (`hub/src/web/routes/codexDesktop.ts`). Query params ride
     * along only when non-blank after trimming, and the **trimmed** value is
     * sent (web ref: `getCodexSessions` in `web/src/api/client.ts`). Soft
     * failures are HTTP 200 `{success:false, sessions:[]}` — decoding only;
     * policy lives in the caller. Added for A (codex session import).
     */
    suspend fun getCodexSessions(
        cwd: String? = null,
        machineId: String? = null,
    ): CodexLocalSessionsResponse {
        val target = url("api", "codex", "sessions").apply {
            cwd?.trim()?.takeIf { it.isNotEmpty() }?.let { addQueryParameter("cwd", it) }
            machineId?.trim()?.takeIf { it.isNotEmpty() }?.let { addQueryParameter("machineId", it) }
        }
        return request("GET", target.build())
    }

    /**
     * `POST /api/codex/sync-session` — import local Codex sessions into Berry.
     * Failures are HTTP 200 with `success:false` (check the flag, not the
     * status); success carries `syncedCount` + `berrySessionIds`. Added for A.
     */
    suspend fun syncCodexSession(sync: CodexDesktopSyncRequest): CodexDesktopScriptResponse =
        request("POST", url("api", "codex", "sync-session").build(), sync.toJsonBody())

    // ------------------------------------------- codex archive/status/dedupe (B) --

    /**
     * `POST /api/codex/archive-session` — archive (move away) one local Codex
     * transcript. `machineId` is omitted from the body when null (web ref:
     * `archiveCodexSession` sends `machineId: machineId ?? undefined`). A
     * failure is HTTP 200 `success:false` — check the flag. Added in slice B.
     */
    suspend fun archiveCodexSession(
        sessionId: String,
        machineId: String? = null,
    ): CodexArchiveSessionResponse =
        request(
            "POST",
            url("api", "codex", "archive-session").build(),
            CodexArchiveSessionRequest(sessionId, machineId).toJsonBody(),
            tier = CallTimeoutTier.ARCHIVE,
        )

    /**
     * `GET /api/codex/status` — codex client liveness probe (first step of the
     * restart affordance; `codexClientAvailable=false` ⇒ restart must not be
     * attempted). Added in slice B.
     */
    suspend fun getCodexDesktopStatus(): CodexDesktopStatusResponse =
        request("GET", url("api", "codex", "status").build())

    /**
     * `POST /api/codex/duplicate-sessions` — detect duplicate Berry sessions
     * for exactly the batch carried in [payload] (detection scope == execution
     * scope; the web caller passes only `sessionIds`). Failures are HTTP 200
     * `success:false`. Added in slice B.
     */
    suspend fun getCodexDuplicateSessions(payload: CodexDesktopSyncRequest): CodexDuplicateSessionsResponse =
        request("POST", url("api", "codex", "duplicate-sessions").build(), payload.toJsonBody())

    /**
     * `POST /api/codex/merge-duplicate-sessions` — execute the merge for the
     * same batch that was detected. Failures are HTTP 200 `success:false`.
     * Added in slice B.
     */
    suspend fun mergeCodexDuplicateSessions(payload: CodexDesktopSyncRequest): CodexMergeDuplicateSessionsResponse =
        request("POST", url("api", "codex", "merge-duplicate-sessions").build(), payload.toJsonBody())

    /**
     * `POST /api/codex/restart-desktop` — restart the codex desktop client
     * (no body; the hub route ignores it). Reuses the script envelope, so a
     * failure is HTTP 200 `success:false`. Only called after
     * [getCodexDesktopStatus] reports `codexClientAvailable`. Added in slice B.
     */
    suspend fun restartCodexDesktop(): CodexDesktopScriptResponse =
        request("POST", url("api", "codex", "restart-desktop").build(), EMPTY_JSON)


    // --------------------------------------------------------- pi import (C) --

    /**
     * `GET /api/pi/sessions?cwd=&machineId=` — local Pi sessions on the
     * target machine. Query params ride along only when non-blank after
     * trimming, and the **trimmed** value is sent (web ref: `getPiSessions`
     * in `web/src/api/client.ts`). Soft failures are HTTP 200
     * `{success:false, sessions:[]}` — unlike the codex twin, the web Pi
     * caller treats `success:false` as an error; decoding only, policy lives
     * in the caller. Added for C (pi session import).
     */
    suspend fun getPiSessions(
        cwd: String? = null,
        machineId: String? = null,
    ): PiLocalSessionsResponse {
        val target = url("api", "pi", "sessions").apply {
            cwd?.trim()?.takeIf { it.isNotEmpty() }?.let { addQueryParameter("cwd", it) }
            machineId?.trim()?.takeIf { it.isNotEmpty() }?.let { addQueryParameter("machineId", it) }
        }
        return request("GET", target.build())
    }

    /**
     * `POST /api/pi/import-sessions` — import local Pi sessions into Berry
     * (web ref: `importPiSessions`). Failures are HTTP 200 with a top-level
     * `success:false` **or** per-item `results[i].error` — the import callers
     * score the batch from `results` (`berrySessionId && !error`). Added for C.
     */
    suspend fun importPiSessions(payload: PiImportSessionsRequest): PiImportSessionsResponse =
        request("POST", url("api", "pi", "import-sessions").build(), payload.toJsonBody())

    // ------------------------------------------- local history import, any flavor --

    /**
     * `GET /api/<flavor>/sessions?cwd=&machineId=` — local sessions for Claude, Cursor, OpenCode, or DSH
     * (web `getClaudeSessions` / `getCursorSessions` / `getOpencodeSessions` / `getDshSessions`). Query params
     * ride along only when non-blank after trimming, and the trimmed value is sent.
     */
    suspend fun getLocalSessions(
        flavor: LocalImportFlavor,
        cwd: String? = null,
        machineId: String? = null,
    ): LocalSessionsResponse {
        val target = url("api", flavor.route, "sessions").apply {
            cwd?.trim()?.takeIf { it.isNotEmpty() }?.let { addQueryParameter("cwd", it) }
            machineId?.trim()?.takeIf { it.isNotEmpty() }?.let { addQueryParameter("machineId", it) }
        }
        return request("GET", target.build())
    }

    /**
     * `POST /api/<flavor>/import-sessions` — import local sessions into Berry Bot. Uses [LocalImportRequest.toJsonObject]
     * so explicit `null` launch fields survive serialization (the hub checks key presence to clear stale config
     * on re-import).
     */
    suspend fun importLocalSessions(
        flavor: LocalImportFlavor,
        payload: LocalImportRequest,
    ): LocalImportResponse =
        request("POST", url("api", flavor.route, "import-sessions").build(), jsonBody(payload.toJsonObject()))


    // --------------------------------------------------------- git & files --
    // RAW-stdout contract (`docs/api/client-contract/rest.md` "Git & files"):
    // the hub relays git output verbatim inside `GitCommandResponse.stdout`;
    // parsing happens client-side in `app.berry.protocol.git`. All six are
    // RPC-wrapped — check `success` (HTTP 200 + `{success:false}` is normal).

    /** `GET /api/sessions/:id/git-status` — raw `git status --porcelain=v2 --branch` stdout. */
    suspend fun getGitStatus(sessionId: String): GitCommandResponse =
        request("GET", url("api", "sessions", sessionId, "git-status").build())

    /** `GET /api/sessions/:id/git-diff-numstat?staged=` — raw `git diff --numstat` stdout. */
    suspend fun getGitDiffNumstat(sessionId: String, staged: Boolean): GitCommandResponse {
        val target = url("api", "sessions", sessionId, "git-diff-numstat")
            .addQueryParameter("staged", staged.toString())
        return request("GET", target.build())
    }

    /** `GET /api/sessions/:id/git-diff-file?path=&staged=` — raw unified diff for one file. */
    suspend fun getGitDiffFile(sessionId: String, path: String, staged: Boolean? = null): GitCommandResponse {
        val target = url("api", "sessions", sessionId, "git-diff-file")
            .addQueryParameter("path", path)
            .apply { staged?.let { addQueryParameter("staged", it.toString()) } }
        return request("GET", target.build())
    }

    /**
     * `GET /api/sessions/:id/file?path=&maxBytes=` — `content` is base64; decode
     * before display.
     *
     * [maxBytes] is the hub's per-read ceiling (`boundedFileReadSchema`,
     * 1…10 MiB): the route hands it to `engine.readSessionFile(…, { maxBytes })`,
     * so an oversize file comes back as a failed read instead of a payload.
     * Omitted (null) keeps the unbounded read the rest of the app uses; the
     * HTML preview's asset reads pass their own 4 MiB cap (web
     * `MAX_ASSET_FILE_BYTES`).
     */
    suspend fun readSessionFile(
        sessionId: String,
        path: String,
        maxBytes: Long? = null,
    ): FileReadResponse {
        val target = url("api", "sessions", sessionId, "file")
            .addQueryParameter("path", path)
            .apply { maxBytes?.let { addQueryParameter("maxBytes", it.toString()) } }
        return request("GET", target.build())
    }

    /** `GET /api/sessions/:id/files?query=&limit=` — ripgrep-backed search (limit 1–500, default 200). */
    override suspend fun searchSessionFiles(sessionId: String, query: String, limit: Int?): FileSearchResponse {
        val target = url("api", "sessions", sessionId, "files").apply {
            if (query.isNotEmpty()) addQueryParameter("query", query)
            limit?.let { addQueryParameter("limit", it.toString()) }
        }
        return request("GET", target.build())
    }

    /** `GET /api/sessions/:id/directory?path=` — omitted path lists the session root. */
    suspend fun listSessionDirectory(sessionId: String, path: String? = null): ListDirectoryResponse {
        val target = url("api", "sessions", sessionId, "directory").apply {
            if (!path.isNullOrEmpty()) addQueryParameter("path", path)
        }
        return request("GET", target.build())
    }

    // ---------------------------------------------------------- visibility --

    /**
     * `POST /api/visibility` — report foreground/background for the SSE
     * subscription so the hub can suppress redundant push. 404 when the
     * subscription is gone (reconnect will mint a new id).
     */
    /**
     * Visibility now rides the Rust core's `client.visibility` notification
     * (`CoreHubStream` / `BerryCoreClient.setVisibility`); the legacy HTTP
     * route was removed with `compat/CompatRoutes.kt`.
     */
    suspend fun setVisibility(subscriptionId: String, visibility: String) = Unit

    // ------------------------------------------------------------- images --

    /**
     * `GET /api/sessions/:id/generated-images/:imageId` — raw bytes. Rides
     * [imageClient]'s disk cache: the image id is an immutable content
     * fingerprint doubling as the `ETag`, so revalidation is a 304 without the
     * CLI round-trip and repeat views are served from disk.
     */
    suspend fun getGeneratedImage(sessionId: String, imageId: String): GeneratedImage {
        val target = if (imageId.startsWith("file_")) {
            url("api", "v1", "files", imageId, "content")
                .addQueryParameter("inline", "1")
                .build()
        } else {
            url("api", "sessions", sessionId, "generated-images", imageId).build()
        }
        return imageClient.newCall(Request.Builder().url(target).build()).await().use { response ->
            if (!response.isSuccessful) {
                throw ApiError.from(response.code, response.body?.string().orEmpty())
            }
            GeneratedImage(
                bytes = response.body?.bytes() ?: ByteArray(0),
                mimeType = response.header("Content-Type"),
            )
        }
    }

    // ------------------------------------------------------------ uploads --

    /**
     * `POST /api/sessions/:id/upload` — JSON + base64 [contentBase64] (NOT
     * multipart), ≤ 50 MB decoded → 413. The returned `path` feeds the
     * `attachments` of send-message.
     */
    override suspend fun uploadFile(
        sessionId: String,
        filename: String,
        contentBase64: String,
        mimeType: String,
    ): UploadFileResponse = uploadFile(sessionId, filename, contentBase64, mimeType, onProgress = null)

    override suspend fun uploadFile(
        sessionId: String,
        filename: String,
        contentBase64: String,
        mimeType: String,
        onProgress: ((bytesWritten: Long, totalBytes: Long) -> Unit)?,
    ): UploadFileResponse {
        val rawBody = UploadFileRequest(filename, contentBase64, mimeType).toJsonBody()
        val body = if (onProgress != null) {
            app.berry.data.net.CountingRequestBody(rawBody, onProgress)
        } else {
            rawBody
        }
        return request(
            "POST",
            url("api", "sessions", sessionId, "upload").build(),
            body,
            tier = CallTimeoutTier.EXEMPT,
        )
    }

    /** `POST /api/sessions/:id/uploads` — initialize a chunked binary upload (`R3-13`). */
    suspend fun initChunkedUpload(
        sessionId: String,
        filename: String,
        size: Long,
        mimeType: String,
    ): InitChunkedUploadResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "uploads").build(),
            InitChunkedUploadRequest(filename = filename, size = size, mimeType = mimeType).toJsonBody(),
        )

    /** `POST /api/sessions/:id/uploads/:uploadId/chunk?index=<n>` — upload one raw binary chunk (`R3-13`). */
    suspend fun uploadFileChunk(
        sessionId: String,
        uploadId: String,
        index: Int,
        bytes: ByteArray,
        offset: Int = 0,
        length: Int = bytes.size - offset,
        onProgress: ((bytesWritten: Long, totalBytes: Long) -> Unit)? = null,
    ): UploadChunkResponse {
        val rawBody = bytes.toRequestBody(OCTET_STREAM_MEDIA_TYPE, offset, length)
        val body = if (onProgress != null) {
            app.berry.data.net.CountingRequestBody(rawBody, onProgress)
        } else {
            rawBody
        }
        val target = url("api", "sessions", sessionId, "uploads", uploadId, "chunk")
            .addQueryParameter("index", index.toString())
            .build()
        return request("POST", target, body, tier = CallTimeoutTier.EXEMPT)
    }

    /** `POST /api/sessions/:id/uploads/:uploadId/finalize` — commit a chunked upload (`R3-13`). */
    suspend fun finalizeChunkedUpload(sessionId: String, uploadId: String): UploadFileResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "uploads", uploadId, "finalize").build(),
            EMPTY_JSON,
            tier = CallTimeoutTier.EXEMPT,
        )

    /** `POST /api/sessions/:id/uploads/:uploadId/abort` — best-effort cleanup of a failed chunked upload (`R3-13`). */
    suspend fun abortChunkedUpload(sessionId: String, uploadId: String): AbortChunkedUploadResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "uploads", uploadId, "abort").build(),
            EMPTY_JSON,
        )

    /**
     * Smart raw-byte upload (`R3-13`):
     * - Payloads `<= 2 MiB` fall back directly to single-shot base64 `POST /api/sessions/:id/upload`.
     * - Payloads `> 2 MiB` use the hub's chunked binary upload endpoints
     *   (`POST /uploads` -> `2 MiB` chunks with per-chunk exponential backoff retry
     *   -> `POST /uploads/:uploadId/finalize`), calling `/abort` best-effort on error.
     * - If an older hub or runner answers `404`/`405`/`501` or `rpc_target_missing`
     *   at init time and the payload fits within the legacy 50 MiB cap, seamlessly
     *   falls back to direct base64 `uploadFile`.
     */
    override suspend fun uploadFileBytes(
        sessionId: String,
        filename: String,
        bytes: ByteArray,
        mimeType: String,
        onProgress: ((bytesWritten: Long, totalBytes: Long) -> Unit)?,
    ): UploadFileResponse {
        if (bytes.size <= CHUNKED_UPLOAD_THRESHOLD_BYTES) {
            return uploadFile(
                sessionId = sessionId,
                filename = filename,
                contentBase64 = Base64.getEncoder().encodeToString(bytes),
                mimeType = mimeType,
                onProgress = onProgress,
            )
        }

        val initResponse = try {
            initChunkedUpload(sessionId, filename, bytes.size.toLong(), mimeType)
        } catch (error: ApiError) {
            if (shouldFallbackToDirectUpload(error, bytes.size)) {
                return uploadFile(
                    sessionId = sessionId,
                    filename = filename,
                    contentBase64 = Base64.getEncoder().encodeToString(bytes),
                    mimeType = mimeType,
                    onProgress = onProgress,
                )
            }
            throw error
        }

        val uploadId = initResponse.uploadId?.takeIf { it.isNotBlank() }
        if (!initResponse.success || uploadId == null) {
            if (initResponse.code == "rpc_target_missing" && bytes.size <= LEGACY_DIRECT_UPLOAD_MAX_BYTES) {
                return uploadFile(
                    sessionId = sessionId,
                    filename = filename,
                    contentBase64 = Base64.getEncoder().encodeToString(bytes),
                    mimeType = mimeType,
                    onProgress = onProgress,
                )
            }
            return UploadFileResponse(
                success = false,
                error = initResponse.error ?: "Failed to initialize chunked upload",
                code = initResponse.code,
            )
        }

        val chunkSize = (initResponse.chunkSize ?: DEFAULT_UPLOAD_CHUNK_BYTES)
            .coerceIn(1, DEFAULT_UPLOAD_CHUNK_BYTES)
        val totalBytes = bytes.size.toLong()

        try {
            var offset = 0
            var chunkIndex = 0
            while (offset < bytes.size) {
                val length = minOf(chunkSize, bytes.size - offset)
                val uploadedBeforeChunk = offset.toLong()
                val chunkResponse = uploadChunkWithRetry(
                    sessionId = sessionId,
                    uploadId = uploadId,
                    index = chunkIndex,
                    bytes = bytes,
                    offset = offset,
                    length = length,
                    onProgress = onProgress?.let { callback ->
                        { written, _ ->
                            callback((uploadedBeforeChunk + written).coerceAtMost(totalBytes), totalBytes)
                        }
                    },
                )
                if (!chunkResponse.success) {
                    withContext(NonCancellable) {
                        runCatching { abortChunkedUpload(sessionId, uploadId) }
                    }
                    return UploadFileResponse(
                        success = false,
                        error = chunkResponse.error ?: "Failed to upload chunk $chunkIndex",
                        code = chunkResponse.code,
                    )
                }
                offset += length
                chunkIndex += 1
            }

            val finalResponse = finalizeChunkedUpload(sessionId, uploadId)
            if (finalResponse.success) {
                onProgress?.invoke(totalBytes, totalBytes)
            }
            return finalResponse
        } catch (cancellation: CancellationException) {
            withContext(NonCancellable) {
                runCatching { abortChunkedUpload(sessionId, uploadId) }
            }
            throw cancellation
        } catch (error: Throwable) {
            withContext(NonCancellable) {
                runCatching { abortChunkedUpload(sessionId, uploadId) }
            }
            throw error
        }
    }

    private suspend fun uploadChunkWithRetry(
        sessionId: String,
        uploadId: String,
        index: Int,
        bytes: ByteArray,
        offset: Int,
        length: Int,
        onProgress: ((bytesWritten: Long, totalBytes: Long) -> Unit)?,
    ): UploadChunkResponse {
        var attempt = 0
        while (true) {
            try {
                val response = uploadFileChunk(
                    sessionId = sessionId,
                    uploadId = uploadId,
                    index = index,
                    bytes = bytes,
                    offset = offset,
                    length = length,
                    onProgress = onProgress,
                )
                if (response.success || !isRetryableChunkCode(response.code) || attempt >= CHUNK_UPLOAD_MAX_RETRIES) {
                    return response
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                if (!isRetryableChunkError(error) || attempt >= CHUNK_UPLOAD_MAX_RETRIES) {
                    throw error
                }
            }
            val backoffMs = CHUNK_UPLOAD_RETRY_BASE_DELAY_MS * (1L shl attempt)
            uploadRetryDelayMs(backoffMs)
            attempt += 1
        }
    }

    private fun shouldFallbackToDirectUpload(error: ApiError, sizeBytes: Int): Boolean {
        if (sizeBytes > LEGACY_DIRECT_UPLOAD_MAX_BYTES) return false
        return error.status == 404 || error.status == 405 || error.status == 501 ||
            (error.status == 503 && error.code == "rpc_target_missing")
    }

    private fun isRetryableChunkError(error: Throwable): Boolean = when (error) {
        is RequestTimedOutException, is IOException -> true
        is ApiError -> error.status == 429 || error.status == 408 || error.status >= 500
        else -> false
    }

    private fun isRetryableChunkCode(code: String?): Boolean =
        code == "engine_unresponsive" || code == "rpc_timeout"

    /** `POST /api/sessions/:id/upload/delete`. */
    override suspend fun deleteUpload(sessionId: String, path: String): DeleteUploadResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "upload", "delete").build(),
            DeleteUploadRequest(path).toJsonBody(),
        )

    // ---------------------------------------------------- usage & storage --
    // Owner-only dashboards: both 403 unless the JWT namespace is `default`
    // (`docs/api/client-contract/rest.md#usage--storage-owner-only`).

    /**
     * `GET /api/usage/summary?range=7d|30d|all&timeZone=<IANA>` — token-usage
     * dashboard aggregates. The hub validates [timeZone] (400 when invalid)
     * and buckets `daily` by that zone's calendar days.
     */
    suspend fun getUsageSummary(range: String = "7d", timeZone: String = "UTC"): UsageSummaryResponse {
        val target = url("api", "usage", "summary")
            .addQueryParameter("range", range)
            .addQueryParameter("timeZone", timeZone)
        return request("GET", target.build())
    }

    /** `GET /api/usage/quotas` — passive reads respect the hub's auto-refresh setting; only manual refresh forces a probe. */
    suspend fun getUsageQuotas(refresh: Boolean = false): UsageQuotasResponse {
        val target = url("api", "usage", "quotas")
        if (refresh) target.addQueryParameter("refresh", "1")
        return request("GET", target.build())
    }

    /**
     * `GET /api/machines/{id}/agent-quotas` — one machine's accounts (web
     * `getMachineAgentQuotas`). The hub asks that machine's runner for it,
     * which takes seconds: callers poll it rarely and keep what they had
     * when it fails. 409 `runner_upgrade_required` for a runner that cannot.
     */
    suspend fun getMachineAgentQuotas(machineId: String, refresh: Boolean = false): MachineAgentQuotasResponse {
        val target = url("api", "machines", machineId, "agent-quotas")
        if (refresh) target.addQueryParameter("refresh", "1")
        return request("GET", target.build())
    }

    /** `GET /api/storage/sqlite` — hub db/wal/shm file sizes. */
    suspend fun getSqliteStorageUsage(): SqliteStorageUsageResponse =
        request("GET", url("api", "storage", "sqlite").build())

    // --------------------------------------------------------- scratchlist --
    // Per-session operator notes (upstream #893, B-M4d). Mutations bump
    // `scratchlistUpdatedAt` in the session's SSE patch — a bare refetch
    // trigger for [getScratchlist]. Error codes:
    // `app.berry.protocol.wire.ScratchlistErrorCodes`.

    /** `GET /api/sessions/:id/scratchlist` — all entries, `createdAt DESC`. */
    suspend fun getScratchlist(sessionId: String): ScratchlistEntriesResponse =
        request("GET", url("api", "sessions", sessionId, "scratchlist").build())

    /** `GET /api/sessions/scratchlist-status` — session ids that have scratchlist entries. */
    suspend fun getScratchlistSessionIds(): List<String> =
        request<ScratchlistSessionIdsResponse>(
            "GET",
            url("api", "sessions", "scratchlist-status").build(),
        ).sessionIds

    /**
     * `POST /api/sessions/:id/scratchlist` — 201 with the canonical row; 200
     * when [ScratchlistEntryCreateRequest.entryId] already exists (idempotent
     * retry); 409 `scratchlist_at_cap` at 200 entries.
     */
    suspend fun createScratchlistEntry(
        sessionId: String,
        body: ScratchlistEntryCreateRequest,
    ): ScratchlistEntryResponse =
        request("POST", url("api", "sessions", sessionId, "scratchlist").build(), body.toJsonBody())

    /** `PUT /api/sessions/:id/scratchlist/:entryId` — 404 when the entry is gone. */
    suspend fun updateScratchlistEntry(
        sessionId: String,
        entryId: String,
        body: ScratchlistEntryUpdateRequest,
    ): ScratchlistEntryResponse =
        request("PUT", url("api", "sessions", sessionId, "scratchlist", entryId).build(), body.toJsonBody())

    /** `DELETE /api/sessions/:id/scratchlist/:entryId` — 404 when already gone. */
    suspend fun deleteScratchlistEntry(sessionId: String, entryId: String) {
        request<Unit>("DELETE", url("api", "sessions", sessionId, "scratchlist", entryId).build())
    }

    /** `GET /api/sessions/:id/scratchlist/limits` — attachment size/count/byte budgets. */
    suspend fun getScratchlistLimits(sessionId: String): ScratchlistLimitsResponse =
        request("GET", url("api", "sessions", sessionId, "scratchlist", "limits").build())

    /**
     * `POST /api/sessions/:id/scratchlist/upload` — JSON + base64 (NOT
     * multipart), same body shape as the CLI upload. Over
     * `limits.maxBytesPerFile` → 413 `scratchlist_attachment_too_large`.
     */
    suspend fun uploadScratchlistAttachment(
        sessionId: String,
        filename: String,
        contentBase64: String,
        mimeType: String,
    ): ScratchlistUploadResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "scratchlist", "upload").build(),
            UploadFileRequest(filename, contentBase64, mimeType).toJsonBody(),
            tier = CallTimeoutTier.EXEMPT,
        )

    /**
     * `GET /api/sessions/:id/scratchlist/attachments/:attachmentId` — raw
     * bytes. Rides [imageClient] (auth + disk cache) like generated images;
     * attachment content is immutable per id, so any cache hit is safe.
     */
    suspend fun getScratchlistAttachment(sessionId: String, attachmentId: String): ScratchlistAttachmentFile {
        val target = url("api", "sessions", sessionId, "scratchlist", "attachments", attachmentId).build()
        return imageClient.newCall(Request.Builder().url(target).build()).await().use { response ->
            if (!response.isSuccessful) {
                throw ApiError.from(response.code, response.body?.string().orEmpty())
            }
            ScratchlistAttachmentFile(
                bytes = response.body?.bytes() ?: ByteArray(0),
                mimeType = response.header("Content-Type"),
            )
        }
    }

    /**
     * `DELETE /api/sessions/:id/scratchlist/attachments/:attachmentId` — 409
     * `scratchlist_attachment_in_use` while an entry still references it.
     */
    suspend fun deleteScratchlistAttachment(sessionId: String, attachmentId: String) {
        request<Unit>(
            "DELETE",
            url("api", "sessions", sessionId, "scratchlist", "attachments", attachmentId).build(),
        )
    }

    // ------------------------------------------------------------- devices --

    /** `POST /api/devices/register` (upsert) — FCM contract (`native-companion-contract.md`). */
    suspend fun registerDevice(token: String, deviceId: String, pushKey: String, platform: String = "phone") {
        request<Unit>(
            "POST",
            url("api", "devices", "register").build(),
            RegisterDeviceRequest(token = token, platform = platform, deviceId = deviceId, pushKey = pushKey).toJsonBody(),
        )
    }

    /** `DELETE /api/devices/register` — call on unpair while the JWT is still valid. */
    suspend fun unregisterDevice(token: String) {
        request<Unit>(
            "DELETE",
            url("api", "devices", "register").build(),
            UnregisterDeviceRequest(token).toJsonBody(),
        )
    }

    // --------------------------------------------------------------- voice --

    /**
     * `GET /api/voice/transcription/providers` — providers whose keys are
     * configured on the hub. Dictation (B-M3ce) picks the first entry
     * supporting `standard`; an empty list means "no transcription provider
     * configured on hub".
     */
    suspend fun getTranscriptionProviders(): TranscriptionProvidersResponse =
        request("GET", url("api", "voice", "transcription", "providers").build())

    /**
     * `POST /api/voice/transcription` — the one `multipart/form-data`
     * endpoint: `file` (≤ 25 MB audio), `provider`, `mode`, optional
     * `language` (BCP-47-ish). Dictation lands in M3e; the transport helper
     * lives here with the rest of the surface.
     */
    suspend fun transcribeVoice(
        audio: ByteArray,
        filename: String,
        mimeType: String,
        provider: String,
        mode: String = "standard",
        language: String? = null,
    ): TranscriptionResponse {
        val body = MultipartBody.Builder()
            .setType(MultipartBody.FORM)
            .addFormDataPart("file", filename, audio.toRequestBody(mimeType.toMediaType()))
            .addFormDataPart("provider", provider)
            .addFormDataPart("mode", mode)
            .apply { language?.let { addFormDataPart("language", it) } }
            .build()
        return request("POST", url("api", "voice", "transcription").build(), body, tier = CallTimeoutTier.EXEMPT)
    }

    /**
     * `POST /api/voice/transcription/realtime-token` — short-lived credential
     * for a streaming transcription websocket (deepgram on Android, slice C-③).
     */
    suspend fun fetchRealtimeTranscriptionToken(
        provider: String,
        language: String? = null,
    ): RealtimeTranscriptionTokenResponse =
        request(
            "POST",
            url("api", "voice", "transcription", "realtime-token").build(),
            RealtimeTranscriptionTokenRequest(provider, language).toJsonBody(),
        )

    companion object {
        private fun requireHttpsBaseUrl(raw: String): HttpUrl = HubUrls.normalize(raw)
            ?.toHttpUrl()
            ?: throw IllegalArgumentException("Invalid HTTPS hub URL: $raw")

        private val JSON_MEDIA_TYPE = "application/json".toMediaType()
        private val OCTET_STREAM_MEDIA_TYPE = "application/octet-stream".toMediaType()

        /** The hub's machine code revoking every timeline surface (409 `timeline_unavailable`). */
        const val TIMELINE_UNAVAILABLE_CODE = "timeline_unavailable"

        /** Payloads strictly above 2 MiB use chunked binary upload (`R3-13`). */
        const val CHUNKED_UPLOAD_THRESHOLD_BYTES: Int = 2 * 1024 * 1024

        /** Default and maximum binary chunk size (2 MiB, matching hub `UPLOAD_CHUNK_MAX_BYTES`). */
        const val DEFAULT_UPLOAD_CHUNK_BYTES: Int = 2 * 1024 * 1024

        /** Legacy single-shot base64 upload cap (50 MiB) for older-hub fallback. */
        const val LEGACY_DIRECT_UPLOAD_MAX_BYTES: Int = 50 * 1024 * 1024

        /** Max retry attempts per chunk after the initial attempt (3 retries = 4 total attempts). */
        const val CHUNK_UPLOAD_MAX_RETRIES: Int = 3

        /** Base exponential backoff delay for transient chunk upload failures. */
        const val CHUNK_UPLOAD_RETRY_BASE_DELAY_MS: Long = 250L

        /** Tap-initiated prefetched page TTL floor (5 s, matching web `PREFETCHED_PAGE_TTL_MS`). */
        const val PREFETCHED_PAGE_TTL_MS: Long = 5_000L

        /** Tap-initiated prefetched page TTL ceiling (20 s, matching web `PREFETCHED_PAGE_TTL_MAX_MS`). */
        const val PREFETCHED_PAGE_TTL_MAX_MS: Long = 20_000L

        /** Speculative warm page TTL (30 s, matching web `WARM_PAGE_TTL_MS`). */
        const val WARM_PAGE_TTL_MS: Long = 30_000L

        /** Max unpromoted speculative warm entries retained in memory (matching `WARM_BUDGET.perScope`). */
        const val MAX_WARM_PAGES: Int = 50

        /** Floor of adaptive header-wait timeout when promoting an in-flight warm request (350 ms). */
        const val WARM_HANDOFF_MIN_WAIT_MS: Long = 350L

        /** Ceiling of adaptive header-wait timeout when promoting an in-flight warm request (4 s). */
        const val WARM_HANDOFF_MAX_WAIT_MS: Long = 4_000L

        /** Reusable `{}` body for POSTs whose zod schema is an empty object. */
        private val EMPTY_JSON: RequestBody = "{}".toRequestBody(JSON_MEDIA_TYPE)
    }
}

/**
 * Graded per-endpoint OkHttp `callTimeout` budgets for [BerryApi]:
 * - [messagesMs] (20 s): message page / context reads
 * - [writeMs] (30 s): regular write operations
 * - [modelSwitchMs] (40 s): model switches — see [MODEL_SWITCH_CALL_TIMEOUT_MS]
 * - [archiveMs] (120 s): session archive
 * - [visibilityMs] (5 s): visibility heartbeats
 * Large uploads and session exports are explicitly exempt (`callTimeout = 0`).
 */
internal data class BerryCallTimeouts(
    val messagesMs: Long = MESSAGES_CALL_TIMEOUT_MS,
    val writeMs: Long = WRITE_CALL_TIMEOUT_MS,
    val modelSwitchMs: Long = MODEL_SWITCH_CALL_TIMEOUT_MS,
    val archiveMs: Long = ARCHIVE_CALL_TIMEOUT_MS,
    val forkConfirmMs: Long = FORK_CONFIRM_CALL_TIMEOUT_MS,
    val catalogCollectMs: Long = CATALOG_COLLECT_CALL_TIMEOUT_MS,
    val visibilityMs: Long = VISIBILITY_CALL_TIMEOUT_MS,
) {
    companion object {
        const val MESSAGES_CALL_TIMEOUT_MS: Long = 20_000L
        const val WRITE_CALL_TIMEOUT_MS: Long = 30_000L

        /**
         * The client's budget for `POST /api/sessions/:id/model`, which must
         * outlast the hub's slowest ordinary path for it. For a model of
         * another machine's gateway picked while the session's process has not
         * said what it can do yet, the hub first waits up to 4 s for those
         * flags (`hub/src/sync/syncEngine.ts` `CAPABILITY_WAIT_MS`), then
         * sends `set-session-config` and waits out that RPC's own 30 s
         * deadline (`shared/src/rpcMethods.ts` `DEFAULT_RPC_TIMEOUT_MS`):
         * 34 s before it answers either way. 40 s = 4 + 30 + margin, so the
         * client reads the hub's own answer (applied, or refused) instead of
         * timing out first and reporting a switch as not confirmed that the
         * hub then applies (MS-hubclients-1).
         */
        const val MODEL_SWITCH_CALL_TIMEOUT_MS: Long = 40_000L

        const val ARCHIVE_CALL_TIMEOUT_MS: Long = 120_000L

        const val FORK_CONFIRM_CALL_TIMEOUT_MS: Long = 240_000L

        /**
         * The client's budget for `POST /api/model-catalog/collect`, the page's
         * "read every machine again": the hub asks each online machine for its
         * list in turn and answers with the whole status once they have all
         * reported (web's own 180 s), so a slow machine must not be reported as
         * no answer at all.
         */
        const val CATALOG_COLLECT_CALL_TIMEOUT_MS: Long = 180_000L

        const val VISIBILITY_CALL_TIMEOUT_MS: Long = 5_000L

        val DEFAULT = BerryCallTimeouts()
    }
}

private fun readResponseText(response: Response): String {
    val text = response.body?.string().orEmpty()
    if (!response.isSuccessful) throw ApiError.from(response.code, text)
    return text
}

/** A response read whole, its status kept: for an endpoint that reads a refusal status as its answer. */
private class StatusText(val code: Int, val text: String)

/** Keep the cancellation hook active during the blocking body read, not just until headers arrive. */
private suspend fun Call.awaitResponseText(): String = awaitResponseTextWithHeaderSignal {}

private suspend fun Call.awaitResponseTextWithHeaderSignal(
    onHeadersReceived: () -> Unit,
): String = suspendCancellableCoroutine { continuation ->
    continuation.invokeOnCancellation { cancel() }
    enqueue(object : Callback {
        override fun onResponse(call: Call, response: Response) {
            onHeadersReceived()
            continuation.resumeWith(runCatching { response.use(::readResponseText) })
        }

        override fun onFailure(call: Call, e: IOException) {
            if (!continuation.isCancelled) continuation.resumeWithException(e)
        }
    })
}

/** Suspends over [Call.enqueue]; cancelling the coroutine cancels the call. */
internal suspend fun Call.await(): Response = suspendCancellableCoroutine { continuation ->
    enqueue(object : Callback {
        override fun onResponse(call: Call, response: Response) {
            // Close the response when the coroutine was cancelled in the
            // hand-off window, so the connection is not leaked.
            continuation.resume(response) { _, resp, _ -> resp.close() }
        }

        override fun onFailure(call: Call, e: IOException) {
            if (!continuation.isCancelled) continuation.resumeWithException(e)
        }
    })
    continuation.invokeOnCancellation { cancel() }
}
