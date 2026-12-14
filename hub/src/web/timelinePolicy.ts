import { agentDirectoryEnabled } from './agentDirectory'
import { TIMELINE_READ_VERSION } from '@berry/protocol/timeline'
import { readHubEnv } from '../config/environment'

/** Capability discovery and the route check the same live setting. Off by default. */
export function timelineReadEnabled(): boolean {
    return readHubEnv('BERRY_TIMELINE_READ') === '1'
}

/**
 * Whether an open timeline surface may answer incremental `patch` results.
 * `BERRY_TIMELINE_PATCH=0` is the whole-page-only switch; see above.
 */
export function timelinePatchEnabled(): boolean {
    return timelineReadEnabled() && readHubEnv('BERRY_TIMELINE_PATCH') !== '0'
}

/** Operational kill switch for fast reads; trigger maintenance is independent of readers. */
export function timelineIndexEnabled(): boolean {
    return readHubEnv('BERRY_TIMELINE_INDEX') !== '0'
}

export function timelineRecoveryEnabled(): boolean {
    return timelineReadEnabled() && timelineIndexEnabled() && readHubEnv('BERRY_TIMELINE_RECOVERY') === '1'
}

export function timelineRangeEnabled(): boolean {
    return readHubEnv('BERRY_TIMELINE_RANGE') === '1'
}

export function changeCheckEnabled(): boolean {
    return timelineReadEnabled() && readHubEnv('BERRY_CHANGE_CHECK') === '1'
}

export function previewBatchEnabled(): boolean {
    return readHubEnv('BERRY_PREVIEW_BATCH') === '1'
}

export function previewPlannerEnabled(): boolean {
    return previewBatchEnabled() && readHubEnv('BERRY_PREVIEW_PLANNER') === '1'
}

export function sessionCommandsEnabled(): boolean {
    return readHubEnv('BERRY_SESSION_COMMANDS') === '1' && readHubEnv('BERRY_COMMAND_LEDGER') !== '0'
}

/** The same live, opt-in contract versions for health and bootstrap. */
export function timelineCapabilities() {
    return {
        ...(timelineReadEnabled() ? { timelineRead: TIMELINE_READ_VERSION } : {}),
        ...(timelineRangeEnabled() ? { timelineRange: 1 } : {}),
        ...(changeCheckEnabled() ? { changeCheck: 1 } : {}),
        ...(previewBatchEnabled() ? { previewBatch: 1 } : {}),
        ...(agentDirectoryEnabled() ? { agentDirectory: 1 } : {}),
        ...(sessionCommandsEnabled() ? { sessionCommands: 1 } : {})
    }
}

const TIMELINE_QUERY_PATH = /^\/api\/sessions\/[^/]+\/timeline\/query$/

/** Whether this request is the pure-read timeline query (write-probe exempt). */
export function isTimelineQueryRequest(method: string, path: string): boolean {
    return method === 'POST' && TIMELINE_QUERY_PATH.test(path)
}

export function isReadOnlyPost(method: string, path: string): boolean {
    return isTimelineQueryRequest(method, path) ||
        (method === 'POST' && (path === '/api/sync/check' || path === '/api/sessions/previews'))
}
