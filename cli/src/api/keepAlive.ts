/**
 * Interval between periodic session keep-alive heartbeats.
 * Kept in a zero-side-effect module so lightweight agent wrappers can share
 * the constant without pulling in socket/child_process imports at module load.
 */
export const SESSION_KEEP_ALIVE_INTERVAL_MS = 10_000

/**
 * How many held prompts one heartbeat may name. A session holding more than this says nothing about any of them, and the
 * hub replays everything as before: a list that cannot be complete says nothing.
 */
export const HELD_LOCAL_IDS_LIMIT = 200
