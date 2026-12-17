package app.berry.protocol.wire

import kotlinx.serialization.Serializable

/**
 * Turn-boundary-aware DB message pruning policy & maintenance API contracts
 * (Kotlin mirror of `DbPrune*Schema` in `shared/src/apiTypes.ts`).
 */
@Serializable
data class DbPrunePolicy(
    val activeKeepMessages: Int = 2000,
    val archivedKeepMessages: Int = 500,
    val eventsRetentionHours: Int = 72,
    val incrementalVacuumPages: Int = 200,
    val batchSize: Int = 25,
    val yieldMs: Int = 250,
    val protectPinned: Boolean = true,
)

@Serializable
data class DbPruneSessionPlan(
    val sessionId: String,
    val title: String? = null,
    val flavor: String? = null,
    val active: Boolean = false,
    val archived: Boolean = false,
    val pinnedHistory: Boolean = false,
    val totalMessages: Int = 0,
    val prunableMessages: Int = 0,
    val pruneCount: Int = 0,
    val cutBeforeSeq: Long? = null,
    val skippedReason: String? = null,
)

@Serializable
data class DbPruneStats(
    val prunedSessions: Int = 0,
    val prunedMessages: Int = 0,
    val prunedSearchEntries: Int = 0,
    val prunedOrphanLookupRows: Int = 0,
    val prunedOrphanShortRows: Int = 0,
    val prunedOrphanFtsRows: Int = 0,
    val prunedEvents: Int = 0,
    val batchesExecuted: Int = 0,
    val yieldsExecuted: Int = 0,
    val incrementalVacuumRan: Boolean = false,
    val aborted: Boolean = false,
    val durationMs: Long? = null,
)

@Serializable
data class DbPruneStatus(
    val enabled: Boolean = false,
    val running: Boolean = false,
    val runId: String? = null,
    val intervalMs: Long = 3_600_000L,
    val policy: DbPrunePolicy = DbPrunePolicy(),
    val dbSizeBytes: Long = 0L,
    val freelistPages: Long = 0L,
    val autoVacuum: Int = 0,
    val lastRunAt: Long? = null,
    val lastError: String? = null,
    val lastStats: DbPruneStats? = null,
)

@Serializable
data class DbPruneRunRequest(
    val dryRun: Boolean? = null,
    val activeKeepMessages: Int? = null,
    val archivedKeepMessages: Int? = null,
    val eventsRetentionHours: Int? = null,
    val protectPinned: Boolean? = null,
)

@Serializable
data class DbPruneDryRunResponse(
    val dryRun: Boolean = true,
    val policy: DbPrunePolicy = DbPrunePolicy(),
    val dbSizeBytes: Long = 0L,
    val freelistPages: Long = 0L,
    val totalPrunableMessages: Int = 0,
    val sessions: List<DbPruneSessionPlan> = emptyList(),
)

@Serializable
data class DbPruneStartResponse(
    val started: Boolean = true,
    val runId: String,
    val status: DbPruneStatus,
)

@Serializable
data class DbPruneCancelResponse(
    val cancelled: Boolean = true,
)

@Serializable
data class SessionHistoryRetentionRequest(
    val historyRetention: String,
)
