import type { SyncEvent } from '@/types/api'
import { CoreEventHub } from './eventsHub'
import type { EventListener, GapListener } from './eventsFormatters'
import type { BerryCoreBridge, ConnectionChangeListener } from './index'
import { errorMessage } from '@/core/transport'
import { isRecord, projectSession, projectSessionSummary, type NormalizedSessionDto } from './projections'

// ---------------------------------------------------------------------------

export interface CoreEventSubscriptionOptions {
    bridge: BerryCoreBridge
    scope: 'global' | 'full'
    sessionId?: string | null
    onEvent: (event: SyncEvent) => void
    onDisconnect?: (reason: string) => void
    onStreamGap?: (sessionId: string) => void
    /** Namespace filter for the global list diff and its notices (null/undefined = the caller's own). */
    namespace?: string | null
    /** Session-list diff cadence while the hub sends no notices of list changes; default 15s, <=0 disables. */
    pollIntervalMs?: number
    /** The same once the hub acknowledged telling of list changes; default 60s. */
    fallbackPollIntervalMs?: number
    /** How long after a notice of list changes the list is read; default 250ms. */
    noticeDelayMs?: number
    /** Synthetic heartbeat cadence; default 15s. */
    heartbeatMs?: number
    now?: () => number
}

export interface CoreEventSubscription {
    dispose(): void
}

interface SharedHub {
    hub: CoreEventHub
    refs: number
    now: () => number
}

const sharedHubs = new WeakMap<BerryCoreBridge, SharedHub>()

function acquireHub(bridge: BerryCoreBridge, now: () => number): SharedHub {
    let shared = sharedHubs.get(bridge)
    if (!shared) {
        shared = { hub: new CoreEventHub({ bridge, now }), refs: 0, now }
        shared.hub.start()
        sharedHubs.set(bridge, shared)
    }
    shared.refs += 1
    return shared
}

function releaseHub(bridge: BerryCoreBridge, shared: SharedHub): void {
    shared.refs -= 1
    if (shared.refs <= 0) {
        shared.hub.stop()
        sharedHubs.delete(bridge)
    }
}

/** What makes a session in the list worth re-announcing: its row as the old
 *  shell shows it. `availability` is in it because a runner connecting or
 *  going changes whether the session is online, and nothing else in the row.
 *  The live turn is in it for the same reason: the hub puts a turn back when
 *  its runner reconnects (after a hub restart), and nothing else in the row
 *  moves then. */
function dtoFingerprint(dto: NormalizedSessionDto): string {
    return JSON.stringify([
        dto.updatedAt, dto.lastSeq, dto.title, dto.titleLocked, dto.pinned,
        dto.status, dto.unreadCount, dto.lastReadSeq, dto.manualUnread ?? null,
        dto.readStateVersion ?? null, dto.permissionMode,
        dto.interactionMode, dto.lastEventAt, dto.lastUserMessageAt ?? null, dto.model, dto.agent,
        dto.availability?.state, dto.availability?.reason, dto.transcriptSeq ?? null,
        dto.thinking ?? null, dto.activeTurnId ?? null, dto.activeTurnStatus ?? null,
        dto.statusSummary ?? null
    ])
}

function sessionFromDto(bridge: BerryCoreBridge, dto: NormalizedSessionDto, now: () => number): unknown {
    const vm = bridge.view(dto.id)
    if (vm && vm.sessionId === dto.id) return vm.session
    return projectSession(dto, null, { now: now() })
}


/**
 * Subscribe to core-bridge events for one old-Web SSE subscription:
 *   - `scope: 'full'` + `sessionId`: opens the session (snapshot + WS
 *     subscribe), registers its SyncEvents, synthesizes connection-changed /
 *     heartbeat, and re-syncs on reconnect.
 *   - `scope: 'global'`: keeps the bridge connected, emits synthetic
 *     connection/heartbeat, and diffs the session list — when the hub tells
 *     of a list change (`hub.sessions.changed`), and every poll interval
 *     otherwise.
 */
export function subscribeCoreEvents(options: CoreEventSubscriptionOptions): CoreEventSubscription {
    const { bridge, onEvent } = options
    const now = options.now ?? (() => Date.now())
    const shared = acquireHub(bridge, now)
    const hub = shared.hub
    const scope = options.scope
    const sessionId = options.sessionId ?? null
    const heartbeatMs = options.heartbeatMs ?? 15_000
    const pollIntervalMs = options.pollIntervalMs ?? 15_000
    const cleanups: Array<() => void> = []
    let disposed = false

    const emitNet = (event: SyncEvent): void => {
        if (disposed) return
        try {
            onEvent(event)
        } catch (error) {
            // The subscription goes on; the old Web's handling of one event
            // failing is said, not kept — a row that silently stops following
            // its session is found from here.
            console.warn('[core-bridge] the old Web could not take a core event', event.type, errorMessage(error))
        }
    }

    if (scope === 'full' && sessionId) {
        const fullSessionId = sessionId
        let opened = false
        let everConnected = false
        let disconnectedSinceConnect = false
        let disconnectNotified = false
        let resyncing = false

        const emitConnection = (resume: 'ok' | 'gap') => {
            emitNet({
                type: 'connection-changed',
                data: { status: 'connected', subscriptionId: `core:${fullSessionId}`, resume }
            } as unknown as SyncEvent)
        }

        const onHubEvent = hub.onEvent((event) => {
            if (disposed) return
            const eventSessionId = (event as { sessionId?: unknown }).sessionId
            if (event.type === 'connection-changed' || event.type === 'heartbeat' || eventSessionId === fullSessionId) {
                emitNet(event)
            }
        })
        cleanups.push(onHubEvent)

        const onGap = hub.onStreamGap((gapSessionId) => {
            if (!disposed && gapSessionId === fullSessionId) options.onStreamGap?.(gapSessionId)
        })
        cleanups.push(onGap)

        const classifyErrorReason = (err: unknown): string => {
            const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
            if (/db_pool_exhausted|db_query_timeout|db_read_overloaded|\b503\b/i.test(msg)) {
                return 'db-overloaded'
            }
            return 'snapshot-resync-failed'
        }

        const notifyDisconnect = (reason = 'transport-error'): void => {
            if (disposed || disconnectNotified) return
            disconnectNotified = true
            options.onDisconnect?.(reason)
        }

        let resyncRetry: ReturnType<typeof setTimeout> | null = null
        let resyncDelayMs = 1_000
        const clearResyncRetry = (): void => {
            if (resyncRetry !== null) {
                clearTimeout(resyncRetry)
                resyncRetry = null
            }
        }
        const runReconnectResync = (): void => {
            if (disposed || resyncing) return
            clearResyncRetry()
            resyncing = true
            void bridge.resyncSession(fullSessionId, 'reconnect')
                .then(() => {
                    if (disposed) return
                    resyncing = false
                    disconnectedSinceConnect = false
                    disconnectNotified = false
                    resyncDelayMs = 1_000
                    emitConnection('gap')
                })
                .catch((err: unknown) => {
                    if (disposed) return
                    resyncing = false
                    // NEVER swallow snapshot resync failures or fake connected/gap:
                    // keep tail-fallback polling active and retry with exponential
                    // backoff until the Hub recovers.
                    disconnectedSinceConnect = true
                    disconnectNotified = false
                    notifyDisconnect(classifyErrorReason(err))
                    const waitMs = Math.min(resyncDelayMs, 15_000)
                    resyncDelayMs = Math.min(resyncDelayMs * 2, 15_000)
                    resyncRetry = setTimeout(() => {
                        resyncRetry = null
                        runReconnectResync()
                    }, waitMs)
                })
        }
        const onVisibilityResync = (): void => {
            if (disposed || document.visibilityState !== 'visible') return
            if (disconnectedSinceConnect && !resyncing) {
                resyncDelayMs = 1_000
                runReconnectResync()
            }
        }
        if (typeof document !== 'undefined') {
            document.addEventListener('visibilitychange', onVisibilityResync)
            cleanups.push(() => document.removeEventListener('visibilitychange', onVisibilityResync))
        }
        cleanups.push(clearResyncRetry)

        const onConn: ConnectionChangeListener = (info) => {
            if (disposed) return
            if (info.state === 'connected') {
                if (!opened) return
                disconnectNotified = false
                if (!everConnected) {
                    everConnected = true
                    disconnectedSinceConnect = false
                    emitConnection('ok')
                    return
                }
                if (disconnectedSinceConnect && !resyncing) {
                    resyncDelayMs = 1_000
                    runReconnectResync()
                }
                return
            }
            if (info.state === 'connecting' || info.state === 'idle') return
            if (!opened) return
            if (!disconnectedSinceConnect) {
                disconnectedSinceConnect = true
                notifyDisconnect()
            }
        }
        cleanups.push(bridge.onConnectionChange(onConn))

        // Initial open: snapshot (fixed order) → subscribe; connection-changed
        // fires once the WS is welcomed (or immediately if already connected).
        // A snapshot that fails — the hub restarting, a request dropped — is
        // tried again, further apart each time: a conversation that was opened
        // stays dark only for as long as it cannot be read, never until the
        // page is opened again.
        let openRetry: ReturnType<typeof setTimeout> | null = null
        let openDelayMs = 1_000
        const open = (): void => {
            if (disposed) return
            bridge.openSession(fullSessionId)
                .then(() => {
                    if (disposed) {
                        bridge.closeSession(fullSessionId)
                        return
                    }
                    openDelayMs = 1_000
                    opened = true
                    hub.markOpen(fullSessionId)
                    if (bridge.connectionState === 'connected' && !everConnected) {
                        everConnected = true
                        disconnectedSinceConnect = false
                        disconnectNotified = false
                        emitConnection('ok')
                    } else if (bridge.connectionState === 'error' || bridge.connectionState === 'reconnecting') {
                        disconnectedSinceConnect = true
                        notifyDisconnect()
                    }
                })
                .catch(() => {
                    if (disposed) return
                    notifyDisconnect()
                    const delay = openDelayMs
                    openDelayMs = Math.min(openDelayMs * 2, 15_000)
                    openRetry = setTimeout(open, delay)
                })
        }
        open()

        cleanups.push(() => {
            if (openRetry !== null) clearTimeout(openRetry)
            hub.markClosed(fullSessionId)
            try { bridge.closeSession(fullSessionId) } catch { /* ignore */ }
        })
    } else {
        // Global scope: bridge connection + synthetic handshake + list diff.
        const onHubEvent = hub.onEvent((event) => {
            if (disposed) return
            if (event.type === 'session-added' || event.type === 'session-updated'
                || event.type === 'session-removed' || event.type === 'heartbeat'
                || event.type === 'connection-changed' || event.type === 'toast') {
                emitNet(event)
            }
        })
        cleanups.push(onHubEvent)

        let everConnected = false
        let disconnectNotified = false
        const onConn: ConnectionChangeListener = (info) => {
            if (disposed) return
            if (info.state === 'connected') {
                everConnected = true
                disconnectNotified = false
                // The list may have changed while the connection was down, and
                // what a page keeps of it is its own: every (re)connect asks
                // the App to refresh the list/detail caches from REST.
                emitNet({
                    type: 'connection-changed',
                    data: { status: 'connected', subscriptionId: 'core-global', resume: 'gap' }
                } as unknown as SyncEvent)
                return
            }
            if (info.state === 'reconnecting' || info.state === 'disconnected' || info.state === 'error') {
                if (!disconnectNotified && (everConnected || info.state === 'error' || info.state === 'disconnected')) {
                    disconnectNotified = true
                    options.onDisconnect?.('transport-error')
                }
            }
        }
        cleanups.push(bridge.onConnectionChange(onConn))

        // Two sources bring the list right. The hub's notices of list changes
        // (`hub.sessions.changed`, while it acknowledges the scope
        // subscription — see `bridge.onSessionsChanged`) are read within a
        // moment; a periodic read covers a notice that went missing — a
        // connection too far behind to be given one — and is the only source
        // on a hub that sends none.
        const noticeDelayMs = options.noticeDelayMs ?? 250
        const fallbackPollIntervalMs = options.fallbackPollIntervalMs ?? 60_000
        let polling = false
        let pollAgain = false
        let noticeTimer: ReturnType<typeof setTimeout> | null = null
        let fallbackTimer: ReturnType<typeof setTimeout> | null = null
        let previous: Map<string, NormalizedSessionDto> | null = new Map()
        for (const dto of bridge.cachedSessionDtos()) previous.set(dto.id, dto)
        let baselinePending = previous.size === 0

        const pageHidden = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden'
        const poll = async () => {
            if (disposed || pageHidden()) return
            // A notice that came while the list was read may name a change the
            // read was too early for: read once more right after.
            if (polling) {
                pollAgain = true
                return
            }
            polling = true
            try {
                // The rows the page holds may have been read after this
                // subscription was made (the App reads its list on its own):
                // taken just before this reading, they are what it is compared
                // with, so the first change after the page opened is announced
                // and not taken for the list's first sight.
                if (baselinePending) {
                    const held = new Map<string, NormalizedSessionDto>()
                    for (const dto of bridge.cachedSessionDtos()) held.set(dto.id, dto)
                    if (held.size > 0) {
                        previous = held
                        baselinePending = false
                    }
                }
                const result = await bridge.listSessions({
                    limit: 500,
                    archived: 'all',
                    namespace: options.namespace ?? undefined
                })
                if (disposed) return
                const next = new Map<string, NormalizedSessionDto>()
                for (const item of result.sessions) {
                    const dto = bridge.getSessionDto(item.id) ?? item as unknown as NormalizedSessionDto
                    next.set(dto.id, dto)
                }
                if (baselinePending || previous === null) {
                    baselinePending = false
                    previous = next
                    return
                }
                for (const [id, dto] of next) {
                    const before = previous.get(id)
                    if (!before) {
                        emitNet({
                            type: 'session-added',
                            sessionId: id,
                            data: sessionFromDto(bridge, dto, now)
                        } as unknown as SyncEvent)
                    } else if (dtoFingerprint(before) !== dtoFingerprint(dto)) {
                        emitNet({
                            type: 'session-updated',
                            sessionId: id,
                            data: sessionFromDto(bridge, dto, now)
                        } as unknown as SyncEvent)
                    }
                }
                for (const id of previous.keys()) {
                    if (!next.has(id)) {
                        emitNet({ type: 'session-removed', sessionId: id } as unknown as SyncEvent)
                    }
                }
                previous = next
            } catch (error) {
                // Transient: the next notice or tick reads again.
                console.warn('[core-bridge] the session list could not be read', errorMessage(error))
            } finally {
                polling = false
                if (pollAgain && !disposed) {
                    pollAgain = false
                    void poll()
                }
            }
        }

        // Notices come a moment after the change (the hub gathers a turn's
        // end into one) and several in a row say of one moment of work: the
        // first of them sets the time, and those until then ride along.
        const stopNotices = bridge.onSessionsChanged(() => {
            if (disposed || noticeTimer !== null || pageHidden()) return
            noticeTimer = setTimeout(() => {
                noticeTimer = null
                void poll()
            }, noticeDelayMs)
        }, options.namespace)
        cleanups.push(stopNotices)

        // The bots' lists are told the same way: one notice says which bots
        // and which items moved, in the old Web's two events.
        const stopBotNotices = bridge.onBotsChanged((changes) => {
            if (disposed) return
            for (const change of changes) {
                emitNet({ type: 'bots-changed', botId: change.botId } as unknown as SyncEvent)
                emitNet({
                    type: 'bot-items-changed',
                    botId: change.botId,
                    sessionId: change.sessionId ?? undefined,
                    itemId: change.itemIds.length === 1 ? change.itemIds[0] : undefined
                } as unknown as SyncEvent)
            }
        })
        cleanups.push(stopBotNotices)

        const stopMachineNotices = bridge.onMachinesChanged((machines) => {
            if (disposed) return
            for (const m of machines) {
                const machineId = typeof m.machineId === 'string' ? m.machineId : undefined
                emitNet({ type: 'machine-updated', machineId } as unknown as SyncEvent)
            }
        })
        cleanups.push(stopMachineNotices)

        if (pollIntervalMs > 0) {
            const clearFallback = (): void => {
                if (fallbackTimer !== null) {
                    clearTimeout(fallbackTimer)
                    fallbackTimer = null
                }
            }
            const scheduleFallback = (): void => {
                if (disposed || pageHidden() || fallbackTimer !== null) return
                const delay = bridge.sessionsNotices ? fallbackPollIntervalMs : pollIntervalMs
                fallbackTimer = setTimeout(() => {
                    fallbackTimer = null
                    if (disposed || pageHidden()) return
                    void poll()
                    scheduleFallback()
                }, delay)
            }
            const onVisibility = (): void => {
                if (disposed) return
                if (pageHidden()) {
                    clearFallback()
                    return
                }
                // Back on screen: read the list once now and restart the cadence.
                void poll()
                scheduleFallback()
            }
            scheduleFallback()
            if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
                document.addEventListener('visibilitychange', onVisibility)
            }
            cleanups.push(() => {
                clearFallback()
                if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
                    document.removeEventListener('visibilitychange', onVisibility)
                }
            })
        }
        cleanups.push(() => {
            if (noticeTimer !== null) clearTimeout(noticeTimer)
        })

        void bridge.connect().catch(() => {
            if (!disposed) options.onDisconnect?.('transport-error')
        })
    }

    if (heartbeatMs > 0) {
        const timer = setInterval(() => {
            // The core has no hub heartbeat timestamp; do not feed the local
            // clock into HubClock.observe (that poisons server-time claims).
            emitNet({ type: 'heartbeat', data: {} } as unknown as SyncEvent)
        }, heartbeatMs)
        cleanups.push(() => clearInterval(timer))
    }

    // Seed a stream tracker from already-open sessions for tests / late hub share.
    if (scope === 'full' && sessionId) {
        // markOpen is called after openSession resolves; nothing else here.
    }

    return {
        dispose(): void {
            if (disposed) return
            disposed = true
            for (const cleanup of cleanups) {
                try { cleanup() } catch { /* ignore */ }
            }
            cleanups.length = 0
            releaseHub(bridge, shared)
        }
    }
}

/** Type guard used by the client glue/tests: a legacy SyncEvent we produced. */
export function isCoreSyncEvent(value: unknown): value is SyncEvent {
    return isRecord(value) && typeof value.type === 'string'
}

/**
 * Publish a synthetic legacy SyncEvent to the CoreEventHub currently shared by
 * `bridge`'s subscriptions (no-op when none is active). The facade uses this
 * for the `messages-consumed` acknowledgement of a directly dispatched prompt:
 * the Rust hub appends `prompt.consumed` only for queued prompts, while the old
 * Web waits for that event to move its optimistic user row into the timeline.
 */
export function publishBridgeEvent(bridge: BerryCoreBridge, event: SyncEvent): boolean {
    const shared = sharedHubs.get(bridge)
    if (!shared) return false
    shared.hub.publish(event)
    return true
}
