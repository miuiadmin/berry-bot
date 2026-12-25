package app.berry.protocol.wire

import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * The SSE event union (`SyncEventSchema`, `shared/src/schemas.ts`;
 * `docs/api/client-contract/sse.md` — 13 types, discriminated on `type`).
 * Decode with [SyncEvents.parse]; there is no polymorphic serializer because
 * frames arrive one JSON document per SSE `data:` line and unknown /
 * malformed frames must degrade to [Unknown] instead of throwing.
 *
 * `session-updated` / `session-added` / `machine-updated` keep their `data`
 * raw: resolving full-object vs patch is the caller's job (full [Session] /
 * [Machine] via [BerryJson], patch via [SessionPatches.parse] /
 * [MachinePatches.parse], anything else → REST refetch fallback).
 */
sealed interface SyncEvent {
    val namespace: String?

    @Serializable
    data class SessionAdded(
        override val namespace: String? = null,
        val sessionId: String,
        val data: JsonElement? = null,
    ) : SyncEvent

    @Serializable
    data class SessionUpdated(
        override val namespace: String? = null,
        val sessionId: String,
        /** Full `Session` or `SessionPatch`; absent/unparseable ⇒ refetch. */
        val data: JsonElement? = null,
    ) : SyncEvent

    @Serializable
    data class SessionRemoved(
        override val namespace: String? = null,
        val sessionId: String,
    ) : SyncEvent

    @Serializable
    data class MessageReceived(
        override val namespace: String? = null,
        val sessionId: String,
        val message: DecryptedMessage,
    ) : SyncEvent

    /**
     * The session's repeat and queue tasks changed (`session-tasks-changed`).
     * It names the session only — the tasks themselves are read again
     * (web `useSSE.ts` invalidates `queryKeys.sessionTasks`).
     */
    @Serializable
    data class SessionTasksChanged(
        override val namespace: String? = null,
        val sessionId: String,
    ) : SyncEvent

    /**
     * What a prompt waiting in the session's queue is waiting for changed
     * (`prompt-wait-changed`, 0.2.79). It names the session and says the whole
     * of it: [wait] is null once the last prompt of the queue is taken. Both
     * connections deliver it; a store writes only a change.
     */
    @Serializable
    data class PromptWaitChanged(
        override val namespace: String? = null,
        val sessionId: String,
        val wait: PromptWait? = null,
    ) : SyncEvent

    /** A bot was created, changed, paused, or archived (`bots-changed`). */
    @Serializable
    data class BotsChanged(
        override val namespace: String? = null,
        val botId: String? = null,
    ) : SyncEvent

    /** A bot's ledger changed (`bot-items-changed`). */
    @Serializable
    data class BotItemsChanged(
        override val namespace: String? = null,
        val sessionId: String,
        val botId: String,
        val itemId: String? = null,
    ) : SyncEvent

    /**
     * History changed structurally (rewind/fork/import/clear): drop the
     * window, tail-sync.
     *
     * A rewind names the boundary it cut from — `reason: 'rewind'` plus the
     * local id of the first row it removed ([truncateFromLocalId]). Everything
     * before that row is still the history the reader has, so the window keeps
     * that prefix and only demands an authoritative latest page underneath it
     * (web `rewindMessageWindow`). Every other invalidation — no reason, or one
     * this client does not know — keeps no rows: it says only that the window
     * is no longer the session.
     */
    @Serializable
    data class MessagesInvalidated(
        override val namespace: String? = null,
        val sessionId: String,
        /** `'rewind'` for a history cut; null for fork/import/clear (and for hubs that predate the field). */
        val reason: String? = null,
        /** Rewind only: the local id of the first removed row — the cut's client boundary. */
        val truncateFromLocalId: String? = null,
    ) : SyncEvent {
        /**
         * The frame is a rewind this client can slice: the hub named both the
         * reason and the boundary. A rewind naming no boundary is dropped by
         * [SyncEvents.parse] (the schema demands one), so a decoded event that
         * is not a rewind is an ordinary invalidation.
         */
        val isRewind: Boolean get() = reason == REASON_REWIND && truncateFromLocalId != null

        companion object {
            /** The one reason `shared/src/schemas.ts` accepts (`z.literal('rewind')`). */
            const val REASON_REWIND: String = "rewind"
        }
    }

    @Serializable
    data class ScheduledMatured(
        override val namespace: String? = null,
        val sessionId: String,
    ) : SyncEvent

    @Serializable
    data class SessionEnded(
        override val namespace: String? = null,
        val sessionId: String,
        /** `'completed' | 'terminated' | 'error' | 'handoff' | 'cleared'`. */
        val reason: String? = null,
    ) : SyncEvent

    /**
     * Not `@Serializable`: built by hand in [SyncEvents.parse] because `data`
     * is tri-state — `Present(JsonNull)` = machine **removed**,
     * `Present(object)` = full `Machine` or `MachinePatch`, [OptionalField.Absent]
     * = refetch machines (`docs/api/client-contract/sse.md`). A nullable
     * `JsonElement?` property would collapse the first and last cases.
     */
    data class MachineUpdated(
        override val namespace: String? = null,
        val machineId: String,
        val data: OptionalField<JsonElement> = OptionalField.Absent,
    ) : SyncEvent

    /**
     * The machine's cached agy model catalog changed. Carries only [machineId]
     * — clients refetch the `GET /api/machines/:id/agy-models` route (see
     * `MachineAgyModelsUpdatedSchema`, `shared/src/schemas.ts`).
     */
    @Serializable
    data class AgyModelsUpdated(
        override val namespace: String? = null,
        val machineId: String,
    ) : SyncEvent

    @Serializable
    data class Toast(
        override val namespace: String? = null,
        val data: Data,
    ) : SyncEvent {
        @Serializable
        data class Data(
            val title: String,
            val body: String,
            val sessionId: String,
            val url: String,
            /** Optional; current Hub SSE toasts normally omit the request ID carried by native push. */
            val requestId: String? = null,
        )
    }

    /** The agent consumed queued user messages: stamp `invokedAt`, leave the queued bar. */
    @Serializable
    data class MessagesConsumed(
        override val namespace: String? = null,
        val sessionId: String,
        val localIds: List<String>,
        val invokedAt: Long,
        /**
         * Live-only: true when the messages were steered into an active turn
         * (not a normal queue drain) — the hub omits the key unless true
         * (`shared/src/schemas.ts:621-623`).
         */
        val steered: Boolean = false,
    ) : SyncEvent

    /**
     * The agent answered `verify-delivery` (`shared/src/schemas.ts`): the state each row settled to. Before this it fell
     * into `Unknown` and an `absent`/`lost` verdict never reached the window (2026-12-18 review).
     */
    @Serializable
    data class DeliveryVerified(
        override val namespace: String? = null,
        val sessionId: String,
        val verdicts: List<Verdict> = emptyList(),
    ) : SyncEvent {
        @Serializable
        data class Verdict(
            val localId: String,
            val state: String,
            val invokedAt: Long? = null,
        )
    }

    @Serializable
    data class MessagesIndeterminate(
        override val namespace: String? = null,
        val sessionId: String,
        val localIds: List<String>,
        /**
         * Live marker that the CLI is delivering these rows into the active
         * turn right now (`dispatching: z.literal(true).optional()`,
         * `shared/src/schemas.ts`): the rows are marked "delivery pending"
         * rather than "outcome unknown", and offer no manual retry. Older
         * hubs omit the key — clients conservatively keep the unresolved
         * wording, so absent means false here, not null.
         */
        val dispatching: Boolean = false,
    ) : SyncEvent

    @Serializable
    data class MessagesRequeued(
        override val namespace: String? = null,
        val sessionId: String,
        val localIds: List<String>,
    ) : SyncEvent

    @Serializable
    data class MessageCancelled(
        override val namespace: String? = null,
        val sessionId: String,
        val messageId: String,
        val localId: String? = null,
    ) : SyncEvent

    /** Incremental delta chunk for an in-flight text/reasoning stream (`R3-08`). */
    @Serializable
    data class StreamDelta(
        override val namespace: String? = null,
        val sessionId: String,
        val streamId: String,
        /** `'text' | 'reasoning'`. */
        val kind: String,
        val seq: Long,
        val offset: Int,
        val delta: String,
        val createdAt: Long? = null,
    ) : SyncEvent

    /** Full accumulated baseline sent to a newly subscribed `streamDelta=1` client (`R3-08`). */
    @Serializable
    data class StreamBaseline(
        override val namespace: String? = null,
        val sessionId: String,
        val streamId: String,
        /** `'text' | 'reasoning'`. */
        val kind: String,
        val seq: Long,
        val offset: Int,
        val text: String,
        val createdAt: Long? = null,
    ) : SyncEvent

    /** Terminal marker closing an active delta stream (`R3-08`). */
    @Serializable
    data class StreamEnd(
        override val namespace: String? = null,
        val sessionId: String,
        val streamId: String,
        /** `'text' | 'reasoning'`. */
        val kind: String,
        val finalText: String? = null,
        val localId: String? = null,
        /** `'completed' | 'idle-timeout' | 'session-ended' | 'overflow'`. */
        val reason: String? = null,
    ) : SyncEvent

    /** Staleness-watchdog food; carries no SSE `id`. */
    @Serializable
    data class Heartbeat(
        override val namespace: String? = null,
        val data: Data? = null,
    ) : SyncEvent {
        @Serializable
        data class Data(
            val timestamp: Long,
            /**
             * Optional timeline-recovery marker, present only on the session-scoped
             * pipe of a hub with the feature enabled. Absent on old hubs (and on
             * frames the marker failed validation for): clients stay passive.
             */
            val timeline: Timeline? = null,
        )

        /**
         * `heartbeat.data.timeline = {contract, sessionId, stamp}` — the hub's
         * repeated fingerprint of one session's message timeline. A client that
         * keeps a message window for [sessionId] re-enters that window's
         * authoritative recovery when the stamp is first seen or changes: the
         * recovery is a row-hash reconcile, so a same-head edit (identical
         * position, new content) is caught, which `after`-cursor catch-up alone
         * cannot see.
         *
         * [SyncEvents.parse] drops a marker that fails [isWellFormed] (unknown
         * contract, missing session, malformed stamp), so a decoded non-null
         * marker is always one this client can act on.
         */
        @Serializable
        data class Timeline(
            val contract: Int = 0,
            val sessionId: String? = null,
            val stamp: String? = null,
        ) {
            /** The only marker contract this client understands; the hub stamps 32 lowercase hex. */
            val isWellFormed: Boolean
                get() = contract == CONTRACT &&
                    !sessionId.isNullOrEmpty() &&
                    (stamp?.let(STAMP::matches) == true)

            companion object {
                const val CONTRACT: Int = 1

                /** `hub/src/web/routes/events.ts`: `/^[0-9a-f]{32}$/`. */
                val STAMP: Regex = Regex("^[0-9a-f]{32}$")
            }
        }
    }

    /** Subscribe handshake; carries no SSE `id`. */
    @Serializable
    data class ConnectionChanged(
        override val namespace: String? = null,
        val data: Data? = null,
    ) : SyncEvent {
        @Serializable
        data class Data(
            val status: String,
            /** Needed for `POST /api/visibility` reporting. */
            val subscriptionId: String? = null,
            /** `'ok'` = replay is complete, skip resync; `'gap'`/absent = full REST resync. */
            val resume: String? = null,
        )
    }

    /**
     * Unrecognized `type`, or a known `type` whose payload failed to decode
     * (the web reference likewise drops frames failing `safeParse`). Callers
     * treat it as a no-op; [raw] is retained for diagnostics.
     */
    data class Unknown(
        val type: String?,
        val raw: JsonObject? = null,
    ) : SyncEvent {
        override val namespace: String? get() = raw?.get("namespace").stringOrNull
    }
}

object SyncEvents {
    /**
     * Total decode of one SSE `data:` payload. Never throws: invalid JSON,
     * non-object frames, unknown `type`s, and malformed known-type payloads
     * all become [SyncEvent.Unknown].
     */
    fun parse(json: String): SyncEvent {
        val element = try {
            BerryJson.parseToJsonElement(json)
        } catch (_: Exception) {
            return SyncEvent.Unknown(type = null, raw = null)
        }
        return parse(element)
    }

    fun parse(element: JsonElement): SyncEvent {
        val obj = element as? JsonObject ?: return SyncEvent.Unknown(type = null, raw = null)
        val type = obj["type"].stringOrNull ?: return SyncEvent.Unknown(type = null, raw = obj)
        val strategy: DeserializationStrategy<SyncEvent> = when (type) {
            "session-added" -> SyncEvent.SessionAdded.serializer()
            "session-updated" -> SyncEvent.SessionUpdated.serializer()
            "session-removed" -> SyncEvent.SessionRemoved.serializer()
            "message-received" -> SyncEvent.MessageReceived.serializer()
            "messages-invalidated" -> SyncEvent.MessagesInvalidated.serializer()
            "scheduled-matured" -> SyncEvent.ScheduledMatured.serializer()
            "session-ended" -> SyncEvent.SessionEnded.serializer()
            "machine-updated" -> return parseMachineUpdated(obj)
            "machine-agy-models-updated" -> SyncEvent.AgyModelsUpdated.serializer()
            "session-tasks-changed" -> SyncEvent.SessionTasksChanged.serializer()
            "prompt-wait-changed" -> SyncEvent.PromptWaitChanged.serializer()
            "bots-changed" -> SyncEvent.BotsChanged.serializer()
            "bot-items-changed" -> SyncEvent.BotItemsChanged.serializer()
            "toast" -> SyncEvent.Toast.serializer()
            "messages-consumed" -> SyncEvent.MessagesConsumed.serializer()
            "messages-indeterminate" -> SyncEvent.MessagesIndeterminate.serializer()
            "delivery-verified" -> SyncEvent.DeliveryVerified.serializer()
            "messages-requeued" -> SyncEvent.MessagesRequeued.serializer()
            "message-cancelled" -> SyncEvent.MessageCancelled.serializer()
            "stream-delta" -> SyncEvent.StreamDelta.serializer()
            "stream-baseline" -> SyncEvent.StreamBaseline.serializer()
            "stream-end" -> SyncEvent.StreamEnd.serializer()
            "heartbeat" -> return parseHeartbeat(obj)
            "connection-changed" -> SyncEvent.ConnectionChanged.serializer()
            else -> return SyncEvent.Unknown(type = type, raw = obj)
        }
        return try {
            val decoded = normalize(BerryJson.decodeFromJsonElement(strategy, obj))
            if (!isValidStreamEvent(decoded)) {
                SyncEvent.Unknown(type = type, raw = obj)
            } else {
                decoded
            }
        } catch (_: Exception) {
            SyncEvent.Unknown(type = type, raw = obj)
        }
    }

    /**
     * Field-level repairs applied before [isValidStreamEvent]: a rewind whose
     * boundary id is empty (`truncateFromLocalId: ''`) is not a cut this
     * client can slice — the schema demands `min(1)`, so the boundary half of
     * the frame is dropped and the invalidation itself is kept. Dropping the
     * whole frame, as web `safeParse` would, would leave rows the hub already
     * removed on screen.
     */
    private fun normalize(event: SyncEvent): SyncEvent = when (event) {
        is SyncEvent.MessagesInvalidated ->
            if (event.truncateFromLocalId.isNullOrEmpty()) {
                event.copy(truncateFromLocalId = null)
            } else {
                event
            }
        else -> event
    }

    private fun isValidStreamEvent(event: SyncEvent): Boolean = when (event) {
        is SyncEvent.StreamDelta ->
            event.streamId.isNotEmpty()
                && (event.kind == "text" || event.kind == "reasoning")
                && event.seq >= 0L
                && event.offset >= 0
        is SyncEvent.StreamBaseline ->
            event.streamId.isNotEmpty()
                && (event.kind == "text" || event.kind == "reasoning")
                && event.seq >= 0L
                && event.offset >= 0
        is SyncEvent.StreamEnd ->
            event.streamId.isNotEmpty()
                && (event.kind == "text" || event.kind == "reasoning")
        else -> true
    }

    private fun parseMachineUpdated(obj: JsonObject): SyncEvent {
        val machineId = obj["machineId"].stringOrNull
            ?: return SyncEvent.Unknown(type = "machine-updated", raw = obj)
        return SyncEvent.MachineUpdated(
            namespace = obj["namespace"].stringOrNull,
            machineId = machineId,
            data = if (obj.containsKey("data")) {
                OptionalField.Present(obj.getValue("data"))
            } else {
                OptionalField.Absent
            },
        )
    }

    /**
     * `heartbeat` — decoded through a strict marker filter rather than straight
     * deserialization. `data.timeline` is optional and advisory, but a plain
     * [SyncEvent.Heartbeat.serializer] decode would fail the whole frame on a
     * wrong-typed marker field and cost the frame its `data.timestamp` — the
     * hub clock sample the client still needs. The marker is validated
     * strictly first ([timelineMarkerOrNull]); a broken one is stripped from
     * the JSON before decoding, so the heartbeat survives with the timestamp
     * and `timeline = null` (old-hub shape).
     */
    private fun parseHeartbeat(obj: JsonObject): SyncEvent {
        val data = obj["data"].objOrNull
        if (data != null && data.containsKey("timeline") && timelineMarkerOrNull(data["timeline"]) == null) {
            val withoutMarker = JsonObject(
                obj.toMutableMap().apply {
                    put("data", JsonObject(data.toMutableMap().apply { remove("timeline") }))
                },
            )
            return decodeHeartbeat(withoutMarker, obj)
        }
        return decodeHeartbeat(obj, obj)
    }

    private fun decodeHeartbeat(target: JsonObject, raw: JsonObject): SyncEvent = try {
        BerryJson.decodeFromJsonElement(SyncEvent.Heartbeat.serializer(), target)
    } catch (_: Exception) {
        SyncEvent.Unknown(type = "heartbeat", raw = raw)
    }

    /**
     * The marker when [element] is a strictly-typed, well-formed timeline
     * marker — every field a JSON string/number of the exact expected kind,
     * [SyncEvent.Heartbeat.Timeline.CONTRACT], a non-empty session, a
     * 32-lowercase-hex stamp. Anything else (including absent) is null.
     */
    private fun timelineMarkerOrNull(element: JsonElement?): SyncEvent.Heartbeat.Timeline? {
        val timeline = element.objOrNull ?: return null
        val marker = SyncEvent.Heartbeat.Timeline(
            contract = timeline["contract"].intOrNull ?: return null,
            sessionId = timeline["sessionId"].stringOrNull ?: return null,
            stamp = timeline["stamp"].stringOrNull ?: return null,
        )
        return marker.takeIf { it.isWellFormed }
    }
}
