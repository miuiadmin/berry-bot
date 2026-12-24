import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ttlExpired, ttlUntil } from '@berry/protocol/wait'
import { z } from 'zod'
import { logger } from '@/ui/logger'

/**
 * The flavors whose launcher writes `written` before every byte it sends the agent (see `DispatchJournal`). A flavor
 * belongs here only once that is true of every path that hands a prompt over — a turn, a steer into a running turn, the
 * legacy transport of the same agent — because for these the absence of a `written` record is taken as a fact: the
 * prompt never left the process.
 *
 * - `dsh` since 2026-12-24: one send point, fenced by a reservation, and a prompt whose record cannot be written is
 *   handed back to the hub unsent.
 * - `copilot`, `kimi`, `grok`, `berry`, `zcode`, `hermes` since 2026-12-24: each has one send point, the turn, and it
 *   writes first or does not send (`PromptDelivery.shouldSend`). None takes a steer. Grok's `/auto` and
 *   `/always-approve off` are how its mode is set — the launcher's own commands, with no row of anyone's to account for.
 * - `cursor`, `agy`, `opencode`, `pi` since 2026-12-24: every send point writes first. A steer whose record cannot be
 *   written is not started and stays queued; a turn the hub has already counted as delivered goes out anyway, with its
 *   records removed rather than left saying "received, never written down" (`ApiSessionClient.notePromptWritten`).
 *
 * - `claude` since 2026-12-24: a prompt is written down as it is handed to the run, under the id it is sent with —
 *   Claude Code keeps that id as the `uuid` of its own entry for the prompt — and acknowledged when the agent echoes
 *   it back rather than as it leaves the queue. A slash command is written down the same way: Claude Code logs it as
 *   XML, not as the text sent, but under that same id. Only a command the launcher handles by its outcome (`/compact`,
 *   `/clear`, `/plan`) is not written down, and is sent again after a crash.
 * - `codex` since 2026-12-24: written down as the turn is started, and acknowledged once the thread's rollout holds
 *   the prompt — a moment after the app-server answers that it started the turn, and before it asks the model. A turn
 *   that could not be started on an app-server that is gone is settled from the same rollout.
 */
export const WRITE_AHEAD_FLAVORS: ReadonlySet<string> = new Set([
    'dsh', 'cursor', 'agy', 'opencode', 'pi', 'claude', 'codex',
    'copilot', 'kimi', 'grok', 'berry', 'zcode', 'hermes',
])

/**
 * How long a record is worth reading back. It exists for the process that comes after a crash, which comes soon; one
 * that is read hours later is dropped, and the prompt answered `unknown` — never guessed at from a stale record.
 */
export const DISPATCH_RECORD_TTL_MS = 60 * 60_000
/** How many prompts one process keeps records for. Over it, a receipt is not written down (the answer later is `unknown`). */
const DISPATCH_RECORD_CAPACITY = 5_000

const recordSchema = z.object({
    id: z.string().min(1),
    hop: z.enum(['received', 'written']),
    /** Of what actually went to the agent, when it was known at the write. Never the text itself. */
    digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    /**
     * The same prompt in the other forms its text takes on the way to the agent — Codex splits a prompt that names
     * files into pieces, and keeps them as pieces. A prompt is found in the agent's own record by any one of them.
     */
    digests: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(8).optional(),
    /**
     * An id the launcher chose for the prompt and the agent writes down with it (Claude's per-prompt `uuid`, Codex's
     * `clientUserMessageId`): what lets the agent's own record be read back for this prompt exactly, not by its text.
     */
    nativeId: z.string().min(1).max(400).optional(),
    /**
     * The agent's own session the prompt was written into, when that was known at the write. It names the record to
     * read back for this prompt, and nothing else may stand in for it: a prompt missing from the record of the very
     * session it was sent to never reached the agent, where a prompt missing from some other session's record only
     * says that the right record has not been found.
     */
    session: z.string().min(1).max(400).optional(),
    /**
     * The agent may keep this prompt under another text than the one sent — Pi writes a command (`/skill:…`, a prompt
     * template) as what it expanded it into. Then "not on the agent's record by its text" says nothing, and such a prompt
     * is never called `absent` on that alone (`deliveryEvidence.ts`).
     */
    rewritten: z.literal(true).optional(),
    /** When the record was made — for `written`, the moment before its bytes went out. */
    at: z.number(),
}).strict()
export type DispatchRecord = z.infer<typeof recordSchema>
export type DispatchHop = DispatchRecord['hop']

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')

/** A digest of what the agent was sent: what lets a later process look for it in the agent's own record. */
export function dispatchDigest(text: string): string {
    return sha256(text)
}

/**
 * What became of a prompt on its way from this process into the agent, written down *before* the fact it records can
 * happen — so that the process that comes after a crash can answer for it.
 *
 * Two records, each one small file named for the prompt's id: `received` when the prompt enters this process's queue,
 * and `written` immediately before its bytes go to the agent. A process that starts after a crash reads them back and
 * knows what it could not know from memory:
 *
 * - `received` and never `written` — it never reached the agent. That is `absent`, proved, and the hub sends it again.
 * - `written` with no consumption recorded — the agent may have taken it. The agent's own record decides
 *   (`deliveryEvidence.ts`): the prompt is on it, or the record is one that is written before any work begins and the
 *   prompt is not on it. Only when it cannot be read is that `unknown`.
 *
 * Until 2026-12-24 all of this was in memory, so a restarted process answered `unknown` for every prompt older than
 * itself, and the hub — with nothing else to go on — settled each as `lost` and left it to a person to decide.
 *
 * The absence of a record proves nothing on its own: a process that predates the journal writes none, and so does a
 * build that was rolled back to. Only the presence of `received` without `written` is taken as proof, and only by a
 * launcher listed in `WRITE_AHEAD_FLAVORS`.
 *
 * Same shape and the same place as `ConsumptionJournal` (one 0600 file per id, written to a temporary file and renamed
 * into place, so a crash leaves either the whole record or none): the directory is named for the session, never for a
 * prompt, and holds no text.
 */
export class DispatchJournal {
    private readonly records = new Map<string, DispatchRecord>()
    /** The prompts whose records were read back from disk rather than made by this process. */
    private readonly inherited = new Set<string>()
    private readonly directory: string
    private readonly now: () => number

    constructor(home: string, origin: string, namespace: string, session: string, created: number, now: () => number = Date.now) {
        this.directory = join(home, 'pending-dispatch', sha256(JSON.stringify([origin, namespace, session, created])))
        this.now = now
    }

    /** Read back what an earlier process of this session wrote down. */
    get size(): number {
        return this.records.size
    }

    /** What is written down for a prompt, if anything. */
    get(id: string): DispatchRecord | undefined {
        return this.records.get(id)
    }

    /**
     * Read what an earlier process of this session left, and answer `this`. A record that has expired, or that cannot
     * be read as what it says it is, is dropped rather than believed: without a record the answer is `unknown`, which
     * is the safe way to be wrong. Nothing here may stop the session from starting — not a directory that cannot be
     * read, not one that is not a directory.
     */
    restore(): this {
        let files: string[]
        try {
            files = readdirSync(this.directory)
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                logger.debug('[API] dispatch records could not be read', { reason: error instanceof Error ? error.message : String(error) })
            }
            return this
        }
        for (const name of files) {
            if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
            const path = join(this.directory, name)
            try {
                const parsed = recordSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
                if (name !== `${sha256(parsed.id)}.json`) throw new Error('dispatch record identity mismatch')
                if (ttlExpired(ttlUntil('dispatch-record', DISPATCH_RECORD_TTL_MS, parsed.at), this.now())) {
                    throw new Error('dispatch record expired')
                }
                this.records.set(parsed.id, parsed)
                this.inherited.add(parsed.id)
            } catch (error) {
                logger.debug('[API] a dispatch record was dropped, not believed', { reason: error instanceof Error ? error.message : String(error) })
                rmSync(path, { force: true })
            }
        }
        return this
    }

    /**
     * The prompt entered this process's queue. Written down on a best effort: a record that fails to be made only
     * costs a later `absent` (the answer is then `unknown`), and must never hold a prompt up.
     */
    received(id: string): void {
        const existing = this.records.get(id)
        if (existing?.hop === 'received') return
        if (!existing && this.records.size >= DISPATCH_RECORD_CAPACITY) return
        // A `written` record gives way: the prompt is back in a queue of this process, which has not written it —
        // whatever an earlier process (or an earlier attempt of this one) was about to do with it.
        if (this.put({ id, hop: 'received', at: this.now() }, false)) this.inherited.delete(id)
    }

    /**
     * The prompt's bytes are about to go to the agent. Returns false when the record could not be made durable — the
     * caller must then not send: a send nothing was written down about is a send no later process can account for.
     */
    written(id: string, detail?: { digest?: string; digests?: readonly string[]; nativeId?: string; session?: string; rewritten?: boolean }): boolean {
        const { digest, nativeId, session } = detail ?? {}
        // Only the forms other than the first, and only whole ones.
        const digests = [...new Set(detail?.digests ?? [])].filter((value) => /^[a-f0-9]{64}$/.test(value) && value !== digest).slice(0, 8)
        const made = this.put(
            {
                id, hop: 'written', at: this.now(), ...(digest ? { digest } : {}),
                ...(digests.length > 0 ? { digests } : {}),
                ...(nativeId ? { nativeId } : {}), ...(session ? { session } : {}),
                ...(detail?.rewritten === true ? { rewritten: true as const } : {}),
            },
            true
        )
        if (made) this.inherited.delete(id)
        return made
    }

    /**
     * An earlier process of this session wrote this prompt down as about to go out, and this process has not touched
     * it since. That is the one case in which a prompt arriving from the hub is not simply a delivery: the agent may
     * already hold it, and the launcher's own record decides before anything is run (`ApiSessionClient`).
     */
    writtenByEarlierProcess(id: string): boolean {
        return this.inherited.has(id) && this.records.get(id)?.hop === 'written'
    }

    /**
     * Give prompts already written down as about to go out the id the agent will know them by — the launcher chose it
     * after the record was made and before the bytes went out. An id the agent writes down with the prompt finds it
     * again whatever became of its text.
     */
    noteNativeId(localIds: readonly string[], nativeId: string): void {
        for (const localId of localIds) {
            const record = this.records.get(localId)
            if (!record || record.hop !== 'written') continue
            this.put({ ...record, nativeId }, false)
        }
    }

    /**
     * Give prompts already written down as about to go out the agent session they went into, when the launcher could
     * not name it before the send: a session the agent creates with its first prompt says which it is only after that
     * prompt has gone out. A record that names no session can never prove a prompt absent (`deliveryEvidence.ts`).
     */
    noteSession(localIds: readonly string[], session: string): void {
        for (const localId of localIds) {
            const record = this.records.get(localId)
            if (!record || record.hop !== 'written' || record.session !== undefined) continue
            this.put({ ...record, session }, false)
        }
    }

    /**
     * Give prompts already written down as about to go out a text the agent kept them under (`rewritten`): the launcher
     * saw the agent write the prompt into its session, as something other than what it sent. A record that holds every
     * form finds the prompt again whatever became of its text.
     */
    noteForm(localIds: readonly string[], digest: string): void {
        if (!/^[a-f0-9]{64}$/.test(digest)) return
        for (const localId of localIds) {
            const record = this.records.get(localId)
            if (!record || record.hop !== 'written' || record.digest === digest) continue
            if (record.digests?.includes(digest)) continue
            this.put({ ...record, digests: [...(record.digests ?? []), digest].slice(0, 8) }, false)
        }
    }

    /** Whether the record proves the prompt never left this process for the agent. */
    provesNeverWritten(id: string): boolean {
        return this.records.get(id)?.hop === 'received'
    }

    /** The prompt is settled — the hub acknowledged its consumption, or this process let it go — so nothing is left to prove. */
    forget(ids: readonly string[]): void {
        for (const id of ids) {
            this.inherited.delete(id)
            if (!this.records.delete(id)) continue
            try {
                rmSync(join(this.directory, `${sha256(id)}.json`), { force: true })
            } catch (error) {
                logger.debug('[API] a dispatch record could not be removed', { reason: error instanceof Error ? error.message : String(error) })
            }
        }
    }

    private put(next: DispatchRecord, mustDurable: boolean): boolean {
        try {
            mkdirSync(this.directory, { recursive: true, mode: 0o700 })
            const target = join(this.directory, `${sha256(next.id)}.json`)
            const temp = `${target}.${randomUUID()}`
            try {
                writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true })
                renameSync(temp, target)
            } finally {
                rmSync(temp, { force: true })
            }
            this.records.set(next.id, next)
            return true
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            if (mustDurable) logger.warn('[API] a prompt could not be written down before sending; it is not sent', { reason })
            else logger.debug('[API] a prompt receipt could not be written down', { reason })
            return false
        }
    }
}
