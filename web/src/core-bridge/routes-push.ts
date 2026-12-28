/**
 * Web Push: the browsers that asked to be woken by the hub. The hub owns the
 * subscriptions (`/api/v1/push`), encrypts and signs every push and decides
 * when one is sent; the old Web's `usePushNotifications` keeps its three
 * routes and this module only speaks the page's shapes around the hub's.
 */

import { isRecord } from './index'
import { coreRequest, parseBodyObject } from './routes-helpers'
import type { RouteDef } from './routes-helpers'

function text(value: unknown): string {
    return typeof value === 'string' ? value.trim() : ''
}

export const pushRoutes: RouteDef[] = [
    // The key a browser subscribes with. The hub without one answers 404
    // `push_not_configured`, which the page shows as "not available".
    {
        method: 'GET',
        pattern: /^\/api\/push\/vapid-public-key$/,
        name: 'getPushVapidPublicKey',
        handler: async (ctx) => {
            const key = await coreRequest(ctx, 'GET', '/api/v1/push/key')
            const publicKey = isRecord(key) && typeof key.publicKey === 'string' ? key.publicKey : ''
            return { body: { publicKey } }
        }
    },
    {
        method: 'POST',
        pattern: /^\/api\/push\/subscribe$/,
        name: 'subscribePushNotifications',
        handler: async (ctx) => {
            const body = parseBodyObject(ctx.req)
            const keys = isRecord(body.keys) ? body.keys : {}
            await coreRequest(ctx, 'PUT', '/api/v1/push/subscriptions', {
                body: {
                    endpoint: text(body.endpoint),
                    keys: { p256dh: text(keys.p256dh), auth: text(keys.auth) }
                }
            })
            return { body: { ok: true } }
        }
    },
    {
        method: 'DELETE',
        pattern: /^\/api\/push\/subscribe$/,
        name: 'unsubscribePushNotifications',
        handler: async (ctx) => {
            const body = parseBodyObject(ctx.req)
            await coreRequest(ctx, 'DELETE', '/api/v1/push/subscriptions', {
                body: { endpoint: text(body.endpoint) }
            })
            return { body: { ok: true } }
        }
    }
]
