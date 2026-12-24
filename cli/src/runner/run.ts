import fs from 'fs/promises';
import { isLaunchdKeepAliveProcess, waitForLaunchdOwnerExit } from './launchdStandby';
import { migrateLegacyHomeIfSafe } from '@/runtime/compatibility';
import { randomUUID } from 'node:crypto';
import { bindRunnerInstallation, checkRunnerStartup, markRunnerStopped, runnerManuallyStopped, withServiceLock } from './installation';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'os';

import { ApiClient } from '@/api/api';
import {
    HubEntryManager,
    activeHubEntryFilePath,
    normalizeHubEntryUrl,
    resolveFailoverThreshold,
    setSharedHubEntryManager,
} from '@/api/hubEntryManager';
import { TrackedSession } from './types';
import { RunnerState, Metadata } from '@/api/types';
import { SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/rpcTypes';
import { logger } from '@/ui/logger'
import { adoptInheritedStdio, describeAdoption, enforceSinkCap } from '@/ui/stdioCap';
import { authAndSetupMachineIfNeeded } from '@/ui/auth';
import { configuration } from '@/configuration';
import packageJson from '../../package.json';
import { getEnvironmentInfo } from '@/ui/doctor';
import { spawnHappyCLI } from '@/utils/spawnHappyCLI';
import { isBunCompiled } from '@/projectPath';
import { describeChildFatalContext } from './childFatalDiagnostics';
import { clearRunnerHeartbeat, ensureWatchdogInstalled, touchRunnerHeartbeat } from './watchdog';
import { writeRunnerState, RunnerLocallyPersistedState, readRunnerState, acquireRunnerLock, releaseRunnerLock } from '@/persistence';
import { getCliArgs } from '@/utils/cliArgs';
import { getProcessStartMarker, getSystemBootId, getProcessThreadGroupId, normalizeBootId, isProcessAlive, isWindows, killProcess, killProcessByChildProcess, killProcessTreeByPid } from '@/utils/process';
import { findStopSessionOrphanTargets, listWindowsProcessesWithCommandLine, reapRunnerSpawnedOrphans } from '@/runner/orphanReap';
import { reapOrphanedCodexRuntimeServers, recoverStuckSharedRuntime } from '@/runner/codexRuntimeOrphans';
import { decideUntrackedRunnerWebhook } from '@/runner/lateRunnerWebhook';
import { cleanupFailedStartupAfterExit, sessionStartupTimeout, waitForRecoverableStartup } from './sessionStartup';
import { ChildExitNoticeJournal } from './childExitNoticeJournal';
import { buildChildExitNotices, type ChildExitNotice } from './childExitNotice';
import {
    decideKeepWrapperArchive,
    decideRawPidStop,
    detachSharedRootFromWrapper,
    keepWrapperForSharedSiblings,
    pidHasActiveSharedRoots,
    sessionRegistryBindingState,
    sessionRuntimeHasActiveSiblings,
    trackedSharedWrapperPidsWithSiblings,
    wrapperHasActiveSiblingRoots,
} from '@/runner/sharedSessionStop';
import { PERMISSION_MODES } from '@berry/protocol/modes';
import { RUNNER_CAPABILITIES } from '@berry/protocol';
import { monotonicTimeMs, withRetry } from '@/utils/time';
import { isRetryableConnectionError } from '@/utils/errorUtils';

import { cleanupRunnerState, getInstalledCliMtimeMs, isRunnerRunningCurrentlyInstalledHappyVersion, waitForRunnerHandoff } from './controlClient';
import { startRunnerControlServer } from './controlServer';
import { createHandoffIntent, DEFAULT_HANDOFF_IDLE_POLL_MS, type HandoffIntentTrigger } from './handoffIntent';
import { createWorktree, removeWorktree, type WorktreeInfo } from './worktree';
import { validateWorkspaceDirectory } from './validateWorkspaceDirectory';
import { join } from 'path';
import { buildMachineMetadata } from '@/agent/sessionFactory';
import { resolveWorkspaceRoots } from '@/utils/workspaceRoot';
import { hashRunnerCliApiToken, hashRunnerExtraHeaders } from './runnerIdentity';
import { readRuntimes, runtimeMayBeAlive, runtimeAuthHash } from '@/codex/shared/registry';
import { readWindowsProcessTable } from '@/utils/windowsProcessStop';
import { coalesceStopRequests } from './stopSessionRequests';
import { scheduleCursorModelsPrewarm } from '@/modules/common/cursorModelsPrewarm';
import { isLinkedGitWorktree } from '@/utils/isLinkedGitWorktree';
import { agentUnavailableMessage, getAgentAvailability } from '@/agent/agentAvailability';
import { copyCodexConfigFile, resolveCodexHome } from '@/codex/utils/codexHome';
import { BERRY_HUB_ENTRY_ENV } from '@/agentModelConfig/sessionLaunch';
import { handLaunchPlanToWrapper, hubEntriesForSession, launchPlanMark, launchPlanStdio, waitForLaunchHandovers } from '@/agentModelConfig/launchHandover';
import { BERRY_HUB_ENTRIES_ENV } from '@/agentModelConfig/launchResolution';

const SHUTDOWN_FALLBACK_MS = 1_000

/**
 * Build hub-entry environment overrides for a newly spawned session child so it
 * immediately connects to the runner's currently active hub entry while keeping
 * the full fallback ring intact for future failover / primary failback.
 */
export function buildSpawnHubEntryEnv(
  activeHubEntry: string | undefined,
  hubEntryManager?: HubEntryManager | null,
  baseEnv: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const env: Record<string, string> = {};
  const resolvedActive = activeHubEntry
    ? normalizeHubEntryUrl(activeHubEntry)
    : hubEntryManager?.getActiveBaseUrl();
  if (resolvedActive) {
    env[BERRY_HUB_ENTRY_ENV] = resolvedActive;
  }
  const fallbacks = hubEntryManager?.getFallbackUrls() ?? [];
  if (fallbacks.length > 0) {
    env.BERRY_API_FALLBACK_URLS = fallbacks.join(',');
  } else if (typeof baseEnv.BERRY_API_FALLBACK_URLS === 'string' && baseEnv.BERRY_API_FALLBACK_URLS.trim()) {
    env.BERRY_API_FALLBACK_URLS = baseEnv.BERRY_API_FALLBACK_URLS;
  }
  return env;
}

/**
 * Strip secret material (`token` and model-catalog `launch` keys) from spawn
 * options before writing them to the runner debug log. Pure for unit testing.
 */
export function redactSpawnOptionsForLog(options: SpawnSessionOptions): Record<string, unknown> {
  const redacted: Record<string, unknown> = { ...options };
  if (options.token !== undefined) {
    redacted.token = '[redacted]';
  }
  if (options.launch !== undefined) {
    redacted.launch = {
      catalogRevision: options.launch.catalogRevision,
      ...(options.launch.claude
        ? { claude: { sourceId: options.launch.claude.sourceId, env: '[redacted]' } }
        : {}),
      ...(options.launch.dsh
        ? { dsh: { routesCount: options.launch.dsh.routes.length } }
        : {}),
      // The session's token for the hub's entry is in the plan of this build: it is not logged either.
      ...('relay' in options.launch && options.launch.relay
        ? { relay: { sources: options.launch.relay.sources.length } }
        : {})
    };
  }
  return redacted;
}

/**
 * Deduplicates a preallocated Berry Bot-row spawn only while its child is alive.
 * A lost acknowledgement can retry safely, but a later resume after that
 * child exits must be allowed to start a new child for the same Berry Bot row.
 */
export type SpawnDeduplicator = ((options: SpawnSessionOptions) => Promise<SpawnSessionResult>) & {
  recoverChild: (existingSessionId: string, result: SpawnSessionResult) => void
  markChildAlive: (existingSessionId: string) => void
  markChildStopping: (existingSessionId: string) => void
  onChildExited: (existingSessionId: string) => void
  isChildStopping: (existingSessionId: string) => boolean
}

export function createSpawnDeduplicator(
  spawnOnce: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>
): SpawnDeduplicator {
  const completedOrInFlight = new Map<string, Promise<SpawnSessionResult>>();
  const childState = new Map<string, 'alive' | 'stopping'>();

  const dedupe = async (options: SpawnSessionOptions): Promise<SpawnSessionResult> => {
    const key = options.existingSessionId ?? options.reservedSessionId;
    if (!key) {
      return await spawnOnce(options);
    }
    const existing = completedOrInFlight.get(key);
    if (existing) {
      return await existing;
    }

    const task = spawnOnce(options);
    completedOrInFlight.set(key, task);
    task.then((result) => {
      // A failure before a PID exists can retry immediately. Once startRunner
      // has registered a child PID, keep its result until exit/stale detection
      // confirms that the child is gone.
      if (result.type !== 'success' && !childState.has(key) && completedOrInFlight.get(key) === task) {
        completedOrInFlight.delete(key);
      }
    }, () => {
      if (!childState.has(key) && completedOrInFlight.get(key) === task) {
        completedOrInFlight.delete(key);
      }
    });
    return await task;
  };
  dedupe.recoverChild = (existingSessionId: string, result: SpawnSessionResult) => {
    childState.set(existingSessionId, 'alive');
    completedOrInFlight.set(existingSessionId, Promise.resolve(result));
  };
  dedupe.markChildAlive = (existingSessionId: string) => {
    childState.set(existingSessionId, 'alive');
  };
  dedupe.markChildStopping = (existingSessionId: string) => {
    if (childState.has(existingSessionId)) {
      childState.set(existingSessionId, 'stopping');
    }
  };
  dedupe.onChildExited = (existingSessionId: string) => {
    childState.delete(existingSessionId);
    completedOrInFlight.delete(existingSessionId);
  };
  dedupe.isChildStopping = (existingSessionId: string) => {
    return childState.get(existingSessionId) === 'stopping';
  };
  return dedupe;
}

export function classifyRecoveredProcessGeneration(
  processAlive: boolean,
  currentMarker: string | null,
  persistedMarker: string,
  evidence?: { pid: number; threadGroupId: number | null; currentBootId: string | null; persistedBootId?: string }
): 'verified' | 'quarantined' | 'exited' {
  if (!processAlive) return 'exited';
  if (evidence?.persistedBootId && evidence.currentBootId && evidence.persistedBootId !== evidence.currentBootId) return 'exited';
  // A runner child is a process leader. kill(pid, 0) also succeeds for Linux
  // thread IDs, while ps -p does not report their start time.
  if (evidence?.threadGroupId != null && evidence.threadGroupId !== evidence.pid) return 'exited';
  if (currentMarker === null) return 'quarantined';
  return currentMarker === persistedMarker ? 'verified' : 'exited';
}

export function probeRecoveredProcessGeneration(
  pid: number,
  record: { processStartMarker: string; bootId?: string },
  currentMarker?: string | null,
  knownAlive = false
): 'verified' | 'quarantined' | 'exited' {
  // A successful process-table lookup already establishes liveness. Avoid a
  // synchronous per-PID tasklist call that blocks the socket event loop.
  if (!knownAlive && !isProcessAlive(pid)) return 'exited';
  const evidence = {
    pid,
    threadGroupId: getProcessThreadGroupId(pid),
    currentBootId: getSystemBootId(),
    persistedBootId: record.bootId,
  };
  if (classifyRecoveredProcessGeneration(true, null, record.processStartMarker, evidence) === 'exited') return 'exited';
  return classifyRecoveredProcessGeneration(true, currentMarker !== undefined ? currentMarker : getProcessStartMarker(pid), record.processStartMarker, evidence);
}

/** One line of `resume-processes.json`, as far as sorting the lines needs to see them. */
export type ProcessOfRecord = {
  requestedSessionId: string;
  confirmedSessionId?: string;
  pid: number;
  processStartMarker?: string;
};

/** What a runner starting finds of the processes the last one left on record. */
export type ProcessesFoundAtStart<Record extends ProcessOfRecord> = {
  /** The process of record, and provably the one it says it is: a session may be handed to it again. */
  verified: Record[];
  /**
   * Gone, and nobody watched it go — the runner that would have was gone first. Each is told to the hub once there is
   * a line to say it on, by the generation the hub knows that process by; until then the hub shows the session as
   * running, and whatever prompts it had unsettled wait for a process that is not coming.
   */
  gone: ChildExitNotice[];
  /** Sessions whose process is gone and whose pid no process has now: a fact a later start can stand on. */
  goneForGood: string[];
  /** Alive, but not provably the process of record: kept on record, and handed nothing. */
  unproven: Record[];
};

export function sortProcessesFoundAtStart<Record extends ProcessOfRecord>(
  records: Iterable<Record>,
  probe: (pid: number, record: Record) => ReturnType<typeof probeRecoveredProcessGeneration>,
  isAlive: (pid: number) => boolean,
  now = Date.now()
): ProcessesFoundAtStart<Record> {
  const found: ProcessesFoundAtStart<Record> = { verified: [], gone: [], goneForGood: [], unproven: [] };
  for (const record of records) {
    const generation = probe(record.pid, record);
    if (generation === 'verified') {
      found.verified.push(record);
    } else if (generation === 'exited') {
      // Not alive, or alive as something else (the pid was reused): either way the process of record is gone.
      found.gone.push({
        sid: record.confirmedSessionId ?? record.requestedSessionId,
        pid: record.pid,
        processStartMarker: record.processStartMarker,
        exitKind: 'unexpected_exit',
        time: now,
      });
      if (!isAlive(record.pid)) {
        found.goneForGood.push(record.requestedSessionId);
        if (record.confirmedSessionId) found.goneForGood.push(record.confirmedSessionId);
      }
    } else {
      found.unproven.push(record);
    }
  }
  return found;
}

export function releaseRecoveredSpawnDedupe(
  pid: number,
  existingSessionIdByChildPid: Map<number, string>,
  spawnSession: SpawnDeduplicator
): void {
  const existingSessionId = existingSessionIdByChildPid.get(pid);
  if (!existingSessionId) return;
  spawnSession.onChildExited(existingSessionId);
  existingSessionIdByChildPid.delete(pid);
}

export type AliveSessionSources = {
  /** PID -> runner-tracked session (primary id plus shared concurrent sessions). */
  trackedByPid: Map<number, TrackedSession>;
  /** PID -> Berry Bot row id this child generation was spawned for. */
  sessionIdByChildPid: Map<number, string>;
  /** PID -> webhook-confirmed Berry Bot session id. */
  confirmedSessionIdByPid: Map<number, string>;
  /** PID -> active shared-runtime sibling session ids recovered from durable registry. */
  sharedSessionsByPid?: Map<number, ReadonlySet<string>>;
  isChildStopping: (sessionId: string) => boolean;
  /** OS-level liveness check; injectable for tests. */
  isProcessAlive?: (pid: number) => boolean;
};

/**
 * Session ids whose agent processes the runner can currently vouch for.
 * Unioned across the three PID maps (a session moves between them as it
 * starts up: requested -> spawn-acked -> webhook-confirmed), re-verified
 * against the OS so a stale map entry never vouches for a dead PID, and
 * filtered for sessions being stopped. Carried on the machine heartbeat so
 * the hub can keep such sessions online while their own socket is down.
 */
export function collectAliveSessionIds(sources: AliveSessionSources): string[] {
  const isAlive = sources.isProcessAlive ?? isProcessAlive;
  const ids = new Set<string>();
  const add = (sessionId: string | undefined): void => {
    if (!sessionId || sources.isChildStopping(sessionId)) return;
    ids.add(sessionId);
  };
  for (const [pid, session] of sources.trackedByPid) {
    if (!isAlive(pid)) continue;
    add(session.happySessionId);
    for (const id of Object.keys(session.sharedSessions ?? {})) add(id);
  }
  for (const [pid, id] of sources.sessionIdByChildPid) {
    if (isAlive(pid)) add(id);
  }
  for (const [pid, id] of sources.confirmedSessionIdByPid) {
    if (isAlive(pid)) add(id);
  }
  if (sources.sharedSessionsByPid) {
    for (const [pid, sharedIds] of sources.sharedSessionsByPid) {
      if (!isAlive(pid)) continue;
      for (const id of sharedIds) add(id);
    }
  }
  return Array.from(ids);
}

export async function startRunner(options: { workspaceRoots?: string[] } = {}): Promise<void> {
  // We don't have cleanup function at the time of server construction
  // Control flow is:
  // 1. Create promise that will resolve when shutdown is requested
  // 2. Setup signal handlers to resolve this promise with the source of the shutdown
  // 3. Once our setup is complete - if all goes well - we await this promise
  // 4. When it resolves we can cleanup and exit
  //
  // In case the setup malfunctions - our signal handlers will not properly
  // shut down. We will force exit the process with code 1.
  let requestShutdown: (source: 'berry-bot-app' | 'berry-bot-cli' | 'os-signal' | 'exception' | 'restart' | 'upgrade', errorMessage?: string) => void;
  /**
   * The fallback armed by the latest shutdown request: a forced exit with
   * code 1 a second on, for a start that malfunctions before the cleanup can
   * run at all. It is taken down once the cleanup has run to its end
   * (`cleanupAndShutdown`): what is left to do there — waiting for plans
   * still going into wrappers' pipes — may take a few seconds, and a clean
   * stop must not be cut off by it, nor end as exit code 1.
   */
  let shutdownFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  /** Whether the cleanup has begun: the fallback's line says which it found — a start that never got that far, or a cleanup still waiting. */
  let cleanupStarted = false;
  let resolvesWhenShutdownRequested = new Promise<({ source: 'berry-bot-app' | 'berry-bot-cli' | 'os-signal' | 'exception' | 'restart' | 'upgrade', errorMessage?: string })>((resolve) => {
    requestShutdown = (source, errorMessage) => {
      if (source === 'berry-bot-cli' || source === 'berry-bot-app') markRunnerStopped();
      logger.debug(`[RUNNER RUN] Requesting shutdown (source: ${source}, errorMessage: ${errorMessage})`);

      // Fallback - in case startup malfunctions - we will force exit the process with code 1
      // (one for the latest request: an earlier request's would fire the same way, only sooner).
      if (shutdownFallbackTimer !== null) clearTimeout(shutdownFallbackTimer);
      shutdownFallbackTimer = setTimeout(async () => {
        shutdownFallbackTimer = null;
        logger.debug(cleanupStarted
          ? '[RUNNER RUN] The cleanup has not finished one second after the shutdown was asked for — a step is still waiting, as it does when the hub cannot be reached; forcing exit with code 1'
          : '[RUNNER RUN] Startup malfunctioned, forcing exit with code 1');

        // Give time for logs to be flushed
        await new Promise(resolve => setTimeout(resolve, 100))

        process.exit(1);
      },SHUTDOWN_FALLBACK_MS);

      // Start graceful shutdown
      resolve({ source, errorMessage });
    };
  });

  // Setup signal handlers
  process.on('SIGINT', () => {
    logger.debug('[RUNNER RUN] Received SIGINT');
    requestShutdown('os-signal');
  });

  process.on('SIGTERM', () => {
    logger.debug('[RUNNER RUN] Received SIGTERM');
    requestShutdown('os-signal');
  });

  if (isWindows()) {
    process.on('SIGBREAK', () => {
      logger.debug('[RUNNER RUN] Received SIGBREAK');
      requestShutdown('os-signal');
    });
  }

  process.on('uncaughtException', (error) => {
    logger.debug('[RUNNER RUN] FATAL: Uncaught exception', error);
    logger.debug(`[RUNNER RUN] Stack trace: ${error.stack}`);
    requestShutdown('exception', error.message);
  });

  process.on('unhandledRejection', (reason, promise) => {
    logger.debug('[RUNNER RUN] FATAL: Unhandled promise rejection', reason);
    logger.debug(`[RUNNER RUN] Rejected promise:`, promise);
    const error = reason instanceof Error ? reason : new Error(`Unhandled promise rejection: ${reason}`);
    logger.debug(`[RUNNER RUN] Stack trace: ${error.stack}`);
    requestShutdown('exception', error.message);
  });

  process.on('exit', (code) => {
    logger.debug(`[RUNNER RUN] Process exiting with code: ${code}`);
  });

  process.on('beforeExit', (code) => {
    logger.debug(`[RUNNER RUN] Process about to exit with code: ${code}`);
  });

  logger.debug('[RUNNER RUN] Starting runner process...');
  logger.debugLargeJson('[RUNNER RUN] Environment', getEnvironmentInfo());

  // Detect authorized handoff from a parent runner doing the
  // mtime-drift self-restart (see heartbeat block below). The parent sets
  // BERRY_RUNNER_HANDOFF_FROM_PID=<parent_pid> on the spawned child's env;
  // if it matches the live state pid, we are the explicit replacement and
  // must NOT trigger `stopRunner()` (parent will voluntarily release the
  // lock and exit once it sees our pid in state).
  //
  // Codex review #814 [Major] on run.ts:892 -- previously the child
  // unconditionally called `stopRunner()` before acquiring the lock or
  // writing its own state. `/stop` resolved the parent's shutdown,
  // deleted runner.state.json, and released the lock BEFORE the child
  // had committed itself; if the child then failed (lock contention,
  // auth error, anything between stopRunner and writeRunnerState), the
  // machine went offline with no runner at all.
  //
  // New protocol:
  //   - Parent: spawn child with BERRY_RUNNER_HANDOFF_FROM_PID env, then
  //     release lock, then wait for state.pid to change to a different
  //     live pid. On wait-timeout the parent re-acquires the lock and
  //     defers retry; on wait-success the parent clearInterval + exit.
  //   - Child: detect env, skip stopRunner(), skip the version-match
  //     early-exit, acquire the lock with a longer retry window (parent
  //     releases asynchronously, so we may need to wait).
  const handoffFromPidRaw = process.env.BERRY_RUNNER_HANDOFF_FROM_PID;
  const handoffFromPid = handoffFromPidRaw ? Number(handoffFromPidRaw) : NaN;
  let isAuthorizedHandoff = false;
  if (Number.isFinite(handoffFromPid) && handoffFromPid > 0) {
    const existingState = await readRunnerState();
    if (existingState?.pid === handoffFromPid && isProcessAlive(handoffFromPid)) {
      isAuthorizedHandoff = true;
      logger.debug(`[RUNNER RUN] Authorized handoff from parent runner PID ${handoffFromPid}; skipping stopRunner() and version-match short-circuit`);
    } else {
      logger.debug(`[RUNNER RUN] BERRY_RUNNER_HANDOFF_FROM_PID=${handoffFromPidRaw} set but no matching live parent in state (state.pid=${existingState?.pid ?? 'none'}); ignoring handoff signal`);
    }
  }

  if (!isAuthorizedHandoff && await isRunnerRunningCurrentlyInstalledHappyVersion()) {
    if (isLaunchdKeepAliveProcess()) {
      const owner = await readRunnerState();
      if (owner?.pid) {
        logger.debug('[RUNNER RUN] launchd standby: existing owner holds the service lock');
        await waitForLaunchdOwnerExit(owner.pid, configuration.runnerLockFile, isProcessAlive, resolvesWhenShutdownRequested);
      }
    } else {
      console.log('Runner already running with matching version');
    }
    return;
  }

  // A version or identity mismatch is not authority to stop an existing service.
  // Serialize stale PID cleanup with current installers, but never sleep holding the journal lock.
  const claimService = async (attempts: number) => {
    for (let attempt = 0; attempt < attempts; attempt++) {
      const handle = await withServiceLock(async () => {
        checkRunnerStartup();
        return acquireRunnerLock(1);
      });
      if (handle) return handle;
      await new Promise(resolve => setTimeout(resolve, isAuthorizedHandoff ? 500 : 200));
    }
    return null;
  };
  const initialLockHandle = await claimService(isAuthorizedHandoff ? 60 : 5);
  if (!initialLockHandle) {
    logger.debug('[RUNNER RUN] Runner lock file already held, another runner is running');
    process.exit(0);
  }
  // `let` because the heartbeat-restart handoff path below may release and
  // re-acquire it. After the null guard above, the initial handle is
  // non-null; the heartbeat path's failure branches either reassign to a
  // re-acquired handle or process.exit() before any subsequent release.
  let runnerLockHandle = initialLockHandle;
  // We are the only runner for this home now: move a pre-rename `~/.hapi` to `~/.berry-bot` (leaving a relative link
  // so open sessions' old paths keep resolving). Logged, never fatal.
  const migratedHome = migrateLegacyHomeIfSafe();
  if (migratedHome) logger.debug(`[RUNNER RUN] Moved legacy home into ${migratedHome}`);
  let ownsService = true;
  let activeRequests = 0;
  const canManage = () => ownsService && !cleanupStarted && !runnerManuallyStopped();
  // Set once the deferred-handoff intent exists below (startup continues synchronously
  // past this point, so no managed call can run before it does): a management request
  // draining is one of the events the intent waits for, nudging its quiet-window check.
  let nudgeHandoffIntent: (() => void) | null = null;
  const managed = <A extends unknown[], T>(operation: (...args: A) => Promise<T>) => async (...args: A) => {
    if (!canManage()) throw new Error('Runner service stopped or transferring');
    activeRequests++;
    try { return await operation(...args); } finally {
      activeRequests--;
      if (activeRequests === 0) nudgeHandoffIntent?.();
    }
  };

  // At this point we should be safe to startup the runner:
  // 1. Not have a stale runner state
  // 2. Should not have another runner process running

  try {
    // Ensure auth and machine registration BEFORE anything else
    const { machineId } = await authAndSetupMachineIfNeeded();
    const installation = await bindRunnerInstallation(machineId);
    logger.debug('[RUNNER RUN] Auth and machine setup complete');

    // Setup state - key by PID
    const pidToTrackedSession = new Map<number, TrackedSession>();
    // Retained until actual child exit even if webhook timeout removes normal
    // tracking, so confirmed exit can be attributed to the requested Berry Bot row.
    const pidToRequestedSessionId = new Map<number, string>();
    const pidToConfirmedSessionId = new Map<number, string>();
    const recoveredSharedSessionsByPid = new Map<number, Set<string>>();
    const refreshRecoveredSharedSessions = async () => {
      try {
        const { readRuntimes, runtimeAuthHash, runtimeMayBeAlive } = await import('@/codex/shared/registry');
        const records = await readRuntimes();
        const next = new Map<number, Set<string>>();
        for (const runtime of records) {
          if (runtime.hub !== configuration.apiUrl || runtime.authHash !== runtimeAuthHash()) continue;
          if (!runtimeMayBeAlive(runtime)) continue;
          const activeIds = Object.entries(runtime.sessions)
            .filter(([, entry]) => entry.active)
            .map(([id]) => id);
          if (activeIds.length > 0) {
            next.set(runtime.pid, new Set(activeIds));
          }
        }
        recoveredSharedSessionsByPid.clear();
        for (const [pid, ids] of next) {
          recoveredSharedSessionsByPid.set(pid, ids);
        }
      } catch (error) {
        logger.debug('[RUNNER RUN] Failed to refresh recovered shared Codex sessions:', error);
      }
    };
    await refreshRecoveredSharedSessions();
    // Generation-local: PIDs whose TrackedSession was dropped by webhook timeout.
    // Late runner webhooks may kill only these — never recovered shared roots
    // that merely appear in resume-processes after a runner restart (#1911).
    const webhookTimeoutOrphanPids = new Set<number>();
    // Only actual observed child exits may create a stop-session tombstone.
    // Tracking loss (notably webhook timeout) is deliberately not evidence.
    const exitTombstoneFile = `${configuration.runnerStateFile}.verified-exits.json`;
    const verifiedExitTombstones = (() => {
      try {
        if (!existsSync(exitTombstoneFile)) return new Set<string>();
        const parsed = JSON.parse(readFileSync(exitTombstoneFile, 'utf8'));
        return new Set<string>(Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string' && !value.startsWith('PID-')) : []);
      } catch (error) {
        logger.debug('[RUNNER RUN] Failed to load verified exit tombstones:', error);
        return new Set<string>();
      }
    })();
    // PID aliases are generation-local and must not survive runner restart,
    // because the OS may reuse a PID for an unrelated process.
    const verifiedPidExitTombstones = new Set<string>();
    const persistVerifiedExits = () => {
      const tmp = `${exitTombstoneFile}.${process.pid}.tmp`;
      try {
        writeFileSync(tmp, JSON.stringify([...verifiedExitTombstones]));
        renameSync(tmp, exitTombstoneFile);
      } catch (error) {
        logger.debug('[RUNNER RUN] Failed to persist verified exit tombstones:', error);
      }
    };
    const rememberVerifiedExit = (id: string) => {
      if (id.startsWith('PID-')) {
        verifiedPidExitTombstones.add(id);
        return;
      }
      // Refreshing an existing key should also refresh its insertion order so
      // capacity eviction removes the oldest verified generation.
      verifiedExitTombstones.delete(id);
      verifiedExitTombstones.add(id);
      persistVerifiedExits();
    };
    const hasVerifiedExit = (id: string): boolean => {
      return id.startsWith('PID-')
        ? verifiedPidExitTombstones.has(id)
        : verifiedExitTombstones.has(id);
    };
    const invalidateVerifiedExit = (id: string) => {
      if (id.startsWith('PID-')) {
        verifiedPidExitTombstones.delete(id);
      } else if (verifiedExitTombstones.delete(id)) {
        persistVerifiedExits();
      }
    };

    type PersistedResumeProcess = {
      requestedSessionId: string;
      confirmedSessionId?: string;
      pid: number;
      processStartMarker: string;
      bootId?: string;
      // Agent flavor, so a recovered process can skip OpenCode-only stop preparation.
      flavor?: string;
    };
    const resumeProcessFile = `${configuration.runnerStateFile}.resume-processes.json`;
    const persistedResumeProcesses = (() => {
      try {
        if (!existsSync(resumeProcessFile)) return new Map<number, PersistedResumeProcess>();
        const parsed = JSON.parse(readFileSync(resumeProcessFile, 'utf8'));
        const records = Array.isArray(parsed) ? parsed : [];
        return new Map<number, PersistedResumeProcess>(records.flatMap((record): Array<[number, PersistedResumeProcess]> => {
          const requestedSessionId = typeof record?.requestedSessionId === 'string'
            ? record.requestedSessionId
            : typeof record?.sessionId === 'string'
              ? record.sessionId
              : null;
          if (!requestedSessionId || typeof record.pid !== 'number' || typeof record.processStartMarker !== 'string') return [];
          return [[record.pid, {
            requestedSessionId,
            confirmedSessionId: typeof record.confirmedSessionId === 'string' ? record.confirmedSessionId : undefined,
            pid: record.pid,
            processStartMarker: record.processStartMarker,
            bootId: normalizeBootId(record.bootId) ?? undefined,
            flavor: typeof record.flavor === 'string' ? record.flavor : undefined,
          }]];
        }));
      } catch (error) {
        logger.debug('[RUNNER RUN] Failed to load persisted resume processes:', error);
        return new Map<number, PersistedResumeProcess>();
      }
    })();
    const persistResumeProcesses = () => {
      const tmp = `${resumeProcessFile}.${process.pid}.tmp`;
      try {
        writeFileSync(tmp, JSON.stringify([...persistedResumeProcesses.values()]));
        renameSync(tmp, resumeProcessFile);
      } catch (error) {
        logger.debug('[RUNNER RUN] Failed to persist resume processes:', error);
      }
    };
    // A process the last runner left behind that is gone was never reported: nobody watched it go — the runner that
    // would have was gone first. It is said of now, by the generation the hub knows that process by, once the hub
    // line is there to say it on (below, where the reporter is installed). Without it the hub shows the session as
    // running until its keepalives have been silent for five minutes, and then as stopped with whatever prompts it
    // had unsettled — which wait, as nothing is left to settle them.
    const foundAtStart = sortProcessesFoundAtStart([...persistedResumeProcesses.values()], probeRecoveredProcessGeneration, isProcessAlive);
    for (const record of foundAtStart.verified) {
      pidToRequestedSessionId.set(record.pid, record.requestedSessionId);
      if (record.confirmedSessionId) pidToConfirmedSessionId.set(record.pid, record.confirmedSessionId);
    }
    for (const gone of foundAtStart.gone) persistedResumeProcesses.delete(gone.pid);
    for (const sessionId of foundAtStart.goneForGood) rememberVerifiedExit(sessionId);
    for (const record of foundAtStart.unproven) {
      // PID is live but generation probing failed: keep the durable record and
      // fail closed instead of manufacturing verified-exit evidence.
      logger.debug(`[RUNNER RUN] Could not verify process generation for PID ${record.pid}; keeping persisted resume quarantine`);
    }
    const exitsFoundAtStart: ChildExitNotice[] = foundAtStart.gone;
    persistResumeProcesses();

    // Session spawning awaiter system
    const pidToAwaiter = new Map<number, (session: TrackedSession) => void>();
    const pidToErrorAwaiter = new Map<number, (errorMessage: string) => void>();
    // existingSessionId identifies the Berry Bot row, not a permanent spawn request.
    // Keep the dedupe entry only while this runner still owns the child PID.
    const existingSessionIdByChildPid = new Map<number, string>();
    // PIDs the runner is deliberately killing (archive/stop/switch), consumed
    // once when the exit is observed. Their exit must not be reported to the
    // hub as an unexpected child death: those flows already end the session
    // through the normal session-end / archive path.
    const intentionallyStoppedPids = new Set<number>();
    const pendingExitEvent = new WeakSet<TrackedSession>();
    const stopRequested = new WeakSet<TrackedSession>();
    // The local control server can spawn while machine registration is retrying.
    let reportChildExitToHub = (notice: ChildExitNotice) => {
      if (notice.exitKind && configuration.cliApiToken) {
        new ChildExitNoticeJournal(configuration.happyHomeDir, configuration.apiUrl, configuration.cliApiToken, machineId).record(notice);
      }
    };
    type SpawnFailureDetails = {
      message: string
      pid?: number
      exitCode?: number | null
      signal?: NodeJS.Signals | null
    };
    let reportSpawnOutcomeToHub: ((outcome: { type: 'success' } | { type: 'error'; details: SpawnFailureDetails }) => void) | null = null;
    const formatSpawnError = (error: unknown): string => {
      if (error instanceof Error) {
        return error.message;
      }
      return String(error);
    };

    // Helper functions
    const getCurrentChildren = () => Array.from(pidToTrackedSession.values()).flatMap(session => session.sharedSessions
      ? Object.entries(session.sharedSessions).map(([happySessionId, metadata]) => ({ ...session, happySessionId, happySessionMetadataFromLocalWebhook: metadata }))
      : [session]);

    // Handle webhook from Berry Bot session reporting itself
    const onHappySessionWebhook = (sessionId: string, sessionMetadata: Metadata) => {
      logger.debugLargeJson(`[RUNNER RUN] Session reported`, sessionMetadata);

      const pid = sessionMetadata.hostPid;
      if (!pid) {
        logger.debug(`[RUNNER RUN] Session webhook missing hostPid for sessionId: ${sessionId}`);
        return;
      }

      const threadGroupId = getProcessThreadGroupId(pid);
      if (threadGroupId !== null && threadGroupId !== pid) {
        logger.debug(`[RUNNER RUN] Ignoring session webhook for non-leader thread ${pid}`);
        return;
      }

      logger.debug(`[RUNNER RUN] Session webhook: ${sessionId}, PID: ${pid}, started by: ${sessionMetadata.startedBy || 'unknown'}`);
      logger.debug(`[RUNNER RUN] Current tracked sessions before webhook: ${Array.from(pidToTrackedSession.keys()).join(', ')}`);

      // Check if we already have this PID (runner-spawned)
      const existingSession = pidToTrackedSession.get(pid);

      if (existingSession && sessionMetadata.capabilities?.concurrentClients) {
        existingSession.sharedSessions ??= {};
        if (sessionMetadata.lifecycleState === 'archived') {
          delete existingSession.sharedSessions[sessionId];
          return;
        }
        existingSession.sharedSessions[sessionId] = sessionMetadata;
        invalidateVerifiedExit(sessionId);
        // Native /new or /fork cannot replace the primary spawn confirmation.
        if (pidToAwaiter.has(pid) && existingSession.requestedHappySessionId
          && existingSession.requestedHappySessionId !== sessionId) return;
        if (existingSession.happySessionId && existingSession.happySessionId !== sessionId) return;
      }

      if (existingSession && existingSession.startedBy === 'runner') {
        // Update runner-spawned session with reported data
        invalidateVerifiedExit(sessionId);
        invalidateVerifiedExit(`PID-${pid}`);
        existingSession.happySessionId = sessionId;
        pidToConfirmedSessionId.set(pid, sessionId);
        const persisted = persistedResumeProcesses.get(pid);
        if (persisted) {
          persisted.confirmedSessionId = sessionId;
          persisted.flavor = sessionMetadata.flavor ?? persisted.flavor;
          persistResumeProcesses();
        } else {
          // Fresh Claude/etc. spawns often have no reserved Berry Bot id at spawn
          // time, so nothing was persisted then. Once the webhook names the
          // row, keep a durable PID mapping so stopSession can still reap
          // after in-memory tracking is dropped (#1910).
          const processStartMarker = getProcessStartMarker(pid);
          if (processStartMarker) {
            persistedResumeProcesses.set(pid, {
              requestedSessionId: existingSession.requestedHappySessionId ?? sessionId,
              confirmedSessionId: sessionId,
              pid,
              processStartMarker,
              bootId: getSystemBootId() ?? undefined,
              flavor: sessionMetadata.flavor ?? undefined,
            });
            persistResumeProcesses();
          }
        }
        existingSession.happySessionMetadataFromLocalWebhook = sessionMetadata;
        logger.debug(`[RUNNER RUN] Updated runner-spawned session ${sessionId} with metadata`);

        // Resolve any awaiter for this PID
        const awaiter = pidToAwaiter.get(pid);
        if (awaiter) {
          pidToAwaiter.delete(pid);
          pidToErrorAwaiter.delete(pid);
          awaiter(existingSession);
          logger.debug(`[RUNNER RUN] Resolved session awaiter for PID ${pid}`);
        }
      } else if (!existingSession) {
        // No tracked session for this PID. Two possibilities:
        //  1. The child was spawned externally from a terminal (legitimate).
        //  2. The child was runner-spawned but already had its tracking
        //     entry removed because its webhook arrived after the timeout
        //     (orphaned / ghost-session case).
        //
        // Differentiate via the webhook's own `startedBy` field: genuine
        // terminal-launched children report `startedBy: 'terminal'`, so
        // anything claiming `'runner'` here must be the second case and
        // should be ignored + terminated instead of silently promoted.
        if (sessionMetadata.startedBy === 'runner') {
          // Untracked runner-spawned webhook: either this generation timed the
          // spawn out, or the runner restarted before the webhook (no stamp).
          // Shared Codex must never be killed here (siblings). Nonshared
          // post-restart CLIs must be adopted so StopSession can find them —
          // Claude often has no Berry Bot id on argv yet (#1910 / #1911).
          const timedOutByThisRunner = webhookTimeoutOrphanPids.has(pid);
          // Adoption persists this marker as the generation a later stopSession
          // may tree-kill, so the webhook must prove it still owns the PID
          // (metadata.hostStartMarker). A late webhook after PID reuse would
          // otherwise pin a foreign process to the session.
          const processStartMarker = getProcessStartMarker(pid);
          const decision = decideUntrackedRunnerWebhook({
            concurrentClients: Boolean(sessionMetadata.capabilities?.concurrentClients),
            timedOutByThisRunner,
            reportedStartMarker: sessionMetadata.hostStartMarker,
            currentStartMarker: processStartMarker,
          });
          if (decision === 'ignore') {
            // Keep the timeout stamp: a transient probe failure must not turn
            // the ghost's next webhook into an adoption.
            logger.debug(
              `[RUNNER RUN] Untracked runner-spawned PID ${pid} (session ${sessionId}) did not prove its process generation (reported ${sessionMetadata.hostStartMarker ?? 'none'}, live ${processStartMarker ?? 'none'}); leaving it alone`
            );
            return;
          }
          webhookTimeoutOrphanPids.delete(pid);
          if (decision === 'kill') {
            logger.debug(
              `[RUNNER RUN] Ignoring late webhook from orphaned runner-spawned PID ${pid} (session ${sessionId}). Terminating child.`
            );
            // Use killProcess (SIGTERM → SIGKILL escalation) rather than a
            // bare process.kill() so the orphan is reliably reaped even if
            // it ignores SIGTERM. We don't have a ChildProcess reference
            // here (tracking entry was already removed by the timeout
            // handler), so tree-kill via killProcessByChildProcess is not
            // available — but the timeout handler should have already
            // tree-killed the process group; this is defence-in-depth.
            void killProcess(pid);
            return;
          }

          const adopted: TrackedSession = {
            ...(sessionMetadata.capabilities?.concurrentClients
              ? { sharedSessions: { [sessionId]: sessionMetadata } }
              : {}),
            startedBy: 'runner',
            happySessionId: sessionId,
            happySessionMetadataFromLocalWebhook: sessionMetadata,
            pid,
          };
          invalidateVerifiedExit(sessionId);
          invalidateVerifiedExit(`PID-${pid}`);
          pidToTrackedSession.set(pid, adopted);
          pidToConfirmedSessionId.set(pid, sessionId);
          if (processStartMarker) {
            persistedResumeProcesses.set(pid, {
              requestedSessionId: sessionId,
              confirmedSessionId: sessionId,
              pid,
              processStartMarker,
              bootId: getSystemBootId() ?? undefined,
              flavor: sessionMetadata.flavor ?? undefined,
            });
            persistResumeProcesses();
          }
          logger.debug(
            `[RUNNER RUN] Adopted untracked runner-spawned session ${sessionId} (PID ${pid}) after restart or shared recovery`
          );
          return;
        }

        // New session started externally (terminal)
        const trackedSession: TrackedSession = {
          ...(sessionMetadata.capabilities?.concurrentClients ? { sharedSessions: { [sessionId]: sessionMetadata } } : {}),
          startedBy: 'berry-bot directly - likely by user from terminal',
          happySessionId: sessionId,
          happySessionMetadataFromLocalWebhook: sessionMetadata,
          pid
        };
        invalidateVerifiedExit(sessionId);
        invalidateVerifiedExit(`PID-${pid}`);
        pidToTrackedSession.set(pid, trackedSession);
        logger.debug(`[RUNNER RUN] Registered externally-started session ${sessionId}`);
      }
    };

    // Spawn a new session (sessionId reserved for future --resume functionality)
    let runnerHubEntryManager: HubEntryManager | null = null;
    let spawnSession!: SpawnDeduplicator;
    const spawnSessionOnce = async (options: SpawnSessionOptions): Promise<SpawnSessionResult> => {
      logger.debugLargeJson('[RUNNER RUN] Spawning session', redactSpawnOptionsForLog(options));

      const { directory, sessionId, machineId, approvedNewDirectoryCreation = true } = options;
      const agent = options.agent ?? 'claude';
      const availability = getAgentAvailability(agent);
      if (!availability.available) {
        const errorMessage = agentUnavailableMessage(availability);
        logger.debug(`[RUNNER RUN] Agent preflight failed: ${errorMessage}`);
        reportSpawnOutcomeToHub?.({
          type: 'error',
          details: { message: errorMessage }
        });
        return {
          type: 'error',
          errorMessage,
          code: 'agent_unavailable',
          agent,
          childStarted: false,
        };
      }
      if (options.validateDirectory && !(await options.validateDirectory(directory))) {
        return {
          type: 'error',
          errorMessage: 'Directory is outside this machine\'s workspace roots',
          code: 'outside_workspace_roots',
          childStarted: false,
        };
      }
      const yolo = options.yolo === true;
      const sessionType = options.sessionType ?? 'simple';
      const worktreeName = options.worktreeName;
      let directoryCreated = false;
      let spawnDirectory = directory;
      let worktreeInfo: WorktreeInfo | null = null;
      let happyProcess: ReturnType<typeof spawnHappyCLI> | null = null;
      let copiedCodexConfigPath: string | null = null;

      const cleanupCopiedCodexConfig = async (reason: string): Promise<void> => {
        const configPath = copiedCodexConfigPath;
        copiedCodexConfigPath = null;
        if (!configPath) {
          return;
        }
        try {
          await fs.rm(configPath, { force: true });
          logger.debug(`[RUNNER RUN] Removed temporary Codex config after ${reason}`);
        } catch (error) {
          logger.debug(`[RUNNER RUN] Failed to remove temporary Codex config after ${reason}`, error);
        }
      };

      if (sessionType === 'simple') {
        const validation = await validateWorkspaceDirectory(directory, {
          approvedNewDirectoryCreation
        });
        if (validation.type === 'requestApproval') {
          logger.debug(`[RUNNER RUN] Directory creation not approved for: ${directory}`);
          return {
            type: 'requestToApproveDirectoryCreation',
            directory,
            childStarted: false,
          };
        }
        if (validation.type === 'error') {
          logger.debug(`[RUNNER RUN] Workspace directory validation failed: ${validation.errorMessage}`);
          return {
            type: 'error',
            errorMessage: validation.errorMessage,
            childStarted: false,
          };
        }
        directoryCreated = validation.created;
        if (validation.created) {
          logger.debug(`[RUNNER RUN] Successfully created directory: ${directory}`);
        } else {
          logger.debug(`[RUNNER RUN] Directory exists: ${directory}`);
        }
      } else {
        try {
          await fs.access(directory);
          logger.debug(`[RUNNER RUN] Worktree base directory exists: ${directory}`);
        } catch (error) {
          logger.debug(`[RUNNER RUN] Worktree base directory missing: ${directory}`);
          return {
            type: 'error',
            errorMessage: `Worktree sessions require an existing Git repository. Directory not found: ${directory}`,
            childStarted: false,
          };
        }
      }

      // Re-check after mkdir/access so a newly materialized path or concurrent
      // symlink swap cannot escape the roots checked by the machine RPC layer.
      if (options.validateDirectory && !(await options.validateDirectory(directory))) {
        logger.debug(`[RUNNER RUN] Workspace directory escaped roots during validation: ${directory}`);
        return {
          type: 'error',
          errorMessage: 'Directory is outside this machine\'s workspace roots',
          code: 'outside_workspace_roots',
          childStarted: false,
        };
      }

      if (sessionType === 'worktree') {
        // Cursor Agent has native `--worktree` under ~/.cursor/worktrees/. Prefer that
        // over Berry Bot's sibling-directory worktree so Cursor sandbox/skills see the same layout.
        // Exception: if `directory` is already a linked git worktree (e.g. Berry Bot feature
        // worktree or driver/), nesting `--cursor-worktree` hangs ACP initialize (#1085).
        if (agent === 'cursor') {
          spawnDirectory = directory;
          if (isLinkedGitWorktree(directory)) {
            logger.debug(
              `[RUNNER RUN] Directory is already a linked git worktree; skipping Cursor --worktree (cwd=${directory})`
            );
          } else {
            logger.debug(`[RUNNER RUN] Cursor-native worktree requested (nameHint=${worktreeName ?? '(auto)'})`);
          }
        } else {
          const worktreeResult = await createWorktree({
            basePath: directory,
            nameHint: worktreeName
          });
          if (!worktreeResult.ok) {
            logger.debug(`[RUNNER RUN] Worktree creation failed: ${worktreeResult.error}`);
            return {
              type: 'error',
              errorMessage: worktreeResult.error,
              childStarted: false,
            };
          }
          worktreeInfo = worktreeResult.info;
          spawnDirectory = worktreeInfo.worktreePath;
          logger.debug(`[RUNNER RUN] Created worktree ${worktreeInfo.worktreePath} (branch ${worktreeInfo.branch})`);
        }
      }

      const cleanupWorktree = async () => {
        if (!worktreeInfo) {
          return;
        }
        const result = await removeWorktree({
          repoRoot: worktreeInfo.basePath,
          worktreePath: worktreeInfo.worktreePath
        });
        if (!result.ok) {
          logger.debug(`[RUNNER RUN] Failed to remove worktree ${worktreeInfo.worktreePath}: ${result.error}`);
        }
      };
      const maybeCleanupWorktree = async (reason: string) => {
        if (!worktreeInfo) {
          return;
        }
        const pid = happyProcess?.pid;
        if (pid && isProcessAlive(pid)) {
          logger.debug(`[RUNNER RUN] Skipping worktree cleanup after ${reason}; child still running`, {
            pid,
            worktreePath: worktreeInfo.worktreePath
          });
          return;
        }
        await cleanupWorktree();
      };

      try {

        // Resolve authentication token if provided
        let extraEnv: Record<string, string> = {};
        if (options.token) {
          if (options.agent === 'codex') {

            // Create a temporary directory for Codex
            const codexHomeDir = await fs.mkdtemp(join(os.tmpdir(), 'berry-bot-codex-'));

            // Preserve user MCP/config settings while keeping token auth isolated.
            copiedCodexConfigPath = await copyCodexConfigFile(resolveCodexHome(), codexHomeDir);

            // Write the token to the temporary directory
            await fs.writeFile(join(codexHomeDir, 'auth.json'), options.token);

            // Set the environment variable for Codex
            extraEnv = {
              CODEX_HOME: codexHomeDir
            };
          } else if (options.agent === 'claude' || !options.agent) {
            extraEnv = {
              CLAUDE_CODE_OAUTH_TOKEN: options.token
            };
          }
        }

        if (worktreeInfo) {
          extraEnv = {
            ...extraEnv,
            BERRY_WORKTREE_BASE_PATH: worktreeInfo.basePath,
            BERRY_WORKTREE_BRANCH: worktreeInfo.branch,
            BERRY_WORKTREE_NAME: worktreeInfo.name,
            BERRY_WORKTREE_PATH: worktreeInfo.worktreePath,
            BERRY_WORKTREE_CREATED_AT: String(worktreeInfo.createdAt)
          };
        }

        // Where the session's calls to the hub go: the entry the runner is on just now — the one the hub's
        // spawn named, or else the runner's own — and with it the runner's fallback ring (OPT-10), so that a
        // session started while the runner is on a fallback starts on that working entry at once.
        const spawnHubEnv = buildSpawnHubEntryEnv(options.hubEntry, runnerHubEntryManager);
        if (Object.keys(spawnHubEnv).length > 0) {
          extraEnv = {
            ...extraEnv,
            ...spawnHubEnv,
          };
        }

        // The hub's entries the session may use, in the order its proxy tries them: the one it is on — the
        // entry named just above, so that the table agrees with the entry the runner's manager is on — first,
        // then the rest of the runner's ring, so that a call the entry cannot take goes on to the next one.
        // Said for every session the runner has more than one entry for, plan or no plan: a session started
        // without one may be switched to a gateway of another machine later, and the plan the hub then sends
        // is built on this. The table is named only when there is more than one: with the primary alone,
        // nothing changes.
        const hubEntries = hubEntriesForSession({
          hubEntry: spawnHubEnv[BERRY_HUB_ENTRY_ENV],
          primaryUrl: configuration.apiUrl,
          fallbackUrlsEnv: spawnHubEnv.BERRY_API_FALLBACK_URLS ?? process.env.BERRY_API_FALLBACK_URLS
        });
        extraEnv = {
          ...extraEnv,
          // Hub addresses, no secret: the session's proxy tries them in this order.
          ...(hubEntries ? { [BERRY_HUB_ENTRIES_ENV]: JSON.stringify(hubEntries) } : {}),
          // No secret either, and only with a plan: it says the plan is on the child's standard
          // input, and only then does the child read it. The plan itself is never in here — it
          // carries the session's token, and a process's initial environment stays readable (ps -E)
          // for as long as the process lives; it goes in over the child's standard input instead
          // (handLaunchPlanToWrapper below).
          ...launchPlanMark(options.launch)
        };

        const args = buildCliArgs(agent, options, yolo);

        // sessionId reserved for future use
        const MAX_TAIL_CHARS = 4000;
        let stderrTail = '';
        const appendTail = (current: string, chunk: Buffer | string): string => {
          const text = chunk.toString();
          if (!text) {
            return current;
          }
          const combined = current + text;
          return combined.length > MAX_TAIL_CHARS ? combined.slice(-MAX_TAIL_CHARS) : combined;
        };
        const logStderrTail = () => {
          const trimmed = stderrTail.trim();
          if (!trimmed) {
            return;
          }
          logger.debug('[RUNNER RUN] Child stderr tail', trimmed);
        };

        happyProcess = spawnHappyCLI(args, {
          cwd: spawnDirectory,
          detached: true,  // Sessions stay alive when runner stops
          // Standard input is the pipe the launch plan is written into (with a plan), or nothing.
          stdio: [launchPlanStdio(options.launch), 'pipe', 'pipe'],  // Capture stdout/stderr for debugging
          // Demote agent children below the runner: during a load storm the
          // runner's event loop must keep winning CPU contention or the whole
          // machine goes dark (2026-11-11 incident). The handoff self-restart
          // spawn below intentionally does NOT set this — the runner itself
          // always stays high priority.
          lowerPriority: true,
          env: {
            // Make JSC collect earlier so idle wrappers keep a lower heap
            // high-water mark. Placed before process.env so users can override it.
            BUN_JSC_forceRAMSize: String(256 * 1024 * 1024),
            ...process.env,
            ...extraEnv
          }
        });
        happyProcess.once('exit', () => {
          void cleanupCopiedCodexConfig('child-exit');
        });

        happyProcess.stderr?.on('data', (data) => {
          stderrTail = appendTail(stderrTail, data);
        });

        let spawnErrorBeforePidCheck: Error | null = null;
        const captureSpawnErrorBeforePidCheck = (error: Error) => {
          spawnErrorBeforePidCheck = error;
        };
        happyProcess.once('error', captureSpawnErrorBeforePidCheck);

        if (!happyProcess.pid) {
          // Allow the async 'error' event to fire before we read it
          await new Promise((resolve) => setImmediate(resolve));
          const details = [`cwd=${spawnDirectory}`];
          if (spawnErrorBeforePidCheck) {
            details.push(formatSpawnError(spawnErrorBeforePidCheck));
          }
          const errorMessage = `Failed to spawn Berry Bot process - no PID returned (${details.join('; ')})`;
          logger.debug('[RUNNER RUN] Failed to spawn process - no PID returned', spawnErrorBeforePidCheck ?? null);
          reportSpawnOutcomeToHub?.({
            type: 'error',
            details: {
              message: errorMessage
            }
          });
          await cleanupCopiedCodexConfig('no-pid');
          await maybeCleanupWorktree('no-pid');
          return {
            type: 'error',
            errorMessage
          };
        }
        happyProcess.removeListener('error', captureSpawnErrorBeforePidCheck);

        if (options.launch !== undefined) {
          // The wrapper reads its standard input to its end before it does anything else; a pipe
          // that cannot take the plan is logged there and the session starts without one.
          handLaunchPlanToWrapper(happyProcess, options.launch);
        }

        // The OS process now exists, so this is the point where a new generation
        // invalidates exit evidence left by an older child with the same Berry Bot ID.
        for (const id of [options.sessionId, options.existingSessionId, options.reservedSessionId]) {
          if (id) invalidateVerifiedExit(id);
        }

        const pid = happyProcess.pid;
        const trackHubId = options.existingSessionId ?? options.reservedSessionId;
        if (trackHubId) {
          existingSessionIdByChildPid.set(pid, trackHubId);
          spawnSession.markChildAlive(trackHubId);
        }
        invalidateVerifiedExit(`PID-${pid}`);
        logger.debug(`[RUNNER RUN] Spawned process with PID ${pid}`);
        const webhookTimeoutMs = sessionStartupTimeout(options.agent, process.env.BERRY_RUNNER_WEBHOOK_TIMEOUT_MS);
        let observedExitCode: number | null = null;
        let observedExitSignal: NodeJS.Signals | null = null;
        const buildWebhookFailureMessage = (reason: 'timeout' | 'exit-before-webhook' | 'process-error-before-webhook'): string => {
          let message = '';
          if (reason === 'exit-before-webhook') {
            message = `Session process exited before webhook for PID ${pid}`;
          } else if (reason === 'process-error-before-webhook') {
            message = `Session process error before webhook for PID ${pid}`;
          } else {
            message = `Session webhook timeout for PID ${pid} after ${webhookTimeoutMs}ms`;
          }

          if (observedExitCode !== null || observedExitSignal) {
            if (observedExitCode !== null) {
              message += ` (exit code ${observedExitCode})`;
            } else {
              message += ` (signal ${observedExitSignal})`;
            }
          }

          // A child that died before its webhook left no session logs — Bun's
          // pre-init fatal crash is the classic silent case (low inherited
          // RLIMIT_NOFILE), so name it when the signature matches.
          if (reason === 'exit-before-webhook' || reason === 'process-error-before-webhook') {
            const fatalContext = describeChildFatalContext({
              exitCode: observedExitCode,
              signal: observedExitSignal,
              stderrTail,
              compiledMode: isBunCompiled()
            });
            if (fatalContext) {
              message += `. ${fatalContext}`;
            }
          }

          if (reason === 'timeout') {
            message += '. Adjust BERRY_RUNNER_WEBHOOK_TIMEOUT_MS on the runner host and restart the runner to change this wait';
          }

          const trimmedTail = stderrTail.trim();
          if (trimmedTail) {
            const compactTail = trimmedTail.replace(/\s+/g, ' ');
            const tailForMessage = compactTail.length > 800 ? compactTail.slice(-800) : compactTail;
            message += `. stderr: ${tailForMessage}`;
          }

          return message;
        };

        const trackedSession: TrackedSession = {
          startedBy: 'runner',
          pid,
          requestedHappySessionId: options.existingSessionId ?? options.reservedSessionId ?? options.sessionId,
          childProcess: happyProcess,
          directoryCreated,
          message: directoryCreated ? `The path '${directory}' did not exist. We created a new folder and spawned a new session there.` : undefined
        };

        pidToTrackedSession.set(pid, trackedSession);
        if (trackedSession.requestedHappySessionId) {
          pidToRequestedSessionId.set(pid, trackedSession.requestedHappySessionId);
          const processStartMarker = getProcessStartMarker(pid);
          if (processStartMarker) {
            persistedResumeProcesses.set(pid, {
              requestedSessionId: trackedSession.requestedHappySessionId,
              pid,
              processStartMarker,
              bootId: getSystemBootId() ?? undefined,
              flavor: agent,
            });
            persistResumeProcesses();
          }
        }

        const replaced = () => {
          const current = pidToTrackedSession.get(pid);
          return current !== undefined && current !== trackedSession;
        };
        happyProcess.once('exit', (code, signal) => {
          if (replaced() || !ownsService) return;
          observedExitCode = typeof code === 'number' ? code : null;
          observedExitSignal = signal ?? null;
          logger.debug(`[RUNNER RUN] Child PID ${pid} exited with code ${code}, signal ${signal}`);
          if (code !== 0 || signal) {
            logStderrTail();
          }
          const errorAwaiter = pidToErrorAwaiter.get(pid);
          if (errorAwaiter) {
            pidToErrorAwaiter.delete(pid);
            pidToAwaiter.delete(pid);
            errorAwaiter(buildWebhookFailureMessage('exit-before-webhook'));
          }
          const sid = trackedSession.happySessionId ?? trackedSession.requestedHappySessionId;
          const superseded = sid && Array.from(pidToTrackedSession.values()).some(other =>
            other !== trackedSession && (other.happySessionId === sid || other.requestedHappySessionId === sid || other.sharedSessions?.[sid])
          );
          const supervised = !signal && !trackedSession.childProcess?.killed && canManage() && !superseded
            && pidToTrackedSession.get(pid) === trackedSession && !stopRequested.has(trackedSession)
            && !recoveredSharedSessionsByPid.has(pid);
          onChildExited(pid, supervised ? observedExitCode : null);
        });

        happyProcess.on('error', (error) => {
          if (replaced() || !ownsService) return;
          logger.debug(`[RUNNER RUN] Child process error:`, error);
          const errorAwaiter = pidToErrorAwaiter.get(pid);
          if (errorAwaiter) {
            pidToErrorAwaiter.delete(pid);
            pidToAwaiter.delete(pid);
            errorAwaiter(buildWebhookFailureMessage('process-error-before-webhook'));
          }
          // A ChildProcess error is not itself proof that the OS process exited.
          // Keep tracking a live PID so machine StopSession can still terminate it.
          if (!isProcessAlive(pid)) onChildExited(pid);
        });

        // Wait for webhook to populate session with happySessionId
        logger.debug(`[RUNNER RUN] Waiting for session webhook for PID ${pid}`);

        const recoverableStartup = options.agent === 'codex' ? waitForRecoverableStartup<TrackedSession>({
          timeoutMs: webhookTimeoutMs,
          timeoutMessage: `Codex startup is still unconfirmed for PID ${pid}; the process remains tracked. Wait for the existing session instead of creating another, or stop it explicitly.`,
          sessionId: session => session.happySessionId!,
          onLateReady: session => {
            if (trackHubId) spawnSession.recoverChild(trackHubId, { type: 'success', sessionId: session.happySessionId! });
            reportSpawnOutcomeToHub?.({ type: 'success' });
            logger.debug(`[RUNNER RUN] Late startup confirmed for PID ${pid}`);
          },
          onLateFailure: message => {
            reportSpawnOutcomeToHub?.({ type: 'error', details: { message, pid } });
            if (worktreeInfo && happyProcess) cleanupFailedStartupAfterExit(
              happyProcess,
              () => !trackedSession.happySessionId,
              () => { void cleanupWorktree().catch(error => logger.debug('[RUNNER RUN] Late startup worktree cleanup failed', error)); },
            );
          },
        }) : null;
        if (recoverableStartup) {
          // Keep both callbacks and all PID bindings after the caller deadline.
          // A shared wrapper can already own roots; expiry is not exit evidence.
          pidToAwaiter.set(pid, session => {
            pidToAwaiter.delete(pid); pidToErrorAwaiter.delete(pid);
            recoverableStartup.confirm(session);
          });
          pidToErrorAwaiter.set(pid, message => {
            pidToAwaiter.delete(pid); pidToErrorAwaiter.delete(pid);
            recoverableStartup.fail(message);
          });
        }
        const spawnResult = recoverableStartup ? await recoverableStartup.result : await new Promise<SpawnSessionResult>((resolve) => {
          // Set timeout for webhook. Default is 15s but can be raised via
          // BERRY_RUNNER_WEBHOOK_TIMEOUT_MS for users on slow models
          // (e.g. opus[1m] --resume).
          const timeout = setTimeout(() => {
            void (async () => {
              pidToAwaiter.delete(pid);
              pidToErrorAwaiter.delete(pid);

              // Remove the tracked session entry so a late-arriving webhook
              // from this orphaned PID cannot be silently promoted into a
              // ghost session by onHappySessionWebhook(). Keep durable
              // resume-process / requested-id maps until the process is
              // proven dead so StopSession can still target this PID (#1910).
              pidToTrackedSession.delete(pid);
              webhookTimeoutOrphanPids.add(pid);

              // Await tree-kill (wrapper + agent grandchildren). Do not fire-
              // and-forget: under load an unawaited kill can fail silently and
              // leave an immortal detached child.
              let treeDead = false;
              if (happyProcess) {
                try {
                  treeDead = await killProcessByChildProcess(happyProcess);
                } catch (error) {
                  logger.debug(`[RUNNER RUN] Webhook-timeout tree-kill failed for PID ${pid}:`, error);
                }
              }
              if (!treeDead && isProcessAlive(pid)) {
                try {
                  treeDead = await killProcessTreeByPid(pid);
                } catch (error) {
                  logger.debug(`[RUNNER RUN] Webhook-timeout PID tree-kill failed for ${pid}:`, error);
                }
              }

              if (!isProcessAlive(pid)) {
                if (trackedSession.requestedHappySessionId) {
                  rememberVerifiedExit(trackedSession.requestedHappySessionId);
                }
                rememberVerifiedExit(`PID-${pid}`);
                pidToRequestedSessionId.delete(pid);
                pidToConfirmedSessionId.delete(pid);
                webhookTimeoutOrphanPids.delete(pid);
                if (persistedResumeProcesses.delete(pid)) persistResumeProcesses();
                releaseRecoveredSpawnDedupe(pid, existingSessionIdByChildPid, spawnSession);
              }

              await cleanupCopiedCodexConfig('webhook-timeout');

              // If this was a worktree session, the worktree can only be
              // safely removed after the child has actually exited.
              if (worktreeInfo && happyProcess) {
                happyProcess.once('exit', () => {
                  void cleanupWorktree();
                });
                if (!isProcessAlive(pid)) {
                  void cleanupWorktree();
                }
              }

              logger.debug(`[RUNNER RUN] Session webhook timeout for PID ${pid}`);
              logStderrTail();
              resolve({
                type: 'error',
                errorMessage: buildWebhookFailureMessage('timeout')
              });
            })();
          }, webhookTimeoutMs);

          // Register awaiter
          pidToAwaiter.set(pid, (completedSession) => {
            clearTimeout(timeout);
            pidToErrorAwaiter.delete(pid);
            logger.debug(`[RUNNER RUN] Session ${completedSession.happySessionId} fully spawned with webhook`);
            resolve({
              type: 'success',
              sessionId: completedSession.happySessionId!
            });
          });
          pidToErrorAwaiter.set(pid, (errorMessage) => {
            clearTimeout(timeout);
            resolve({
              type: 'error',
              errorMessage
            });
          });
        });
        if (spawnResult.type === 'error') {
          reportSpawnOutcomeToHub?.({
            type: 'error',
            details: {
              message: spawnResult.errorMessage,
              pid,
              exitCode: observedExitCode,
              signal: observedExitSignal
            }
          });
          await maybeCleanupWorktree('spawn-error');
        } else {
          reportSpawnOutcomeToHub?.({ type: 'success' });
        }
        return spawnResult;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.debug('[RUNNER RUN] Failed to spawn session:', error);
        await cleanupCopiedCodexConfig('exception');
        await maybeCleanupWorktree('exception');
        reportSpawnOutcomeToHub?.({
          type: 'error',
          details: {
            message: `Failed to spawn session: ${errorMessage}`
          }
        });
        return {
          type: 'error',
          errorMessage: `Failed to spawn session: ${errorMessage}`
        };
      }
    };

    spawnSession = createSpawnDeduplicator(spawnSessionOnce);
    for (const [pid, record] of persistedResumeProcesses) {
      const verified = pidToRequestedSessionId.get(pid) === record.requestedSessionId;
      existingSessionIdByChildPid.set(pid, record.requestedSessionId);
      spawnSession.recoverChild(
        record.requestedSessionId,
        verified && record.confirmedSessionId
          ? { type: 'success', sessionId: record.confirmedSessionId }
          : { type: 'error', errorMessage: `Session ${record.requestedSessionId} process verification is pending` }
      );
    }

    // A stop (archive/switch/user stop) kills this session's child. Record the
    // owning PIDs before any kill so onChildExited treats their exit as
    // deliberate and does not report it as an unexpected child death.
    // Returns the marked PIDs plus the subset the runner spawned itself: only
    // those have an 'exit' listener that consumes their entry in onChildExited.
    const markIntentionalStop = (sessionId: string) => {
      const marked = new Set<number>();
      const withExitListener = new Set<number>();
      const mark = (pid: number) => {
        marked.add(pid);
        intentionallyStoppedPids.add(pid);
        const tracked = pidToTrackedSession.get(pid);
        if (tracked?.childProcess) {
          withExitListener.add(pid);
          stopRequested.add(tracked);
        }
      };
      for (const [pid, session] of pidToTrackedSession) {
        if (session.requestedHappySessionId === sessionId
          || session.happySessionId === sessionId
          || session.sharedSessions?.[sessionId]) {
          mark(pid);
        }
      }
      for (const [pid, record] of persistedResumeProcesses) {
        if (record.requestedSessionId === sessionId || record.confirmedSessionId === sessionId) {
          mark(pid);
        }
      }
      if (sessionId.startsWith('PID-')) {
        const pid = Number(sessionId.slice('PID-'.length));
        if (Number.isInteger(pid) && pid > 0) mark(pid);
      }
      return { marked, withExitListener };
    };

    // Stop a session by sessionId or PID fallback. `terminated` collects the
    // marked PIDs this attempt actually killed, so the caller can keep their
    // suppression only while their own exit event is still pending.
    const attemptStopSession = async (
      sessionId: string,
      opts?: { processStartMarker?: string },
      terminated: Set<number> = new Set<number>()
    ): Promise<'stopped' | 'already_gone' | 'still_alive' | 'unknown'> => {
      logger.debug(`[RUNNER RUN] Attempting to stop session ${sessionId}`);
      const signalDeadlines = new Map<number, number>();
      const prepareSessionStop = async (id: string, pid: number, expectedMarker?: string): Promise<boolean> => {
        if (!isProcessAlive(pid)) return true;
        const flavor = pidToTrackedSession.get(pid)?.happySessionMetadataFromLocalWebhook?.flavor
          ?? persistedResumeProcesses.get(pid)?.flavor;
        if (flavor && flavor !== 'opencode') return true;
        const marker = expectedMarker ?? getProcessStartMarker(pid);
        if (!marker) return false;
        try {
          const client = await ApiClient.create();
          const expiresAt = await client.prepareOpenCodeSessionStop(id, machineId, pid, marker);
          if (expiresAt !== undefined) signalDeadlines.set(pid, expiresAt);
          return (!isProcessAlive(pid) || getProcessStartMarker(pid) === marker)
            && (expiresAt === undefined || monotonicTimeMs() < expiresAt);
        } catch (error) {
          logger.debug(`[RUNNER RUN] Session ${id} shutdown preparation unconfirmed: ${error instanceof Error ? error.message : 'Unknown error'}`);
          return false;
        }
      };

      // After a mapped/persisted PID path succeeds, still scan argv for other
      // generations of the same Berry Bot id (untracked orphans from an earlier
      // runner) before reporting stopped/already_gone (#1910). Skip only PIDs
      // that still host active shared siblings — never skip the whole scan.
      // Protect tracked wrappers even when the durable runtime registry is
      // missing/unreadable (argv would otherwise match the primary session id).
      const shouldSkipOrphanPid = (
        liveRuntimes: Parameters<typeof wrapperHasActiveSiblingRoots>[0],
        protectedTrackedPids: Set<number>,
        id: string,
        pid: number
      ): boolean => (
        protectedTrackedPids.has(pid)
        || wrapperHasActiveSiblingRoots(liveRuntimes, id, pid)
      );

      // Strict registry read for sibling protection — soft [] after parse/readdir
      // failure would tree-kill a shared wrapper hosting live roots (#1911 Opus).
      // Fail-closed only for Codex stop contexts; other flavors must not become
      // permanently un-archivable on a single corrupt runtime JSON (#1911 Major).
      const isCodexStopContext = (): boolean => {
        for (const [, session] of pidToTrackedSession) {
          if (session.sharedSessions?.[sessionId]) return true
        }
        for (const sharedIds of recoveredSharedSessionsByPid.values()) {
          if (sharedIds.has(sessionId)) return true
        }
        return false
      }

      const hasCodexStopContext = async (): Promise<boolean> => {
        if (isCodexStopContext()) return true
        try {
          const { findRuntime } = await import('@/codex/shared/registry')
          if (await findRuntime(sessionId)) return true
        } catch {
          // Non-strict read below is still best-effort evidence.
        }
        try {
          const records = (await readRuntimes()).filter(runtime =>
            runtime.hub === configuration.apiUrl
            && runtime.authHash === runtimeAuthHash()
          )
          if (records.some(runtime => runtime.sessions[sessionId]?.active)) return true
          if (sessionRuntimeHasActiveSiblings(records, sessionId)) return true
        } catch {
          return isCodexStopContext()
        }
        return false
      }

      // Cache only positive liveness evidence for this stop. Retaining a dead
      // owner is conservative; caching a negative result could hide a new live
      // owner after PID reuse. Binding files are reread on EVERY decision.
      const possiblyLiveGenerations = new Set<string>();
      const runtimeGenerationKey = (record: Awaited<ReturnType<typeof readRuntimes>>[number]) =>
        JSON.stringify([record.pid, record.marker, record.serverPid, record.serverMarker]);
      const readLiveRuntimesForStop = async () => {
        try {
          const scanStarted = Date.now();
          const records = (await readRuntimes({ strict: true })).filter(runtime =>
            runtime.hub === configuration.apiUrl
            && runtime.authHash === runtimeAuthHash()
          );
          if (!records.length) return records;
          const unchecked = records.filter(record => !possiblyLiveGenerations.has(runtimeGenerationKey(record)));
          const table = isWindows() && unchecked.length ? await readWindowsProcessTable(10_000,
            [...new Set(unchecked.flatMap(record => [record.pid, ...(record.serverPid ? [record.serverPid] : [])]))]) : undefined;
          const live = records.filter(runtime => {
            const key = runtimeGenerationKey(runtime);
            if (possiblyLiveGenerations.has(key)) return true;
            const alive = runtimeMayBeAlive(runtime, table);
            // An unknown snapshot is safe to retain but not cache as evidence.
            if (alive && table !== null) possiblyLiveGenerations.add(key);
            return alive;
          });
          logger.debug('[RUNNER RUN] Runtime stop scan', { sessionId, records: records.length, live: live.length, elapsedMs: Date.now() - scanStarted });
          return live;
        } catch (error) {
          logger.warn(
            `[RUNNER RUN] Codex runtime registry unreadable during stop of ${sessionId}: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
          // KillSession PID-* fallback cannot prove the OS pid is not a shared
          // Codex wrapper when the registry is unreadable — soft [] would
          // tree-kill sibling roots (#1911 Overseer B2).
          if (sessionId.startsWith('PID-')) return null;
          // findRuntime also soft-fails; if a shared Codex root may still exist,
          // refuse the orphan sweep. Non-Codex stops proceed with [] so archive
          // is not machine-wide blocked by schema drift.
          if (await hasCodexStopContext()) return null;
          return [];
        }
      };

      const readAllRuntimesForStop = async () => {
        try {
          return (await readRuntimes({ strict: true })).filter(runtime =>
            runtime.hub === configuration.apiUrl
            && runtime.authHash === runtimeAuthHash()
          );
        } catch (error) {
          logger.warn(
            `[RUNNER RUN] Codex runtime registry unreadable during stop of ${sessionId}: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
          if (sessionId.startsWith('PID-')) return null;
          if (await hasCodexStopContext()) return null;
          return [];
        }
      };

      const finishWithOrphanSweep = async (
        base: 'stopped' | 'already_gone' | 'unknown'
      ): Promise<'stopped' | 'already_gone' | 'still_alive' | 'unknown'> => {
        const liveRuntimes = await readLiveRuntimesForStop();
        if (liveRuntimes === null) return 'still_alive';
        const protectedTrackedPids = trackedSharedWrapperPidsWithSiblings(
          pidToTrackedSession.entries(),
          sessionId
        );
        const orphanStatus = await reapRunnerSpawnedOrphans(sessionId, {
          killTree: (pid) => killProcessTreeByPid(pid, false, undefined, signalDeadlines.get(pid)),
          prepare: (target) => target.needsPublicationDrain === false ? Promise.resolve(true)
            : prepareSessionStop(sessionId, target.pid, target.startMarker ?? undefined),
          findTargets: (id) => findStopSessionOrphanTargets(
            id,
            (sid, pid) => shouldSkipOrphanPid(liveRuntimes, protectedTrackedPids, sid, pid)
          ),
        });
        if (orphanStatus === 'still_alive') {
          logger.debug(`[RUNNER RUN] Orphan argv sweep left live PIDs for session ${sessionId}`);
          return 'still_alive';
        }
        if (orphanStatus === 'stopped') {
          rememberVerifiedExit(sessionId);
          return 'stopped';
        }
        return base;
      };

      const { findRuntime } = await import('@/codex/shared/registry');
      const sharedRuntime = await findRuntime(sessionId);
      if (sharedRuntime) {
        try {
          const { runtimeControl } = await import('@/codex/shared/frontend');
          await runtimeControl(sharedRuntime, 'berry-bot/stopSession', sessionId);
          const tracked = pidToTrackedSession.get(sharedRuntime.pid);
          if (tracked) {
            const detach = detachSharedRootFromWrapper(tracked, sessionId);
            if (detach.kind === 'keep_wrapper' || keepWrapperForSharedSiblings(tracked, sessionId)) {
              // App-server ended this root; sibling roots still need the wrapper.
              // Still argv-sweep other generations; PID filter skips this wrapper.
              logger.debug(
                `[RUNNER RUN] Shared runtime stopped root ${sessionId}; wrapper PID ${sharedRuntime.pid} kept`
              );
              return await finishWithOrphanSweep('stopped');
            }
          }
          // Post-restart: TrackedSession may be gone; registry still lists siblings.
          const liveAfterStop = await readLiveRuntimesForStop();
          if (liveAfterStop === null) return 'still_alive';
          if (wrapperHasActiveSiblingRoots(liveAfterStop, sessionId, sharedRuntime.pid)) {
            logger.debug(
              `[RUNNER RUN] Shared runtime stopped root ${sessionId}; registry siblings keep PID ${sharedRuntime.pid}`
            );
            return await finishWithOrphanSweep('stopped');
          }
          return await finishWithOrphanSweep('stopped');
        } catch (error) {
          logger.warn(
            `[RUNNER RUN] Shared runtime control failed for session ${sessionId} (PID ${sharedRuntime.pid}): ${
              error instanceof Error ? error.message : String(error)
            }`
          );
          // runtimeControl may have partially applied before failing. Never
          // recover from the pre-await snapshot: re-read the strict registry
          // and act on the current record only.
          let freshRuntimes: Awaited<ReturnType<typeof readRuntimes>> | null = null;
          try {
            freshRuntimes = (await readRuntimes({ strict: true })).filter(runtime =>
              runtime.hub === configuration.apiUrl
              && runtime.authHash === runtimeAuthHash()
            );
          } catch (readError) {
            logger.warn(
              `[RUNNER RUN] Codex runtime registry unreadable after shared runtime control failure for session ${sessionId}: ${
                readError instanceof Error ? readError.message : String(readError)
              }`
            );
            return 'still_alive';
          }
          const current = freshRuntimes.find(runtime =>
            runtime.id === sharedRuntime.id && runtime.sessions[sessionId]?.active
          ) ?? freshRuntimes.find(runtime => runtime.sessions[sessionId]?.active)
            ?? freshRuntimes.find(runtime => runtime.id === sharedRuntime.id);
          if (!current || !current.sessions[sessionId]?.active) {
            const finished = await finishWithOrphanSweep('stopped');
            if (finished === 'stopped' || finished === 'already_gone') rememberVerifiedExit(sessionId);
            return finished;
          }
          const wrapperAlive = isProcessAlive(current.pid);
          let wrapperGenerationMatches = false;
          if (wrapperAlive) {
            const wrapperMarker = getProcessStartMarker(current.pid);
            if (wrapperMarker === null || wrapperMarker === undefined || !current.marker) {
              logger.warn(
                `[RUNNER RUN] Shared runtime wrapper marker is unreadable after control failure for session ${sessionId} (PID ${current.pid})`
              );
              return 'still_alive';
            }
            wrapperGenerationMatches = wrapperMarker === current.marker;
          }
          const { saveRuntime } = await import('@/codex/shared/registry');
          const recoveryDeps = {
            isProcessAlive,
            getProcessStartMarker,
            killTree: (pid: number) => killProcessTreeByPid(pid, false, undefined, signalDeadlines.get(pid)),
            saveRuntime,
          };
          if (wrapperGenerationMatches) {
            const recovered = await recoverStuckSharedRuntime(current, sessionId, {
              ...recoveryDeps,
              onFailure: (runtime, reason) => logger.warn(
                `[RUNNER RUN] Could not recover shared runtime ${runtime.id} for session ${sessionId}: ${reason}`
              ),
            });
            if (!recovered) return 'still_alive';
            logger.info(`[RUNNER RUN] Terminated stuck Codex shared runtime for session ${sessionId} (PID ${current.pid})`);
          } else {
            const reaped = await reapOrphanedCodexRuntimeServers([current], sessionId, {
              ...recoveryDeps,
              onFailure: (runtime, reason) => logger.warn(
                `[RUNNER RUN] Could not reap orphaned Codex runtime ${runtime.id} (wrapper ${runtime.pid}, server ${runtime.serverPid ?? 'none'}) for session ${sessionId}: ${reason}`
              ),
            });
            if (!reaped) return 'still_alive';
            logger.info(`[RUNNER RUN] Reaped orphaned Codex app-server for session ${sessionId} (wrapper ${current.pid})`);
          }
          const finished = await finishWithOrphanSweep('stopped');
          if (finished === 'stopped' || finished === 'already_gone') rememberVerifiedExit(sessionId);
          return finished;
        }
      }
      {
        const probeRuntimes = await readAllRuntimesForStop();
        if (probeRuntimes === null) return 'still_alive';
        const blocking = probeRuntimes.filter(runtime => runtime.sessions[sessionId]?.active);
        if (blocking.length > 0) {
          // A live wrapper would have been found above. Binding `active` on a
          // runtime whose wrapper is gone (or recycled) is an orphan from an
          // earlier Runner generation: reap it instead of answering
          // `still_alive` forever. Read every record, not only those whose
          // processes may still be alive: a dead generation's binding must be
          // retired, not left active forever.
          const { saveRuntime } = await import('@/codex/shared/registry');
          let reaped = false;
          try {
            reaped = await reapOrphanedCodexRuntimeServers(blocking, sessionId, {
              isProcessAlive,
              getProcessStartMarker,
              killTree: (pid) => killProcessTreeByPid(pid, false, undefined, signalDeadlines.get(pid)),
              saveRuntime,
              onFailure: (runtime, reason) => logger.warn(
                `[RUNNER RUN] Could not reap orphaned Codex runtime ${runtime.id} (wrapper ${runtime.pid}, server ${runtime.serverPid ?? 'none'}) for session ${sessionId}: ${reason}`
              ),
            });
          } catch (error) {
            logger.warn(
              `[RUNNER RUN] Orphaned Codex runtime recovery threw for session ${sessionId}: ${
                error instanceof Error ? error.message : String(error)
              }`
            );
          }
          if (!reaped) return 'still_alive';
          logger.info(`[RUNNER RUN] Reaped orphaned Codex app-server for session ${sessionId}`);
          const finished = await finishWithOrphanSweep('stopped');
          if (finished === 'stopped' || finished === 'already_gone') rememberVerifiedExit(sessionId);
          return finished;
        }
      }

      // Live Codex runtimes for this hub — used when in-memory sharedSessions
      // only knows the root being archived (post-restart adoption of a new root
      // while older roots remain active only in the durable registry).
      const liveRegistryRuntimes = async () => readLiveRuntimesForStop();
      const registrySiblingsKeepPid = async (pid: number): Promise<boolean | 'unreadable'> => {
        const live = await liveRegistryRuntimes();
        if (live === null) return 'unreadable';
        return wrapperHasActiveSiblingRoots(live, sessionId, pid);
      };

      // KillSession pid fallback must verify the start marker BEFORE any tracked
      // PID match can tree-kill a reused OS pid.
      if (sessionId.startsWith('PID-')) {
        const pid = parseInt(sessionId.slice(4), 10);
        if (Number.isFinite(pid) && pid > 0) {
          const liveForPid = await liveRegistryRuntimes();
          if (liveForPid === null) return 'still_alive';
          const decision = decideRawPidStop({
            alive: isProcessAlive(pid),
            expectedMarker: opts?.processStartMarker,
            currentMarker: getProcessStartMarker(pid),
            hasActiveSharedRoots: pidHasActiveSharedRoots(liveForPid, pid),
          });
          if (decision === 'already_gone') {
            rememberVerifiedExit(sessionId);
            return 'already_gone';
          }
          if (decision === 'unknown') {
            logger.debug(
              `[RUNNER RUN] Raw PID ${pid} stop unconfirmed (missing/mismatched start marker or probe failed)`
            );
            return 'unknown';
          }
          if (decision === 'keep_shared') {
            logger.debug(
              `[RUNNER RUN] PID ${pid} still hosts active shared roots; not tree-killing`
            );
            return await finishWithOrphanSweep('stopped');
          }
          const tracked = pidToTrackedSession.get(pid);
          const logicalId = tracked?.happySessionId ?? pidToConfirmedSessionId.get(pid)
            ?? persistedResumeProcesses.get(pid)?.confirmedSessionId ?? pidToRequestedSessionId.get(pid);
          const flavor = tracked?.happySessionMetadataFromLocalWebhook?.flavor;
          if (logicalId && (!flavor || flavor === 'opencode')
            && !await prepareSessionStop(logicalId, pid, opts?.processStartMarker)) return 'still_alive';
          // Preparation can outlive the target generation. Recheck after that
          // await before signalling a raw PID that the OS may have reused.
          if (!isProcessAlive(pid)) return await finishWithOrphanSweep('already_gone');
          if (getProcessStartMarker(pid) !== opts?.processStartMarker) return 'unknown';
          if (!(await killProcessTreeByPid(pid, false, undefined, signalDeadlines.get(pid)))) return 'still_alive';
          terminated.add(pid);
          rememberVerifiedExit(sessionId);
          return await finishWithOrphanSweep('stopped');
        }
        return 'unknown';
      }

      // After KillSession, findRuntime may miss an inactive binding. Detach the
      // root from sharedSessions without tree-killing siblings. An inactive
      // registry binding is stop evidence (Codex KillSession already archived
      // the root); absent evidence stays unknown across retries.
      const finishKeepWrapperDetach = async (pid: number): Promise<'stopped' | 'already_gone' | 'still_alive' | 'unknown'> => {
        const live = await liveRegistryRuntimes();
        if (live === null) return 'still_alive';
        const binding = sessionRegistryBindingState(live, sessionId, pid);
        if (binding === 'active') return 'still_alive';
        // Base unknown so an argv orphan reap returning stopped is distinguishable
        // from "no orphans" (which would otherwise echo a stopped base).
        const orphan = await finishWithOrphanSweep('unknown');
        if (orphan === 'still_alive') return 'still_alive';
        if (orphan === 'stopped') return 'stopped';
        const decision = decideKeepWrapperArchive(binding);
        if (decision === 'stopped') {
          logger.debug(
            `[RUNNER RUN] Detached shared root ${sessionId}; inactive registry binding confirms stop; PID ${pid} kept`
          );
        } else {
          logger.debug(
            `[RUNNER RUN] Detached shared root ${sessionId} from PID ${pid}; stop unconfirmed without registry evidence`
          );
        }
        return decision;
      };

      for (const [pid, session] of pidToTrackedSession.entries()) {
        if (!session.sharedSessions?.[sessionId]) continue;
        if (detachSharedRootFromWrapper(session, sessionId).kind === 'keep_wrapper') {
          return await finishKeepWrapperDetach(pid);
        }
        // In-memory map had only this root (typical after restart adoption of a
        // newly reported root). Registry may still list older active siblings.
        if (await registrySiblingsKeepPid(pid) !== false) {
          return await finishKeepWrapperDetach(pid);
        }
        // Last shared entry removed — fall through so the wrapper can be stopped.
        break;
      }

      // Try to find by sessionId first (never match raw PID- here — handled above).
      for (const [pid, session] of pidToTrackedSession.entries()) {
        if (session.happySessionId === sessionId ||
          session.requestedHappySessionId === sessionId) {

          // Primary match, but live shared siblings still use this wrapper
          // (KillSession may already have cleared this id from sharedSessions).
          if (keepWrapperForSharedSiblings(session, sessionId)) {
            return await finishKeepWrapperDetach(pid);
          }

          // Post-restart: TrackedSession may only list the newly reported root
          // while older roots remain active in the durable registry on this PID.
          // Archiving the new root must not tree-kill those siblings.
          if (await registrySiblingsKeepPid(pid) !== false) {
            detachSharedRootFromWrapper(session, sessionId);
            return await finishKeepWrapperDetach(pid);
          }

          let treeTerminationVerified = false;
          if (session.startedBy === 'runner') {
            // Adopted post-restart sessions have no ChildProcess handle — still
            // tree-kill so agent grandchildren cannot outlive the wrapper.
            // Require a persisted start marker; without it (or on mismatch), do
            // not kill by tracked PID — fall through to argv discovery.
            if (!session.childProcess) {
              const persisted = persistedResumeProcesses.get(pid);
              if (!persisted?.processStartMarker) {
                logger.debug(
                  `[RUNNER RUN] Adopted PID ${pid} has no start marker; refusing tracked kill for ${sessionId}`
                );
                const orphan = await finishWithOrphanSweep('unknown');
                if (orphan === 'still_alive') return 'still_alive';
                if (orphan === 'stopped') return 'stopped';
                return 'unknown';
              }
              const generation = probeRecoveredProcessGeneration(pid, persisted);
              if (generation === 'quarantined') return 'still_alive';
              if (generation === 'exited') {
                logger.debug(
                  `[RUNNER RUN] Adopted PID ${pid} generation mismatch; dropping stale tracking for ${sessionId}`
                );
                discardStaleProcess(pid);
                continue;
              }
            }
            try {
              if (!await prepareSessionStop(sessionId, pid, persistedResumeProcesses.get(pid)?.processStartMarker)) return 'still_alive';
              // Preparation can outlive the target generation (same recheck as
              // the raw-PID path): never signal a dead or recycled PID.
              if (!isProcessAlive(pid)) return await finishWithOrphanSweep('already_gone');
              const trackedMarker = persistedResumeProcesses.get(pid)?.processStartMarker;
              if (trackedMarker && getProcessStartMarker(pid) !== trackedMarker) return 'unknown';
              const reportStop: Parameters<typeof killProcessTreeByPid>[2] = report => {
                logger.debug('[RUNNER RUN] Windows tree stop confirmation', { sessionId, pid, ...report });
              };
              const treeStopped = session.childProcess
                ? await killProcessByChildProcess(session.childProcess, false, reportStop, signalDeadlines.get(pid))
                : await killProcessTreeByPid(pid, false, reportStop, signalDeadlines.get(pid));
              if (!treeStopped) {
                logger.debug(`[RUNNER RUN] Process tree for session ${sessionId} is still alive after stop request`);
                return 'still_alive';
              }
              treeTerminationVerified = true;
              terminated.add(pid);
              logger.debug(`[RUNNER RUN] Requested termination for runner-spawned session ${sessionId}`);
            } catch (error) {
              logger.debug(`[RUNNER RUN] Failed to kill session ${sessionId}:`, error);
              return 'still_alive';
            }
          } else {
            // For externally started sessions, try to kill by PID
            try {
              if (!await prepareSessionStop(sessionId, pid)) return 'still_alive';
              if (!isProcessAlive(pid)) return await finishWithOrphanSweep('already_gone');
              if (!(await killProcess(pid, false, signalDeadlines.get(pid)))) return 'still_alive';
              terminated.add(pid);
              logger.debug(`[RUNNER RUN] Requested termination for external session PID ${pid}`);
            } catch (error) {
              logger.debug(`[RUNNER RUN] Failed to kill external session PID ${pid}:`, error);
              return 'still_alive';
            }
          }

          // A stop request starts termination but does not prove that a detached
          // child is gone. Keep its Berry Bot-row dedupe key until exit/stale detection.
          const existingSessionId = existingSessionIdByChildPid.get(pid);
          if (existingSessionId) {
            spawnSession.markChildStopping(existingSessionId);
          }
          const deadline = Date.now() + 5_000;
          // Full-tree termination already proved this generation exited. A
          // second raw-PID probe can observe an unrelated, newly reused PID.
          while (!treeTerminationVerified && isProcessAlive(pid) && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          if (!treeTerminationVerified && isProcessAlive(pid)) {
            logger.debug(`[RUNNER RUN] Session ${sessionId} process ${pid} is still alive after stop request`);
            return 'still_alive';
          }
          if (session.happySessionId) rememberVerifiedExit(session.happySessionId);
          if (session.requestedHappySessionId) rememberVerifiedExit(session.requestedHappySessionId);
          rememberVerifiedExit(`PID-${pid}`);
          pidToTrackedSession.delete(pid);
          pidToRequestedSessionId.delete(pid);
          pidToConfirmedSessionId.delete(pid);
          if (persistedResumeProcesses.delete(pid)) persistResumeProcesses();
          logger.debug(`[RUNNER RUN] Removed terminated session ${sessionId} from tracking`);
          return await finishWithOrphanSweep('stopped');
        }
      }

      // Webhook timeout can remove the normal TrackedSession before the process
      // actually exits. Retain the requested Berry Bot ID -> PID relation so Hub can
      // still terminate that exact generation by Berry Bot ID.
      const fallbackPids = new Set([
        ...pidToRequestedSessionId.keys(),
        ...pidToConfirmedSessionId.keys(),
        ...persistedResumeProcesses.keys(),
      ]);
      for (const pid of fallbackPids) {
        const persisted = persistedResumeProcesses.get(pid);
        const requestedSessionId = pidToRequestedSessionId.get(pid) ?? persisted?.requestedSessionId;
        const confirmedSessionId = pidToConfirmedSessionId.get(pid) ?? persisted?.confirmedSessionId;
        if (requestedSessionId !== sessionId && confirmedSessionId !== sessionId) continue;
        if (isProcessAlive(pid)) {
          if (!persisted) return 'still_alive';
          const generation = probeRecoveredProcessGeneration(pid, persisted);
          if (generation === 'quarantined') return 'still_alive';
          if (generation === 'exited') {
            // PID reuse: drop the stale mapping, but do NOT claim already_gone
            // or write a verified-exit tombstone — the Berry Bot CLI for this session
            // may still be alive under a different PID (#1910). Continue so
            // other fallback PIDs / argv orphan scan can still reap it.
            discardStaleProcess(pid);
            continue;
          }
          const liveForPid = await liveRegistryRuntimes();
          if (liveForPid === null) return 'still_alive';
          if (wrapperHasActiveSiblingRoots(liveForPid, sessionId, pid)) {
            // Keep this shared wrapper; siblings alone are not stop proof for
            // this root — require an inactive registry binding (KillSession ack).
            const binding = sessionRegistryBindingState(liveForPid, sessionId, pid);
            if (binding === 'active') return 'still_alive';
            const orphan = await finishWithOrphanSweep('unknown');
            if (orphan === 'still_alive') return 'still_alive';
            if (orphan === 'stopped') return 'stopped';
            const decision = decideKeepWrapperArchive(binding);
            logger.debug(
              `[RUNNER RUN] Persisted PID ${pid} hosts active shared siblings for ${sessionId}; archive=${decision}`
            );
            return decision;
          }
          if (!await prepareSessionStop(sessionId, pid, persisted.processStartMarker)) return 'still_alive';
          // Preparation can outlive the target generation (same recheck as
          // the raw-PID path): never signal a dead or recycled PID.
          if (!isProcessAlive(pid)) return await finishWithOrphanSweep('already_gone');
          if (persisted.processStartMarker && getProcessStartMarker(pid) !== persisted.processStartMarker) return 'unknown';
          if (!(await killProcessTreeByPid(pid, false, undefined, signalDeadlines.get(pid)))) return 'still_alive';
          terminated.add(pid);
          if (requestedSessionId) rememberVerifiedExit(requestedSessionId);
          if (confirmedSessionId) rememberVerifiedExit(confirmedSessionId);
          rememberVerifiedExit(`PID-${pid}`);
          pidToRequestedSessionId.delete(pid);
          pidToConfirmedSessionId.delete(pid);
          if (persistedResumeProcesses.delete(pid)) persistResumeProcesses();
          releaseRecoveredSpawnDedupe(pid, existingSessionIdByChildPid, spawnSession);
          return await finishWithOrphanSweep('stopped');
        }
        if (requestedSessionId) rememberVerifiedExit(requestedSessionId);
        if (confirmedSessionId) rememberVerifiedExit(confirmedSessionId);
        rememberVerifiedExit(`PID-${pid}`);
        pidToRequestedSessionId.delete(pid);
        pidToConfirmedSessionId.delete(pid);
        if (persistedResumeProcesses.delete(pid)) persistResumeProcesses();
        releaseRecoveredSpawnDedupe(pid, existingSessionIdByChildPid, spawnSession);
        return await finishWithOrphanSweep('already_gone');
      }

      // Maps missed (or marker-mismatch cleared a stale row). Scan live argv for
      // `--started-by runner` + this Berry Bot session id and tree-kill matches —
      // excluding PIDs that still host active shared sibling roots (registry
      // and/or in-memory tracked wrappers).
      {
        const liveRuntimes = await readLiveRuntimesForStop();
        if (liveRuntimes === null) return 'still_alive';
        const protectedTrackedPids = trackedSharedWrapperPidsWithSiblings(
          pidToTrackedSession.entries(),
          sessionId
        );
        const orphanStatus = await reapRunnerSpawnedOrphans(sessionId, {
          killTree: (pid) => killProcessTreeByPid(pid, false, undefined, signalDeadlines.get(pid)),
          prepare: (target) => target.needsPublicationDrain === false ? Promise.resolve(true)
            : prepareSessionStop(sessionId, target.pid, target.startMarker ?? undefined),
          findTargets: (id) => findStopSessionOrphanTargets(
            id,
            (sid, pid) => shouldSkipOrphanPid(liveRuntimes, protectedTrackedPids, sid, pid)
          ),
        });
        if (orphanStatus === 'still_alive') {
          logger.debug(`[RUNNER RUN] Orphan argv reap still_alive for session ${sessionId} (scan_failed or kill left live PIDs)`);
          return 'still_alive';
        }
        if (orphanStatus === 'stopped') {
          rememberVerifiedExit(sessionId);
          logger.debug(`[RUNNER RUN] Reaped argv-orphan PID(s) for session ${sessionId}`);
          return 'stopped';
        }
        // An inactive binding confirms KillSession even for the last root,
        // whose wrapper may still be finishing cleanup after tracking loss.
        // Sibling protection alone remains insufficient proof of archival.
        const binding = sessionRegistryBindingState(liveRuntimes, sessionId);
        // Protected wrappers hosting only other sessions must not mask this
        // session's verified exit, or hub-side stop reconciles (resume cleanup,
        // KillSession archival) stall on 'unknown' instead of 'already_gone'.
        if (binding !== 'absent' || sessionRuntimeHasActiveSiblings(liveRuntimes, sessionId)
            || (protectedTrackedPids.size > 0 && !hasVerifiedExit(sessionId))) {
          const decision = decideKeepWrapperArchive(binding);
          logger.debug(
            `[RUNNER RUN] Session ${sessionId}; shared binding=${binding}; archive=${decision}`
          );
          return decision === 'still_alive' ? 'still_alive' : decision;
        }
      }

      if (hasVerifiedExit(sessionId)) {
        logger.debug(`[RUNNER RUN] Session ${sessionId} was previously observed exited`);
        return 'already_gone';
      }

      // PID- targets are handled before tracked/persisted matches above so a
      // reused OS pid cannot be tree-killed via happySessionId coincidence.

      // No PID matched and no verified-exit tombstone — distinct from
      // still_alive so callers reconciling stale rows are not blocked forever,
      // while callers that just spawned this id can treat unknown defensively.
      logger.debug(`[RUNNER RUN] Session ${sessionId} not found without verified exit`);
      return 'unknown';
    };

    // Late RPC retries join the same operation, but every attempt records its
    // own intentional PIDs and releases the ones this attempt did not
    // terminate: a preserved shared wrapper or a child the stop left alive
    // must not suppress its later real unexpected exit.
    const stopSession = coalesceStopRequests(async (
      sessionId: string,
      opts?: { processStartMarker?: string }
    ): Promise<'stopped' | 'already_gone' | 'still_alive' | 'unknown'> => {
      const intentional = markIntentionalStop(sessionId);
      const terminated = new Set<number>();
      try {
        return await attemptStopSession(sessionId, opts, terminated);
      } finally {
        for (const pid of intentional.marked) {
          if (!(intentional.withExitListener.has(pid) && terminated.has(pid))) intentionallyStoppedPids.delete(pid);
        }
      }
    });

    // A reused PID invalidates a binding, not every runtime for that session.
    const discardStaleProcess = (pid: number) => {
      pidToErrorAwaiter.get(pid)?.(`Session process PID ${pid} generation changed before startup was confirmed`);
      pidToTrackedSession.delete(pid);
      pidToAwaiter.delete(pid);
      pidToErrorAwaiter.delete(pid);
      pidToRequestedSessionId.delete(pid);
      pidToConfirmedSessionId.delete(pid);
      if (persistedResumeProcesses.delete(pid)) persistResumeProcesses();
      releaseRecoveredSpawnDedupe(pid, existingSessionIdByChildPid, spawnSession);
    };

    // Handle child process exit
    const onChildExited = (pid: number, exitCode?: number | null) => {
      pidToErrorAwaiter.get(pid)?.(`Session process PID ${pid} exited before startup was confirmed`);
      const session = pidToTrackedSession.get(pid);
      for (const id of Object.keys(session?.sharedSessions ?? {})) rememberVerifiedExit(id);
      const requestedSessionId = session?.requestedHappySessionId ?? pidToRequestedSessionId.get(pid);
      if (requestedSessionId) rememberVerifiedExit(requestedSessionId);
      const confirmedSessionId = session?.happySessionId ?? pidToConfirmedSessionId.get(pid);
      if (confirmedSessionId) rememberVerifiedExit(confirmedSessionId);
      rememberVerifiedExit(`PID-${pid}`);
      logger.debug(`[RUNNER RUN] Removing exited process PID ${pid} from tracking`);
      const existingSessionId = existingSessionIdByChildPid.get(pid);
      if (existingSessionId) {
        spawnSession.onChildExited(existingSessionId);
        existingSessionIdByChildPid.delete(pid);
      }
      // Tell the hub this generation died, unless we killed it on purpose.
      // The marker from the durable resume record outlives a dropped
      // TrackedSession (webhook timeout), so a late exit still carries the
      // generation the hub compares against.
      const intentional = intentionallyStoppedPids.delete(pid);
      const notices = buildChildExitNotices({
        pid,
        processStartMarker: persistedResumeProcesses.get(pid)?.processStartMarker,
        tracked: session,
        requestedSessionId,
        confirmedSessionId,
        existingSessionId
      }, { time: Date.now(), intentional, exitCode });
      for (const notice of notices) reportChildExitToHub(notice);
      pidToTrackedSession.delete(pid);
      pidToAwaiter.delete(pid);
      pidToErrorAwaiter.delete(pid);
      pidToRequestedSessionId.delete(pid);
      pidToConfirmedSessionId.delete(pid);
      webhookTimeoutOrphanPids.delete(pid);
      if (persistedResumeProcesses.delete(pid)) persistResumeProcesses();
    };

    let requestVersionHandoff: ((trigger: 'control' | 'rpc', mode?: 'idle' | 'forced') => Promise<'started' | 'already_current' | 'disabled' | 'busy'>) | null = null;

    // Start control server
    const controlGeneration = randomUUID();
    const controlKey = randomUUID();
    const { port: controlPort, stop: stopControlServer } = await startRunnerControlServer({
      controlKey, canManage, canStop: () => ownsService && !cleanupStarted,
      getChildren: getCurrentChildren,
      stopSession: managed(stopSession),
      spawnSession: managed(spawnSession),
      requestShutdown: () => requestShutdown('berry-bot-cli'),
      requestHandoff: (mode?: 'idle' | 'forced') => requestVersionHandoff ? requestVersionHandoff('control', mode) : Promise.resolve('disabled'),
      onHappySessionWebhook
    });

    // Baseline mtime at runner-process start. Immutable: per Codex review #814
    // [Major], we must NOT refresh this on a failed handoff because the
    // heartbeat writes it into runner.state.json, and downstream
    // isRunnerRunningCurrentlyInstalledHappyVersion() compares the stored
    // value against the live installed mtime - if they match, the live
    // (still-stale) runner is reported as current. Throttle handoff attempts
    // via nextHandoffAttemptAt below instead of mutating this baseline.
    const startedWithCliMtimeMs = getInstalledCliMtimeMs();
    // Snapshot original CLI argv via the project's canonical normalizer so the
    // heartbeat's self-restart handoff can rebuild the same `runner start-sync
    // --workspace-root ...` invocation instead of losing flags.
    //
    // Codex review #814 [Major]: previously `process.argv.slice(2)` was used,
    // but in compiled binary mode (`bun build --compile`) the raw argv shape is
    // `[berry-bot, runner, start-sync, ...]` so slice(2) produced `['start-sync', ...]`.
    // The replacement then spawned `berry-bot start-sync ...`, which `resolveCommand`
    // now rejects as an unknown top-level command (previously it fell back to
    // Claude). `getCliArgs()` strips runtime + entrypoint
    // correctly in all execution modes.
    //
    // Defensive guard: only replay the captured argv when it actually starts
    // with `runner`. If the normalizer ever returns something else (unexpected
    // shape, future refactor), fall back to the safe default so the handoff
    // can never resolve to a non-runner command.
    const rawStartedWithArgv = getCliArgs();
    const startedWithArgv = rawStartedWithArgv[0] === 'runner'
      ? rawStartedWithArgv
      : ['runner', 'start-sync'];
    // Snapshot at start: did this runner opt out of version handoff via env?
    // Persisted to runner.state.json so a later `berry-bot runner start` from a
    // shell where the env var is NOT set can still honour the opt-out
    // (Codex review #814 [Major] - controlClient.ts:192 fix).
    const startedWithVersionHandoffDisabled = process.env.BERRY_DISABLE_VERSION_HANDOFF === '1';

    // Write initial runner state (no lock needed for state file)
    const fileState: RunnerLocallyPersistedState & { controlGeneration: string; installationGeneration: number } = {
      controlGeneration, installationGeneration: installation.generation,
      sharedCodexRuntime: true,
      pid: process.pid,
      httpPort: controlPort,
      startTime: new Date().toLocaleString(),
      startedWithCliVersion: packageJson.version,
      startedWithCliMtimeMs,
      startedWithApiUrl: configuration.apiUrl,
      startedWithMachineId: machineId,
      startedWithCliApiTokenHash: hashRunnerCliApiToken(configuration.cliApiToken),
      startedWithExtraHeadersHash: hashRunnerExtraHeaders(configuration.extraHeaders),
      startedWithArgv,
      startedWithVersionHandoffDisabled,
      runnerLogPath: logger.logFilePath
    };
    const publishService = () => {
      const keyPath = `${configuration.runnerStateFile}.control`;
      const temp = `${keyPath}.${randomUUID()}`;
      writeFileSync(temp, JSON.stringify({ generation: controlGeneration, pid: process.pid, port: controlPort, secret: controlKey }),
        { mode: 0o600, flag: 'wx' });
      renameSync(temp, keyPath);
      writeRunnerState(fileState);
    };
    publishService();
    logger.debug('[RUNNER RUN] Runner state written');

    // Prime the out-of-process watchdog heartbeat immediately so the
    // watchdog sees a live runner right away (the first interval tick may be
    // a full heartbeat interval away), and install the watchdog LaunchAgent.
    // Fire-and-forget: the watchdog is best-effort and must never block
    // runner startup.
    // The supervisor's stdout is a file it opened once and appends to for as long as this runner (and every runner it
    // restarts) lives: cap it before anything else can write to it, keeping its bounded tail in this session's log.
    try {
        const adoption = adoptInheritedStdio({
            logDir: configuration.logsDir,
            sessionLogPath: logger.logFilePath,
        })
        const described = describeAdoption(adoption)
        if (described) logger.debug(described)
    } catch (error) {
        logger.debug(`[STDIO] could not cap the supervisor sink: ${error instanceof Error ? error.message : String(error)}`)
    }

    touchRunnerHeartbeat();
    void ensureWatchdogInstalled().catch(() => {
      // Swallowed inside ensureWatchdogInstalled too; belt and braces so an
      // unexpected rejection can never surface as an unhandled rejection.
    });

    // Prepare initial runner state
    const initialRunnerState: RunnerState = {
      status: 'offline',
      pid: process.pid,
      httpPort: controlPort,
      startedAt: Date.now(),
      capabilities: { ...RUNNER_CAPABILITIES }
    };

    const isRunnerSuperseded = (): boolean => {
      try {
        if (!existsSync(configuration.runnerStateFile)) {
          return false;
        }
        const raw = JSON.parse(readFileSync(configuration.runnerStateFile, 'utf-8')) as { pid?: unknown };
        return typeof raw.pid === 'number' && raw.pid !== process.pid;
      } catch {
        return false;
      }
    };

    // Shared HubEntryManager for runner REST registration, machine socket,
    // model relay, and active-entry broadcast to live/newly-spawned sessions.
    runnerHubEntryManager = new HubEntryManager({
      primaryUrl: configuration.apiUrl,
      fallbackUrlsEnv: process.env.BERRY_API_FALLBACK_URLS,
      failoverAfter: resolveFailoverThreshold(process.env.BERRY_API_FAILOVER_AFTER),
      enablePrimaryProbe: true,
      stateFilePath: activeHubEntryFilePath(),
      persistState: true,
      isSuperseded: isRunnerSuperseded,
    });
    setSharedHubEntryManager(runnerHubEntryManager);

    // Create API client bound to runner's HubEntryManager so startup registration
    // automatically fails over across BERRY_API_FALLBACK_URLS when primary is down.
    const api = await ApiClient.create({ hubEntryManager: runnerHubEntryManager });

    const workspaceRoots = resolveWorkspaceRoots(options.workspaceRoots);
    logger.debug(`[RUNNER RUN] Workspace roots: ${workspaceRoots?.join(', ') ?? '(not set)'}`);

    // Get or create machine (with retry for transient connection errors)
    const machine = await withRetry(
      () => api.getOrCreateMachine({
        machineId,
        metadata: buildMachineMetadata({
            workspaceRoots,
            startedCliMtimeMs: startedWithCliMtimeMs,
            asRunner: true,
        }),
        runnerState: initialRunnerState
      }),
      {
        maxAttempts: 60,
        minDelay: 1000,
        maxDelay: 30000,
        shouldRetry: isRetryableConnectionError,
        onRetry: (error, attempt, nextDelayMs) => {
          // The in-process heartbeat interval is only armed after
          // registration succeeds, so this retry loop is the last place
          // liveness is asserted for a long stretch (up to ~30min of
          // backoff). Refresh the watchdog heartbeat on every retry or a
          // healthy-but-retrying supervised runner looks frozen and gets
          // kill -9'd by the out-of-process watchdog.
          touchRunnerHeartbeat();
          const errorMsg = error instanceof Error ? error.message : String(error)
          logger.debug(`[RUNNER RUN] Failed to register machine (attempt ${attempt}), retrying in ${nextDelayMs}ms: ${errorMsg}`)
        }
      }
    );
    logger.debug(`[RUNNER RUN] Machine registered: ${machine.id}`);
    // Persist the active hub entry (primary or fallback succeeded during registration)
    // so live sessions and new spawns immediately converge on the working entry.
    runnerHubEntryManager.persistCurrentEntry();

    // Notify all confirmed session children (via staggered SIGUSR2 in addition to
    // the atomic active-hub-entry.json file) whenever the runner switches active
    // hub entry so live sessions smoothly migrate their sockets without a
    // simultaneous reconnect storm.
    let cancelPendingHubEntrySignals: (() => void) | null = null;
    const notifySessionsOfHubEntryChange = (nextEntry: string, reason: string, previousEntry: string): void => {
      logger.debug(`[RUNNER RUN] Hub entry changed ${previousEntry} -> ${nextEntry} (reason=${reason}); notifying active sessions`);
      if (isWindows()) return;
      cancelPendingHubEntrySignals?.();
      const pids = new Set<number>();
      for (const pid of pidToTrackedSession.keys()) pids.add(pid);
      for (const pid of pidToConfirmedSessionId.keys()) pids.add(pid);
      for (const pid of existingSessionIdByChildPid.keys()) pids.add(pid);
      cancelPendingHubEntrySignals = dispatchStaggeredHubEntrySignals(pids, {
        batchSize: HUB_ENTRY_SIGNAL_BATCH_SIZE,
        batchIntervalMs: HUB_ENTRY_SIGNAL_BATCH_INTERVAL_MS,
        shouldSkip: (pid) => {
          if (pidToAwaiter.has(pid)) {
            logger.debug(`[RUNNER RUN] Skipping hub-entry SIGUSR2 for pid ${pid}: still in bootstrap window`);
            return true;
          }
          return false;
        },
        onError: (pid, error) => {
          logger.debug(`[RUNNER RUN] Hub-entry SIGUSR2 to pid ${pid} failed:`, error);
        },
      });
    };
    const unsubscribeHubEntryChange = runnerHubEntryManager.onChange(notifySessionsOfHubEntryChange);

    // Hub 'session-wake' relay: the hub has queued messages for a session but
    // its session-scoped socket is not connected. Find the owning child
    // process and nudge it with SIGUSR2, whose handler in the session process
    // forces an immediate socket reconnect (ApiSessionClient.wake). Best
    // effort — a session that is still spawning (no pid yet) or already gone
    // keeps the pre-existing recovery path: the socket's own reconnection
    // replays queued messages via the session-alive handshake.
    const wakeSessionSocket = (sessionId: string): void => {
        const pids = new Set<number>();
        for (const [pid, tracked] of pidToTrackedSession) {
            if (tracked.happySessionId === sessionId || tracked.requestedHappySessionId === sessionId) {
                pids.add(pid);
            } else if (tracked.sharedSessions && sessionId in tracked.sharedSessions) {
                pids.add(pid);
            }
        }
        for (const [pid, sid] of pidToRequestedSessionId) {
            if (sid === sessionId) pids.add(pid);
        }
        for (const [pid, sid] of pidToConfirmedSessionId) {
            if (sid === sessionId) pids.add(pid);
        }
        for (const [pid, sid] of existingSessionIdByChildPid) {
            if (sid === sessionId) pids.add(pid);
        }
        for (const [pid, sharedIds] of recoveredSharedSessionsByPid) {
            if (sharedIds.has(sessionId)) pids.add(pid);
        }
        for (const pid of pids) {
            // Bootstrap-window guard: a pid still awaiting its first session
            // confirmation has not installed the SIGUSR2 wake handler yet —
            // signalling it now kills the child (the crash surfaces as the
            // bare "An unknown error occurred (Unexpected)" pre-init fatal).
            // The socket reconnects on its own once the session attaches, so
            // skipping is safe.
            if (pidToAwaiter.has(pid)) {
                logger.debug(`[RUNNER RUN] Skipping session-wake for pid ${pid} (session ${sessionId}): still in bootstrap window`);
                continue;
            }
            try {
                process.kill(pid, 'SIGUSR2');
                logger.debug(`[RUNNER RUN] Sent session-wake signal to pid ${pid} for session ${sessionId}`);
            } catch (error) {
                logger.debug(`[RUNNER RUN] Session-wake signal to pid ${pid} failed:`, error);
            }
        }
    };

    // Create realtime machine session
    const createMachineClient = () => {
      const client = api.machineSyncClient(machine, {
        workspaceRoots,
        getAliveSessionIds: () => collectAliveSessionIds({
          trackedByPid: pidToTrackedSession,
          sessionIdByChildPid: existingSessionIdByChildPid,
          confirmedSessionIdByPid: pidToConfirmedSessionId,
          sharedSessionsByPid: recoveredSharedSessionsByPid,
          isChildStopping: (sessionId) => spawnSession.isChildStopping(sessionId)
        }),
        onSessionWake: wakeSessionSocket,
        isRelaySuperseded: isRunnerSuperseded
      });
      // The relay's model-stream calls draining is the event a deferred handoff waits
      // for. Optional on a machine-client build without `onRelayIdle`; until such a
      // build, the intent's own short bounded poll finds the quiet window anyway.
      (client as { onRelayIdle?: (listener: () => void) => void }).onRelayIdle?.(() => nudgeHandoffIntent?.());
      return client;
    };

    // Set RPC handlers
    let apiMachine = createMachineClient();
    const connectMachine = () => {
      if (!canManage()) throw new Error('Service stopped during registration');
      apiMachine.setRPCHandlers({
        spawnSession: managed(spawnSession),
        stopSession: managed(stopSession),
        requestShutdown: (reason?: 'upgrade' | 'restart') => requestShutdown(reason ?? 'berry-bot-app'),
        requestHandoff: (mode?: 'idle' | 'forced') => requestVersionHandoff ? requestVersionHandoff('rpc', mode) : Promise.resolve('disabled'),
      });
      apiMachine.connect();
    };
    connectMachine();
    // Self-heal recovered sessions after a runner upgrade/restart: confirmed
    // children already finished their bootstrap and installed SIGUSR2. Nudge
    // them with staggered SIGUSR2 so any session whose Hub socket disconnected
    // during the upgrade window immediately syncs active-hub-entry and wakes
    // (already-connected sockets safely no-op in ApiSessionClient.wake()).
    if (!isWindows() && persistedResumeProcesses.size > 0) {
      const recoveredWakePids = [...persistedResumeProcesses.entries()]
        .filter(([pid, record]) => (
          Boolean(record.confirmedSessionId)
          && pidToRequestedSessionId.get(pid) === record.requestedSessionId
          && isProcessAlive(pid)
        ))
        .map(([pid]) => pid);
      if (recoveredWakePids.length > 0) {
        logger.debug(`[RUNNER RUN] Nudging ${recoveredWakePids.length} recovered session(s) after runner startup`);
        dispatchStaggeredHubEntrySignals(recoveredWakePids, {
          batchSize: HUB_ENTRY_SIGNAL_BATCH_SIZE,
          batchIntervalMs: HUB_ENTRY_SIGNAL_BATCH_INTERVAL_MS,
          shouldSkip: (pid) => pidToAwaiter.has(pid) || cleanupStarted,
          onError: (pid, error) => {
            logger.debug(`[RUNNER RUN] Post-restart wake SIGUSR2 to pid ${pid} failed:`, error);
          },
        });
      }
    }
    // Route unexpected child exits to the hub on the same machine socket.
    reportChildExitToHub = (notice) => apiMachine.reportSessionChildExited(notice);
    if (exitsFoundAtStart.length > 0) {
      logger.debug(`[RUNNER RUN] Reporting ${exitsFoundAtStart.length} session process(es) the last runner left that are gone`);
      for (const notice of exitsFoundAtStart) reportChildExitToHub(notice);
    }
    scheduleCursorModelsPrewarm();

    // Visible startup banner. Use console.log so it always appears on stdout,
    // regardless of the verbose/quiet logger setting.
    console.log('');
    console.log('Berry Bot runner started.');
    console.log(`  Workspace roots: ${workspaceRoots?.join(', ') ?? '(not set — browsing and spawning are unrestricted)'}`);
    console.log(`  Hub URL:        ${runnerHubEntryManager.getActiveBaseUrl()}${runnerHubEntryManager.isOnFallback() ? ` (fallback; primary: ${runnerHubEntryManager.getPrimaryBaseUrl()})` : ''}`);
    console.log(`  Machine ID:     ${machine.id}`);
    console.log(`  Control port:   ${controlPort}`);
    console.log('Waiting for sessions. Press Ctrl+C to stop.');
    console.log('');

    reportSpawnOutcomeToHub = (outcome) => {
      void apiMachine.updateRunnerState((state: RunnerState | null) => {
        const baseState: RunnerState = state
          ? { ...state }
          : { status: 'running' };

        if (typeof baseState.pid !== 'number') {
          baseState.pid = process.pid;
        }
        if (typeof baseState.httpPort !== 'number') {
          baseState.httpPort = controlPort;
        }
        if (typeof baseState.startedAt !== 'number') {
          baseState.startedAt = Date.now();
        }

        if (outcome.type === 'success') {
          return {
            ...baseState,
            lastSpawnError: null
          };
        }

        return {
          ...baseState,
          lastSpawnError: {
            message: outcome.details.message,
            pid: outcome.details.pid,
            exitCode: outcome.details.exitCode ?? null,
            signal: outcome.details.signal ?? null,
            at: Date.now()
          }
        };
      }).catch((error) => {
        logger.debug('[RUNNER RUN] Failed to update runner state with spawn outcome', error);
      });
    };

    // Every 60 seconds:
    // 1. Prune stale sessions
    // 2. Check if runner needs update
    // 3. If outdated, restart with latest version
    // 4. Write heartbeat
    const heartbeatIntervalMs = parseInt(process.env.BERRY_RUNNER_HEARTBEAT_INTERVAL || '60000');
    let heartbeatRunning = false
    /**
     * Gate for handoff retries after a real spawn or handover FAILURE (the replacement
     * did not start, or did not register within the handoff wait). Per Codex review
     * #814 [Major], we previously mutated startedWithCliMtimeMs to throttle
     * re-attempts, but that polluted runner.state.json (the heartbeat persists this
     * value) and caused isRunnerRunningCurrentlyInstalledHappyVersion() to lie about
     * the live runner being current. The honest fix: leave startedWithCliMtimeMs
     * immutable, gate handoff entry on this timestamp, and refresh it from the
     * failure paths only.
     *
     * "Busy" — in-flight model streams, management requests, a spawn in its bootstrap
     * window — is NOT a failure and takes no backoff: the intent below keeps the
     * handoff and waits for the quiet window (2026-12 incident: a busy runner took
     * 16m48s to hand off to an OTA-installed 0.2.7 because every busy tick pushed the
     * retry five minutes out).
     */
    let nextHandoffAttemptAt = 0;
    const HANDOFF_RETRY_BACKOFF_MS = Math.max(
        1_000,
        parseInt(process.env.BERRY_RUNNER_HANDOFF_RETRY_BACKOFF_MS || '') || 5 * 60_000,
    );
    let handoffTimer: ReturnType<typeof setInterval> | null = null;

    /**
     * The machine client's handoff-phase report (`ApiMachineClient.reportHandoff`),
     * optional so an older build of that file still fits. Fire-and-forget: never
     * awaited, never allowed to take the handoff down. Said only on transitions —
     * once per intent armed, once per switch begun, once per failure.
     */
    const reportHandoffPhase = (
        phase: 'waiting_idle' | 'switching' | 'manual' | 'unknown',
        reason?: 'busy' | 'other'
    ): void => {
        try {
            (apiMachine as { reportHandoff?: (phase: 'waiting_idle' | 'switching' | 'manual' | 'unknown', reason?: 'busy' | 'other') => void })
                .reportHandoff?.(phase, reason);
        } catch {
            /* reporting must never break the handoff itself */
        }
    };

    /** Whether the installed CLI still differs from the one this runner started with: the only drift a handoff would fix. */
    const handoffDriftStillPresent = (): boolean => {
        const installedCliMtimeMs = getInstalledCliMtimeMs();
        return typeof installedCliMtimeMs === 'number'
            && typeof startedWithCliMtimeMs === 'number'
            && installedCliMtimeMs !== startedWithCliMtimeMs;
    };

    /**
     * One intent to hand off, kept while the runner is busy. Events (a management
     * request draining; the relay's model-stream calls draining, told through the
     * machine client's `onRelayIdle` when that build has it) and a short bounded poll
     * look for the quiet window; the handoff follows it at once. A spawn-failure
     * backoff is waited out, and a manual stop, a disable, a desktop owner or a
     * runner that is stopping cancels the intent.
     */
    const handoffIntent = createHandoffIntent({
        pollIntervalMs: Math.max(50, parseInt(process.env.BERRY_RUNNER_HANDOFF_IDLE_POLL_MS || '') || DEFAULT_HANDOFF_IDLE_POLL_MS),
        isBusy: () => heartbeatRunning
            || activeRequests > 0
            || pidToAwaiter.size > 0
            || (apiMachine.hasPendingRelayCalls?.() ?? false),
        cancelReason: () => {
            if (process.env.BERRY_DISABLE_VERSION_HANDOFF === '1') return 'version handoff is disabled';
            if (installation.owner !== 'headless') return 'the installation is owned by the desktop';
            if (!canManage()) return runnerManuallyStopped() ? 'manual stop' : 'the runner is stopping or transferring';
            if (!handoffDriftStillPresent()) return 'the installed CLI no longer differs from the one this runner started with';
            return null;
        },
        isBackoffActive: () => Date.now() < nextHandoffAttemptAt,
        onQuiet: (trigger) => {
            heartbeatRunning = true;
            void performVersionHandoff(trigger).catch((error) => {
                logger.debug('[RUNNER RUN] Deferred version handoff attempt failed unexpectedly', error);
                heartbeatRunning = false;
            });
        },
        onArmed: (_trigger, cause) => reportHandoffPhase('waiting_idle', cause === 'backoff' ? 'other' : 'busy'),
        onCancelled: (reason) => {
            if (reason === 'manual stop') reportHandoffPhase('manual');
        },
    });
    nudgeHandoffIntent = () => handoffIntent.nudge();

    const performVersionHandoff = async (trigger: HandoffIntentTrigger = 'heartbeat'): Promise<void> => {
      const handoffArgv = startedWithArgv;
      /**
       * Busy is not failure: one intent is kept and the quiet window is watched for.
       * No backoff is taken for it — the handoff follows the streams on its own.
       */
      const deferWhileBusy = () => {
        handoffIntent.arm(trigger);
        heartbeatRunning = false;
      };
      /** A real spawn or handover failure: backoff, so a broken replacement is not respawned every few seconds. */
      const deferHandoffRetry = () => {
        nextHandoffAttemptAt = Date.now() + HANDOFF_RETRY_BACKOFF_MS;
        heartbeatRunning = false;
      };

      // Not ours to hand off (disabled, manual stop, stopping, transfer, a desktop
      // owner): neither an attempt nor an intent; the heartbeat / shutdown paths own
      // those. This is the last fence — every caller checks too, but the intent can
      // fire a moment after a poll last looked.
      if (process.env.BERRY_DISABLE_VERSION_HANDOFF === '1' || installation.owner !== 'headless' || !canManage()) {
        heartbeatRunning = false;
        return;
      }
      // Last synchronous check before spawning a replacement and closing the relay.
      // The version could have come back to ours while the request waited out its
      // 20 ms window or the intent its quiet window: drift that is gone spawns
      // nothing. Existing streams belong to this process; the intent above hands
      // off in the quiet window after they drain, never by interrupting them.
      if (!handoffDriftStillPresent()) {
        logger.debug('[RUNNER RUN] Version handoff no longer needed: the installed CLI no longer differs from the one this runner started with');
        heartbeatRunning = false;
        return;
      }
      if (activeRequests || pidToAwaiter.size || apiMachine.hasPendingRelayCalls?.()) {
        deferWhileBusy();
        return;
      }
      reportHandoffPhase('switching');
      let replacementPid: number | undefined;
      try {
        replacementPid = spawnHappyCLI(handoffArgv, {
          detached: true,
          stdio: 'ignore',
          env: {
            ...process.env,
            BERRY_RUNNER_HANDOFF_FROM_PID: String(process.pid)
          }
        }).pid;
        if (!replacementPid) throw new Error('Replacement did not start');
      } catch (error) {
        logger.debug(`[RUNNER RUN] Failed to spawn replacement runner; staying alive to avoid an offline machine. Next handoff attempt in ${Math.round(HANDOFF_RETRY_BACKOFF_MS / 1000)}s.`, error);
        reportHandoffPhase('unknown', 'other');
        deferHandoffRetry();
        return;
      }

      // Fence both local and Core dispatch before releasing the legacy service lock.
      ownsService = false;
      apiMachine.shutdown();
      try {
        await withServiceLock(() => releaseRunnerLock(runnerLockHandle));
      } catch (error) {
        logger.debug('[RUNNER RUN] Failed to release lock for child handoff; continuing wait anyway', error);
      }

      logger.debug(`[RUNNER RUN] Spawned replacement runner with argv: ${JSON.stringify(handoffArgv)}; released lock; waiting for handoff`);

      const handoffOk = await waitForRunnerHandoff(process.pid, { timeoutMs: 30_000, replacementPid, machineId });
      if (!handoffOk) {
        logger.debug(`[RUNNER RUN] Replacement runner did not register within 30s; attempting to re-acquire lock and stay alive to avoid leaving the machine offline.`);
        const reacquired = await claimService(3);
        if (!reacquired) {
          logger.debug('[RUNNER RUN] Could not re-acquire runner lock after failed handoff; another process holds it. Exiting cleanly.');
          if (handoffTimer) clearInterval(handoffTimer);
          await waitForLaunchHandovers();
          process.exit(0);
          return;
        }
        runnerLockHandle = reacquired;
        await bindRunnerInstallation(machineId);
        ownsService = true;
        publishService();
        apiMachine = createMachineClient();
        connectMachine();
        reportHandoffPhase('unknown', 'other');
        deferHandoffRetry();
        return;
      }

      logger.debug('[RUNNER RUN] Handoff confirmed; clearing heartbeat and exiting cleanly');
      if (handoffTimer) clearInterval(handoffTimer);
      await waitForLaunchHandovers();
      process.exit(0);
    };

    /**
     * A forced upgrade interrupts rather than waits: every live session is
     * stopped through the same path a user's stop takes (receipts, recovery
     * markers and all), and the streams are given a bounded window to drain.
     * Returns how many conversations were stopped, or null when there was
     * nothing to stop — the caller decides what that means for the takeover.
     */
    const stopSessionsForForcedHandoff = async (): Promise<number | null> => {
      const liveSessionIds = new Set<string>();
      for (const session of pidToTrackedSession.values()) {
        if (session.happySessionId) liveSessionIds.add(session.happySessionId);
        else if (session.requestedHappySessionId) liveSessionIds.add(session.requestedHappySessionId);
      }
      for (const sessionId of pidToRequestedSessionId.values()) liveSessionIds.add(sessionId);
      for (const sessionId of pidToConfirmedSessionId.values()) liveSessionIds.add(sessionId);
      if (liveSessionIds.size === 0) return null;
      let stopped = 0;
      for (const sessionId of liveSessionIds) {
        try {
          const outcome = await stopSession(sessionId);
          if (outcome === 'stopped' || outcome === 'already_gone') stopped += 1;
        } catch (error) {
          logger.debug(`[RUNNER RUN] Forced handoff could not stop session ${sessionId}: ${String(error)}`);
        }
      }
      const drainDeadline = Date.now() + 30_000;
      while (pidToAwaiter.size > 0 && Date.now() < drainDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return stopped;
    };

    requestVersionHandoff = async (trigger, mode: 'idle' | 'forced' = 'idle') => {
      if (process.env.BERRY_DISABLE_VERSION_HANDOFF === '1') {
        return 'disabled';
      }
      if (installation.owner !== 'headless' || !canManage()) return 'disabled';
      if (heartbeatRunning || activeRequests || pidToAwaiter.size || cleanupStarted || apiMachine.hasPendingRelayCalls?.()) {
        // Busy: ONE intent is kept and the quiet window is watched for, so 'busy' no
        // longer means "ask again later" — the handoff follows the streams on its
        // own. The answer itself stays 'busy' exactly as before.
        if (mode === 'forced' && !cleanupStarted) {
          // A forced upgrade interrupts instead of waiting: stop the live
          // sessions through the same stop a user presses, then hand over as
          // soon as their streams have drained. If anything still holds the
          // runner after the bounded window, the idle intent takes over — the
          // machine is never left offline for an upgrade's sake.
          const stopped = await stopSessionsForForcedHandoff();
          if (stopped) {
            logger.debug(`[RUNNER RUN] Forced handoff stopped ${stopped} conversation(s); taking over now`);
          }
          if (!(heartbeatRunning || activeRequests || pidToAwaiter.size || cleanupStarted || apiMachine.hasPendingRelayCalls?.())) {
            logger.debug(`[RUNNER RUN] Immediate forced version handoff requested via ${trigger}`);
            heartbeatRunning = true;
            setTimeout(() => {
              void performVersionHandoff(trigger).catch((error) => {
                logger.debug('[RUNNER RUN] Forced version handoff attempt failed unexpectedly', error);
                heartbeatRunning = false;
              });
            }, 20);
            return 'started';
          }
        }
        handoffIntent.arm(trigger);
        return 'busy';
      }
      const installedCliMtimeMs = getInstalledCliMtimeMs();
      if (
        typeof installedCliMtimeMs !== 'number'
        || typeof startedWithCliMtimeMs !== 'number'
        || installedCliMtimeMs === startedWithCliMtimeMs
      ) {
        return 'already_current';
      }
      // A real spawn/handover failure's cooldown is never bypassed by an explicit
      // ask: the intent waits it out and hands off in the quiet window after it
      // ends, so a broken replacement spawn cannot be retried on every request.
      if (Date.now() < nextHandoffAttemptAt) {
        handoffIntent.arm(trigger, 'backoff');
        return 'busy';
      }
      logger.debug(`[RUNNER RUN] Immediate version handoff requested via ${trigger}`);
      heartbeatRunning = true;
      setTimeout(() => {
        void performVersionHandoff(trigger).catch((error) => {
          logger.debug('[RUNNER RUN] Version handoff attempt failed unexpectedly', error);
          heartbeatRunning = false;
        });
      }, 20);
      return 'started';
    };

    const restartOnStaleVersionAndHeartbeat = setInterval(async () => {
      // Out-of-process watchdog heartbeat: refresh unconditionally at the
      // very top of the tick, before any await/network work, so the file only
      // goes stale when the event loop itself is frozen (a previous tick
      // stuck on network I/O still leaves this timer firing — that runner is
      // alive and none of the watchdog's business). When the file does go
      // stale, the external watchdog script kill -9's this process and the
      // guard respawns a fresh runner.
      if (!ownsService) return;
      if (runnerManuallyStopped()) {
        requestShutdown('berry-bot-cli');
        return;
      }
      touchRunnerHeartbeat();

      // A job that inherited the supervisor's stdout writes to it for hours; the cap is checked here as well as at
      // start, so the file stays bounded without waiting for the next restart.
      for (const capped of enforceSinkCap({ logDir: configuration.logsDir, sessionLogPath: logger.logFilePath })) {
        logger.debug(`[STDIO] capped supervisor sink mid-run: ${capped.sink} ${capped.truncatedFrom} bytes → session log ${capped.copiedBytes} bytes`)
      }

      if (heartbeatRunning) {
        return;
      }
      heartbeatRunning = true;

      if (process.env.DEBUG) {
        logger.debug(`[RUNNER RUN] Health check started at ${new Date().toLocaleString()}`);
      }

      // Prune stale sessions (include recovered PIDs from persistedResumeProcesses)
      await refreshRecoveredSharedSessions();
      const pidsToCheck = new Set([
        ...pidToTrackedSession.keys(),
        ...existingSessionIdByChildPid.keys(),
        ...pidToRequestedSessionId.keys(),
        ...pidToConfirmedSessionId.keys(),
        ...persistedResumeProcesses.keys(),
      ]);
      // The heartbeat runs during stop RPCs. Synchronous per-PID WMI probes
      // can block their acknowledgements even after tree shutdown is async.
      const heartbeatTable = isWindows() && pidsToCheck.size
        ? await readWindowsProcessTable(10_000, [...pidsToCheck]) : undefined;
      for (const pid of pidsToCheck) {
        if (heartbeatTable === null) continue; // Failed query is not exit proof.
        if (heartbeatTable ? !heartbeatTable.has(pid) : !isProcessAlive(pid)) {
          // The OS can reap a child before Node dispatches its exit event.
          // Give the listener one heartbeat to supply the actual code.
          const tracked = pidToTrackedSession.get(pid);
          if (tracked?.childProcess && !pendingExitEvent.has(tracked)) {
            pendingExitEvent.add(tracked);
            continue;
          }
          logger.debug(`[RUNNER RUN] Removing stale session with PID ${pid} (process no longer exists)`);
          onChildExited(pid);
          continue;
        }
        const persisted = persistedResumeProcesses.get(pid);
        if (persisted) {
          const currentMarker = heartbeatTable ? heartbeatTable.get(pid)?.marker ?? null : undefined;
          const generation = probeRecoveredProcessGeneration(pid, persisted, currentMarker, !!heartbeatTable);
          if (generation === 'exited') {
            logger.debug(`[RUNNER RUN] Removing stale session with reused PID ${pid}`);
            discardStaleProcess(pid);
          } else if (generation === 'verified' && pidToRequestedSessionId.get(pid) !== persisted.requestedSessionId) {
            pidToRequestedSessionId.set(pid, persisted.requestedSessionId);
            if (persisted.confirmedSessionId) pidToConfirmedSessionId.set(pid, persisted.confirmedSessionId);
            spawnSession.recoverChild(
              persisted.requestedSessionId,
              persisted.confirmedSessionId
                ? { type: 'success', sessionId: persisted.confirmedSessionId }
                : { type: 'error', errorMessage: `Session ${persisted.requestedSessionId} is still starting` }
            );
          }
        }
      }

      // Check if runner needs update.
      // Skip entirely when the operator owns process supervision (systemd, tmux,
      // custom rebuild pipelines, etc.) and source mtimes change for reasons
      // unrelated to an actual npm upgrade. BERRY_DISABLE_VERSION_HANDOFF=1
      // keeps the rest of the heartbeat (session pruning, state file
      // persistence) intact.
      if (installation.owner === 'desktop' || process.env.BERRY_DISABLE_VERSION_HANDOFF === '1') {
        if (process.env.DEBUG) {
          logger.debug('[RUNNER RUN] BERRY_DISABLE_VERSION_HANDOFF=1 set, skipping mtime/version drift self-restart');
        }
      } else {
        const installedCliMtimeMs = getInstalledCliMtimeMs();
        if (typeof installedCliMtimeMs === 'number' &&
            typeof startedWithCliMtimeMs === 'number' &&
            installedCliMtimeMs !== startedWithCliMtimeMs &&
            Date.now() >= nextHandoffAttemptAt) {
          logger.debug('[RUNNER RUN] Runner is outdated, triggering self-restart with latest version');
          await performVersionHandoff();
          return;
        }
      }

      // Before wrecklessly overriting the runner state file, we should check if we are the ones who own it
      // Race condition is possible, but thats okay for the time being :D
      const runnerState = await readRunnerState();
      if (runnerState && runnerState.pid !== process.pid) {
        logger.debug('[RUNNER RUN] Somehow a different runner was started without killing us. We should kill ourselves.')
        ownsService = false;
        requestShutdown('exception', 'Another runner owns service state');
        return;
      }

      // Heartbeat
      try {
        const updatedState: RunnerLocallyPersistedState = {
          ...fileState,
          lastHeartbeat: new Date().toLocaleString()
        };
        writeRunnerState(updatedState);
        if (process.env.DEBUG) {
          logger.debug(`[RUNNER RUN] Health check completed at ${updatedState.lastHeartbeat}`);
        }
      } catch (error) {
        logger.debug('[RUNNER RUN] Failed to write heartbeat', error);
      }

      heartbeatRunning = false;
    }, heartbeatIntervalMs); // Every 60 seconds in production
    handoffTimer = restartOnStaleVersionAndHeartbeat;

    // Setup signal handlers
    const cleanupAndShutdown = async (source: 'berry-bot-app' | 'berry-bot-cli' | 'os-signal' | 'exception' | 'restart' | 'upgrade', errorMessage?: string) => {
      cleanupStarted = true;
      if (!ownsService) process.exit(0);
      logger.debug(`[RUNNER RUN] Starting proper cleanup (source: ${source}, errorMessage: ${errorMessage})...`);

      // A deferred handoff never fires into a shutdown: give the intent up before
      // anything is torn down. A manual stop is the one cancel worth reporting.
      if (handoffIntent.armed() && runnerManuallyStopped()) reportHandoffPhase('manual');
      handoffIntent.dispose('the runner is shutting down');

      // Clear health check interval
      if (restartOnStaleVersionAndHeartbeat) {
        clearInterval(restartOnStaleVersionAndHeartbeat);
        logger.debug('[RUNNER RUN] Health check interval cleared');
      }

      // Update runner state before shutting down (bounded to 3s so half-open sockets cannot hang exit)
      try {
        await apiMachine.updateRunnerState((state: RunnerState | null) => ({
          ...state,
          status: 'shutting-down',
          shutdownRequestedAt: Date.now(),
          shutdownSource: source
        }), { timeoutMs: 3_000 });
      } catch (error) {
        logger.debug('[RUNNER RUN] Failed to update shutting-down runner state before exit', error);
      }

      // Give time for metadata update to send
      await new Promise(resolve => setTimeout(resolve, 100));

      unsubscribeHubEntryChange();
      cancelPendingHubEntrySignals?.();
      cancelPendingHubEntrySignals = null;
      apiMachine.shutdown();
      runnerHubEntryManager.dispose();
      setSharedHubEntryManager(null);
      await stopControlServer();
      await withServiceLock(async () => {
        const current = await readRunnerState();
        if (current && current.pid !== process.pid) return;
        await cleanupRunnerState();
        clearRunnerHeartbeat();
        await fs.rm(`${configuration.runnerStateFile}.control`, { force: true });
        await releaseRunnerLock(runnerLockHandle);
      });

      // The cleanup has run to its end: the fallback's job — exit when a start malforms and this never runs — is done here.
      if (shutdownFallbackTimer !== null) {
        clearTimeout(shutdownFallbackTimer);
        shutdownFallbackTimer = null;
      }

      // Plans still being written into a wrapper's pipe go with the runner if it exits first: waited for, a moment at most.
      await waitForLaunchHandovers();

      logger.debug('[RUNNER RUN] Cleanup completed, exiting process');
      // launchd KeepAlive.SuccessfulExit=false and on-failure supervisors require
      // a nonzero exit for a requested replacement. Never relaunch after a later stop.
      const replacing = (source === 'restart' || source === 'upgrade') && !runnerManuallyStopped();
      process.exit(replacing ? 75 : 0);
    };

    logger.debug('[RUNNER RUN] Runner started successfully, waiting for shutdown request');

    // Wait for shutdown request
    const shutdownRequest = await resolvesWhenShutdownRequested;
    await cleanupAndShutdown(shutdownRequest.source, shutdownRequest.errorMessage);
  } catch (error) {
    logger.debug('[RUNNER RUN][FATAL] Failed somewhere unexpectedly - exiting with code 1', error);
    process.exit(1);
  }
}

export const HUB_ENTRY_SIGNAL_BATCH_SIZE = 4;
export const HUB_ENTRY_SIGNAL_BATCH_INTERVAL_MS = 250;

/**
 * Dispatches hub-entry change SIGUSR2 notifications in staggered batches
 * (default 4 PIDs per batch, 250ms between batches) so dozens of session
 * children do not simultaneously tear down and thundering-herd the new hub entry.
 * Returns a cancel function that clears any pending future batch timers.
 */
export function dispatchStaggeredHubEntrySignals(
  pids: Iterable<number>,
  options: {
    batchSize?: number;
    batchIntervalMs?: number;
    shouldSkip?: (pid: number) => boolean;
    sendSignal?: (pid: number, signal: NodeJS.Signals) => void;
    onError?: (pid: number, error: unknown) => void;
  } = {}
): () => void {
  const batchSize = Math.max(1, options.batchSize ?? HUB_ENTRY_SIGNAL_BATCH_SIZE);
  const batchIntervalMs = Math.max(0, options.batchIntervalMs ?? HUB_ENTRY_SIGNAL_BATCH_INTERVAL_MS);
  const sendSignal = options.sendSignal ?? ((pid, signal) => { process.kill(pid, signal); });
  const uniquePids = Array.from(new Set(pids));
  if (uniquePids.length === 0) {
    return () => {};
  }

  const timers: Array<ReturnType<typeof setTimeout>> = [];
  let cancelled = false;

  const fireBatch = (batch: number[]): void => {
    if (cancelled) return;
    for (const pid of batch) {
      if (options.shouldSkip?.(pid)) {
        continue;
      }
      try {
        sendSignal(pid, 'SIGUSR2');
      } catch (error) {
        options.onError?.(pid, error);
      }
    }
  };

  for (let offset = 0, batchIndex = 0; offset < uniquePids.length; offset += batchSize, batchIndex += 1) {
    const batch = uniquePids.slice(offset, offset + batchSize);
    const delayMs = batchIndex * batchIntervalMs;
    if (delayMs === 0) {
      fireBatch(batch);
    } else {
      const timer = setTimeout(() => {
        fireBatch(batch);
      }, delayMs);
      timer.unref?.();
      timers.push(timer);
    }
  }

  return () => {
    cancelled = true;
    for (const timer of timers) {
      clearTimeout(timer);
    }
    timers.length = 0;
  };
}

export function buildCliArgs(
  agent: string,
  options: SpawnSessionOptions,
  yolo?: boolean
): string[] {
  if (agent === 'gemini') {
    throw new Error('Gemini CLI is no longer supported and cannot be launched (Google sunset the consumer Gemini CLI on 2026-06-18).');
  }
  const agentCommand = agent === 'codex'
    ? 'codex'
    : agent === 'cursor'
      ? 'cursor'
      : agent === 'grok'
        ? 'grok'
        : agent === 'kimi'
          ? 'kimi'
          : agent === 'copilot'
            ? 'copilot'
            : agent === 'opencode'
            ? 'opencode'
            : agent === 'dsh'
              ? 'dsh'
              : agent === 'hermes'
                ? 'hermes'
                : agent === 'berry'
                  ? 'berry'
                  : agent === 'zcode'
                    ? 'zcode'
                    : agent === 'pi'
                      ? 'pi'
                      : agent === 'agy'
                        ? 'agy'
                        : 'claude';
  const args = [agentCommand];
  if (options.resumeSessionId) {
    if (agent === 'codex') {
      args.push('resume', options.resumeSessionId);
    } else if (agent === 'cursor') {
      args.push('--resume', options.resumeSessionId);
    } else if (agent === 'pi') {
      // Pi uses --session-id for exact session resume (RPC mode)
      args.push('--session-id', options.resumeSessionId);
    } else {
      args.push('--resume', options.resumeSessionId);
    }
  }
  // agy headless reuses the existing hub row on reopen/resume via the generic
  // --existing-session-id flow (no PTY special case anymore).
  // Message-level Fork current for Claude: must follow --resume.
  if (options.forkSession && agentCommand === 'claude') {
    args.push('--fork-session');
  }
  // Fork at a message / rewind: native resume-time truncation (v2.1.223+).
  // resume-session-at alone truncates unconditionally.
  if (agentCommand === 'claude' && options.resumeSessionAt) {
    args.push('--resume-session-at', options.resumeSessionAt);
  }
  const startingMode = options.startingMode || 'remote';
  // Codex shares one engine; Runner owns the wrapper, not a remote mode.
  if (agent !== 'codex') args.push('--berry-starting-mode', startingMode);
  args.push('--started-by', 'runner');
  // Stamp the Berry Bot row id on argv for orphan reap after tracking loss (#1910).
  // Adopt-stub (`--berry-session-id`) vs reopen (`--existing-session-id`) are
  // different operations — never collapse them (#1911 Opus Critical + Codex Major).
  // Local HTTP non-UUID sessionId stays on --berry-session-id (reap-only; create
  // ignores non-UUID reserved ids). A UUID sessionId must NOT stamp adopt — that
  // would 404/409 against a non-stub row (#1911 Opus Major @ 09141964c).
  const hubUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (options.existingSessionId) {
    args.push('--existing-session-id', options.existingSessionId);
  } else if (options.reservedSessionId) {
    args.push('--berry-session-id', options.reservedSessionId);
  } else if (options.sessionId && !hubUuid.test(options.sessionId)) {
    args.push('--berry-session-id', options.sessionId);
  }
  if (options.model) {
    args.push('--model', options.model);
  }
  if (options.effort && (agent === 'claude' || agent === 'grok' || agent === 'pi' || agent === 'agy' || agent === 'kimi' || agent === 'copilot')) {
    args.push('--effort', options.effort);
  }
  if (options.modelReasoningEffort && (agent === 'codex' || agent === 'opencode' || agent === 'dsh')) {
    args.push('--model-reasoning-effort', options.modelReasoningEffort);
  }
  if (options.serviceTier && agent === 'codex') {
    args.push('--service-tier', options.serviceTier);
  }
  if (options.collaborationMode && options.collaborationMode !== 'default' && agent === 'codex') {
    args.push('--collaboration-mode', options.collaborationMode);
  }
  if (options.copilotAgentMode && options.copilotAgentMode !== 'interactive' && agent === 'copilot') {
    args.push('--copilot-agent-mode', options.copilotAgentMode);
  }
  // Pi RPC mode has no permission switching; never pass these flags to it
  // (the Pi parser rejects --permission-mode and ignores --yolo).
  // DSH and Hermes both expose native permission modes on this stack.
  if (agent !== 'pi') {
    if (options.permissionMode && (PERMISSION_MODES as readonly string[]).includes(options.permissionMode)) {
      args.push('--permission-mode', options.permissionMode);
    } else if (yolo) {
      args.push('--yolo');
    }
  }
  if (agent === 'cursor' && options.sessionType === 'worktree') {
    // Nested Cursor --worktree inside an existing linked git worktree hangs ACP
    // initialize (banner ignored, but never reaches protocolVersion / cursorSessionId).
    if (!isLinkedGitWorktree(options.directory)) {
      args.push('--cursor-worktree');
      const name = options.worktreeName?.trim();
      if (name) {
        args.push(name);
      }
    }
  }
  return args;
}
