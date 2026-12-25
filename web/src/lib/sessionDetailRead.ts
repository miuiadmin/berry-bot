import type { QueryClient } from '@tanstack/react-query'
import type { Session, SessionPatch } from '@/types/api'
import { promptWaitSaidSince } from '@/lib/promptWait'

// A fetch may begin with no detail cache, or with exactly the value a later
// expiry reaffirms. Observe the wire event, not a change of cache identity.
const keys = ['active', 'activeAt', 'thinking', 'thinkingAt', 'activeTurnStartedAt',
    'backgroundTaskCount', 'backgroundTasks', 'derivedToolWork'] as const
type LivePatch = Partial<Pick<Session, typeof keys[number]>>
type Observer = (patch: LivePatch) => void
const pending = new WeakMap<QueryClient, Map<string, Set<Observer>>>()

export function observeSessionDetail(client: QueryClient, id: string, patch: SessionPatch | Session): void {
    pending.get(client)?.get(id)?.forEach(observe => observe(patch))
}

/**
 * A read of a session's detail, corrected by whatever the stream said of the session while it was on the wire.
 *
 * The live patches a read can miss are applied by `readSessionWithLivePatches`. One thing more is said only on the
 * stream and has no patch: what the session's waiting prompts are waiting for (`prompt-wait-changed`). There is no
 * detail cached to write it to while the first read of a session is out, so without this a read that began before
 * the turn ended would land saying the prompt still waits for it — and nothing would correct it until the next change.
 */
export async function readSessionWithLiveUpdates<T extends { session: Session }>(client: QueryClient, id: string, read: () => Promise<T>): Promise<T> {
    const startedAt = Date.now()
    const result = await readSessionWithLivePatches(client, id, read)
    const said = promptWaitSaidSince(id, startedAt)
    return said === undefined ? result : { ...result, session: { ...result.session, promptWait: said } }
}

async function readSessionWithLivePatches<T extends { session: Session }>(client: QueryClient, id: string, read: () => Promise<T>): Promise<T> {
    const sessions = pending.get(client) ?? new Map<string, Set<Observer>>()
    pending.set(client, sessions)
    const observers = sessions.get(id) ?? new Set<Observer>()
    sessions.set(id, observers)
    // Bounded to one observation per field, even across a very slow request.
    const seen = new Map<typeof keys[number], { at?: number; fields: LivePatch }>()
    const observe: Observer = patch => {
        for (const key of keys) {
            const value = patch[key]
            if (value === undefined) continue
            const at = patch.activeAt
            const previous = seen.get(key)?.at
            if (at !== undefined && previous !== undefined && at < previous) continue
            seen.set(key, { at, fields: { [key]: value } })
        }
    }
    observers.add(observe)
    try {
        let result = await read()
        const live = seen.get('active')
        // Expiry and its preceding keepalive deliberately share the Hub clock.
        // Refetch *after* seeing both contradictory observations; the answer no
        // longer depends on which stream was delayed. Bound this to one retry.
        const unclockedConflict = [...seen].some(([key, observation]) => observation.at === undefined
            && observation.fields[key] !== result.session[key])
        if (unclockedConflict || (live && live.at === result.session.activeAt && live.fields.active !== result.session.active)) {
            seen.clear()
            result = await read()
        }
        if (!seen.size) return result
        const session = { ...result.session }
        const repeated = seen.get('active')
        // If the exact tie recurs during verification, retain a confirmed stop
        // over an indistinguishable replayed keepalive until a fresh connect.
        if (!session.active && repeated?.at === session.activeAt && repeated?.fields.active === true) return result
        for (const { at, fields } of seen.values()) {
            // Contradictory unclocked observations already triggered verification.
            // A replay during that verification cannot outrank its snapshot.
            if (at !== undefined && at >= result.session.activeAt) Object.assign(session, fields)
        }
        // A queued-turn or tool update may carry no presence clock. It cannot
        // reopen a turn after expiry; only an observed reconnect can do that.
        if (!session.active && !result.session.active) {
            return { ...result, session: { ...result.session, activeAt: session.activeAt } }
        }
        if (!session.active) {
            session.thinking = false
            session.activeTurnStartedAt = null
            session.backgroundTaskCount = 0
            session.backgroundTasks = []
            session.derivedToolWork = false
        }
        return { ...result, session }
    } finally {
        observers.delete(observe)
        if (!observers.size) sessions.delete(id)
    }
}
