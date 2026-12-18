import { waitBlocks, waitFor, type Wait } from '@berry/protocol/wait'
import type { AgentMessage } from '@/agent/types'
import { DshPluginToolTracker } from './dshPluginTools'
import { readDshLaunchFingerprint } from './dshProfileFingerprint'

export type DshReloadGateOptions = {
    /** Profile directory to fingerprint (default: resolveDshProfileDir()). */
    profileDir?: string
    /** Home-level overlay to fingerprint (default: resolveDshHomePatchPath()). */
    homePatchPath?: string
    /** ACP process spawn directory (default: process.cwd()), not the ACP session directory. */
    cwd?: string
    /** Resolve the effective child environment (including composed --patch arguments). */
    resolveEnv?: () => NodeJS.ProcessEnv
    /** Injectable fingerprint reader for tests. Null means an installation is in progress. */
    readFingerprint?: () => Promise<string | null>
    /** Injectable wait for tests (default: setTimeout). */
    wait?: (ms: number) => Promise<void>
    /** Injectable millisecond clock for the candidate failure backoff. */
    now?: () => number
}

/** How long a changed profile has to hold still before it counts as changed. */
export const PROFILE_SETTLE_MS = 250
export const PROFILE_SETTLE_ROUNDS = 4
const CANDIDATE_FAILURE_BACKOFF_MS = 5_000
const MAX_CANDIDATE_FAILURE_BACKOFF_MS = 60_000
const MAX_REMEMBERED_CANDIDATES = 64

/**
 * Answers one question for the DSH launcher: must the dsh child be replaced
 * before the next message runs?
 *
 * The `dsh --profile acp` child reads its profile once, at startup: live
 * reload is disabled for ACP, so an edited model table or gateway route, a
 * newly installed plugin, a changed lockfile — none of it reaches a running
 * session until the process starts again. Rather than restarting every
 * session the moment a file changes (which interrupted idle sessions, fired
 * per edit instead of per use, and could land under a message the launcher
 * was already holding), the launcher asks this gate right before it
 * dispatches each message, with the batch in hand and inside its own loop:
 *
 *   1. the tracked files' content differs from what they held when the
 *      current child was started, or
 *   2. dsh itself said the child needs a restart — a completed
 *      plugin_manager change whose result is marked "restart-required" (see
 *      DshPluginToolTracker).
 *
 * So a reload only happens for a session that is about to be used, covers
 * every change made since that session's last start, and cannot race the
 * loop: nothing outside the loop restarts the child.
 */
export class DshReloadGate {
    private readonly read: () => Promise<string | null>
    private readonly wait: (ms: number) => Promise<void>
    private readonly now: () => number
    private readonly tools = new DshPluginToolTracker()
    /** A failed candidate waits a `Wait`: source, deadline and what happens then (here: try again). */
    private readonly candidateFailures = new Map<string, { delay: number; wait: Wait }>()
    /** undefined before the first spawn; null for a spawn during a write. */
    private spawnedWith: string | null | undefined
    private restartRequested = false

    constructor(options: DshReloadGateOptions = {}) {
        this.read = options.readFingerprint ?? (() => readDshLaunchFingerprint(options.resolveEnv?.() ?? process.env, options))
        this.wait = options.wait ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms) }))
        this.now = options.now ?? (() => performance.now())
    }

    /**
     * Call right before a dsh child is spawned: what is on disk at this
     * moment is what that child will load. Taken before the spawn rather
     * than after the handshake, so a change that lands while the child is
     * starting still counts as a change.
     */
    capture(): Promise<string | null> {
        return this.read()
    }

    async armBeforeSpawn(): Promise<void> {
        this.spawnedWith = await this.capture()
    }

    /**
     * Call once the newly spawned child is established: whatever the
     * previous child still had in flight must not count as a new change.
     */
    noteSpawned(fingerprint = this.spawnedWith): void {
        this.spawnedWith = fingerprint
        if (typeof fingerprint === 'string') this.clearCandidateFailure(fingerprint)
        this.tools.reset()
        this.restartRequested = false
    }

    /** Feed every agent message from the backend stream; a completed
     * plugin_manager change that dsh marks "restart-required" asks for the
     * child to be replaced before the next message. */
    observeAgentMessage(message: AgentMessage): void {
        if (this.tools.observe(message)) {
            this.restartRequested = true
        }
    }

    /** Remember a candidate that could not start or restore. Other generations
     * may still be attempted immediately. */
    noteCandidateFailure(fingerprint: string): void {
        const previous = this.candidateFailures.get(fingerprint)
        const delay = previous ? Math.min(previous.delay * 2, MAX_CANDIDATE_FAILURE_BACKOFF_MS) : CANDIDATE_FAILURE_BACKOFF_MS
        // Keep the most recently failed generations without growing for the
        // full lifetime of a session that sees many updates.
        this.candidateFailures.delete(fingerprint)
        this.candidateFailures.set(fingerprint, { delay, wait: waitFor('dsh:reload-candidate', delay, this.now(), 'retry') })
        if (this.candidateFailures.size > MAX_REMEMBERED_CANDIDATES) {
            const oldest = this.candidateFailures.keys().next()
            if (!oldest.done) this.candidateFailures.delete(oldest.value)
        }
    }

    /** The catalog can reuse this backoff even when it has no active child. */
    isCandidateCoolingDown(fingerprint: string): boolean {
        const failure = this.candidateFailures.get(fingerprint)
        return failure !== undefined && waitBlocks(failure.wait, this.now())
    }

    /** Clear the backoff after success without changing the running child's baseline. */
    clearCandidateFailure(fingerprint: string): void {
        this.candidateFailures.delete(fingerprint)
    }

    /** Stable generation for an independent caller (e.g. catalog), without
     * requiring a spawned child. The caller applies backoff to its candidate key. */
    async getStableGeneration(read: () => Promise<string | null> = () => this.capture()): Promise<string | null> {
        return this.settleGeneration(await read(), read)
    }

    /** The stable generation to try, or null if the current child should keep serving. */
    async getCandidate(): Promise<string | null> {
        if (this.spawnedWith === undefined) return null
        const current = await this.capture()
        if (current === null || !this.shouldTry(current)) return null
        const stable = await this.settleGeneration(current, () => this.capture())
        return stable !== null && this.shouldTry(stable) ? stable : null
    }

    /** True when the child must be replaced before the next message runs. */
    async needsReload(): Promise<boolean> {
        return await this.getCandidate() !== null
    }

    private async settleGeneration(current: string | null, read: () => Promise<string | null>): Promise<string | null> {
        if (current === null) return null
        // Follow the actual writer locks, plus a stability check for editors,
        // file sync and installers that do not use those locks. Return the
        // exact stable generation: recapturing it could select a partial edit.
        for (let round = 0; round < PROFILE_SETTLE_ROUNDS; round++) {
            await this.wait(PROFILE_SETTLE_MS)
            const again = await read()
            if (again === null || again === current) return again
            current = again
        }
        return null
    }

    private shouldTry(fingerprint: string): boolean {
        return (fingerprint !== this.spawnedWith || this.restartRequested) && !this.isCandidateCoolingDown(fingerprint)
    }
}
