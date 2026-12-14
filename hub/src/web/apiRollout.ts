import { createHash } from 'node:crypto'
import type { Context } from 'hono'
import { readHubEnv } from '../config/environment'
import type { WebAppEnv } from './middleware/auth'

/** Missing means the operator's existing per-feature switches stay authoritative.
 * Invalid values must not accidentally expand a canary to the entire fleet. */
export function rolloutPercent(): number {
    const raw = readHubEnv('BERRY_API_ROLLOUT_PERCENT')
    if (raw == null) return 100
    return /^(?:0|[1-9][0-9]?|100)$/.test(raw) ? Number(raw) : 0
}

export function rolloutBucket(namespace: string, userId: number): number {
    const salt = readHubEnv('BERRY_API_ROLLOUT_SEED') ?? 'berry-api-v1'
    const bytes = createHash('sha256').update(JSON.stringify([salt, namespace, userId])).digest()
    return Math.floor(bytes.readUInt32BE(0) * 100 / 0x100000000)
}

/** No request header, client version, endpoint or JWT expiration affects assignment. */
export function enrolled(c: Context<WebAppEnv>): boolean {
    const percent = rolloutPercent()
    if (percent === 100) return true
    const namespace = c.get('namespace'), user = c.get('userId')
    return percent > 0 && !!namespace && Number.isSafeInteger(user) && rolloutBucket(namespace, user) < percent
}
