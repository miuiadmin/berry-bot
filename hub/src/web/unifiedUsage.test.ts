import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test'
import { Hono } from 'hono'
import type { WebAppEnv } from './middleware/auth'
import { createUnifiedUsage, markCommandKind, markWithdrawal } from './unifiedUsage'

const original = process.env.BERRY_API_OBSERVE
beforeEach(() => { process.env.BERRY_API_OBSERVE = '1' })
afterEach(() => {
    if (original === undefined) delete process.env.BERRY_API_OBSERVE
    else process.env.BERRY_API_OBSERVE = original
})

function setup() {
    const app = new Hono<WebAppEnv>()
    const usage = createUnifiedUsage()
    app.use('/api/*', usage.middleware)
    return { app, snapshot: usage.snapshot }
}

it('checks explicit opt-in on each request, without affecting downstream responses', async () => {
    delete process.env.BERRY_API_OBSERVE
    const { app, snapshot } = setup()
    app.get('*', c => c.text('ok'))
    const url = '/api/sessions/a/messages'
    expect(await (await app.request(url)).text()).toBe('ok')
    process.env.BERRY_API_OBSERVE = 'true'
    await app.request(url)
    expect(snapshot()).toMatchObject({ enabled: false, routes: [] })
    process.env.BERRY_API_OBSERVE = '1'
    await app.request(url)
    process.env.BERRY_API_OBSERVE = '0'
    await app.request(url)
    expect(snapshot().routes[0].total.requests).toBe(1)
})

it('reports only fixed templates and allowlisted command kinds, never bodies or identifiers', async () => {
    const { app, snapshot } = setup()
    app.all('*', async c => {
        if (c.req.path.endsWith('/commands')) markCommandKind(c, c.req.header('kind')!)
        return c.text(await c.req.text())
    })
    const examples = [
        'GET /api/sessions/:id/messages/:messageId/context',
        'POST /api/sessions/:id/timeline/query',
        'POST /api/sync/check',
        'POST /api/sessions/previews',
        'POST /api/sessions/:id/model',
        'POST /api/sessions/:id/messages',
        'DELETE /api/sessions/:id/messages/:messageId',
        'POST /api/sessions/:id/messages/:messageId/deliver-now',
        'GET /api/sessions/:id/commands/:commandId',
        'GET /api/sessions/:id/agent-profile',
        'GET /api/sessions/:id/agent-directory',
        'GET /api/machines/:id/agent-directory',
        'GET /api/machines/:id/opencode-model-variants',
        'GET /api/sessions/:id/grok-reasoning-effort-options',
        'GET /api/machines/:id/claude-models',
        'GET /api/sessions/:id/dsh-models'
    ]
    for (const example of examples) {
        const [method, url] = example.split(' ')
        await app.request(url.replace(/:\w+/g, 'private') + '?cwd=private', { method })
    }
    for (const kind of ['model', 'send', 'private']) {
        const res = await app.request('/api/sessions/private/commands', { method: 'POST', headers: { kind }, body: 'private' })
        expect(await res.text()).toBe('private')
    }
    for (const suffix of ['private-models', 'timeline/query', 'messages/abc/unknown', 'commands', 'model']) {
        await app.request(`/api/sessions/private/${suffix}`)
    }
    const result = snapshot()
    expect(result.routes.map(row => row.route)).toEqual([...examples,
        'POST /api/sessions/:id/commands#model', 'POST /api/sessions/:id/commands#send', 'POST /api/sessions/:id/commands'])
    expect(JSON.stringify(result)).not.toContain('private')
})

it('isolates concurrent marks, counts errors once and rotates at completion even after idle windows', async () => {
    let now = 60_000
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    try {
        const { app, snapshot } = setup()
        let release!: () => void
        const waiting = new Promise<void>(resolve => { release = resolve })
        app.onError((_, c) => c.text('failure', 500))
        app.post('/api/sessions/:id/commands', async c => {
            const n = Number(c.req.param('id'))
            markCommandKind(c, 'model')
            if (n < 0) throw Error('private')
            if (n % 4 === 0) markWithdrawal(c)
            await waiting
            return c.text('', n % 4 < 2 ? 409 : 200)
        })
        const send = (n: number) => app.request(`/api/sessions/${n}/commands`, { method: 'POST' })
        expect((await send(-1)).status).toBe(500)
        const pending = Array.from({ length: 2048 }, (_, i) => send(i))
        now += 15 * 60_000 - 1
        expect(snapshot().routes[0].recent.requests).toBe(1)
        now++
        expect(snapshot().routes[0].recent).toMatchObject({ requests: 0, p95Ms: null })
        release()
        await Promise.all(pending)
        const result = snapshot()
        expect(result.routes).toHaveLength(1)
        expect(result.routes[0].total).toMatchObject({ requests: 2049, failures: 1025, conflicts: 512, withdrawals: 512 })
        expect(result.routes[0].recent).toMatchObject({ requests: 2048, failures: 1024, conflicts: 512, withdrawals: 512 })
        now += 60 * 60_000
        expect(snapshot().routes[0].recent.requests).toBe(0)
        expect(snapshot().routes[0].total).toEqual(result.routes[0].total)
    } finally {
        clock.mockRestore()
    }
})

it('computes nearest ranks over all completions using capped histogram upper bounds', async () => {
    let elapsed = 0
    const clock = spyOn(performance, 'now').mockImplementation(() => elapsed)
    try {
        const { app, snapshot } = setup()
        app.get('*', c => {
            elapsed += Number(c.req.query('duration'))
            return c.body(null, 304)
        })
        for (let i = 1; i <= 100; i++) {
            const duration = i <= 50 ? 0 : i <= 95 ? 7 : 2 ** 22
            await app.request(`/api/sessions/a/messages?duration=${duration}`)
        }
        const row = snapshot().routes[0]
        expect(row.total).toMatchObject({ failures: 0, p50Ms: 1, p95Ms: 8, p99Ms: 2 ** 20 })
        expect(row.recent).toEqual(row.total)
    } finally {
        clock.mockRestore()
    }
})

it('reports comparable request shares and excludes auxiliary operations', async () => {
    const { app, snapshot } = setup()
    app.all('*', c => c.json({ ok: true }))
    const post = (suffix: string) => app.request(`/api/sessions/s/${suffix}`, { method: 'POST' })
    await post('commands'); await post('messages'); await post('commands'); await post('commands')
    await post('messages/m/delete'); await post('messages/queued-state')
    await app.request('/api/sessions/s/commands/key')
    await app.request('/api/sessions/s/agent-profile')
    await app.request('/api/sessions/s/agent-directory')
    await app.request('/api/sessions/s/codex-models')
    const { total, recent } = snapshot().adoption
    expect(total).toEqual(recent)
    expect(total).toEqual([
        { group: 'messages', legacy: 0, unified: 0, legacyPercent: null },
        { group: 'commands', legacy: 1, unified: 3, legacyPercent: 25 },
        { group: 'directory', legacy: 1, unified: 1, legacyPercent: 50 }
    ])
})
