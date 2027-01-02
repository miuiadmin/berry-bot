import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { registerShellRoutes } from './swShellRoutes'

describe('shell route registration order', () => {
    it('registers the network-first navigation route before the precache route', () => {
        const calls: string[] = []
        const navigationRoute = { kind: 'navigation' }
        registerShellRoutes({
            navigationRoute,
            registerRoute: (route) => { calls.push(`route:${JSON.stringify(route)}`) },
            registerPrecacheRoute: () => { calls.push('precache') },
        })
        expect(calls).toEqual(['route:{"kind":"navigation"}', 'precache'])
    })

    it('is the path sw.ts takes, with no early precache route to shadow navigation', () => {
        const source = readFileSync(resolve(__dirname, '../sw.ts'), 'utf8')
        expect(source).toContain('registerShellRoutes({')
        expect(source).not.toContain('precacheAndRoute')
        // The only route registration the precache manifest gets is the one inside the helper call.
        expect(source.match(/registerPrecacheRoute\b/g)).toHaveLength(2) // the import and the helper argument
    })
})