import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient, ApiError } from '@/api/client'
import { setDefaultLegacyTransport } from './clientTypes'

function respond(status: number, body: unknown, statusText = ''): Response {
    const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText,
        headers: new Headers({ 'content-type': 'application/json' }),
        type: 'basic',
        async text() { return text },
        async json() { return JSON.parse(text) }
    } as unknown as Response
}

interface Recorded {
    url: string
    path: string
    query: Record<string, string>
    method: string
    headers: Headers
    body: string | null
    rawBody?: Uint8Array | null
}

function toBytes(body: unknown): Uint8Array | null {
    if (body === null || body === undefined) return null
    if (typeof body === 'string') return new TextEncoder().encode(body)
    if (body instanceof Uint8Array) return body
    if (body instanceof ArrayBuffer) return new Uint8Array(body)
    if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
    return null
}

function stubFetch(handler: (req: Recorded) => Response) {
    const requests: Recorded[] = []
    const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input))
        const headers = new Headers(init?.headers)
        const body = typeof init?.body === 'string' ? init.body : null
        const rawBody = typeof init?.body !== 'string' ? toBytes(init?.body) : null
        const req: Recorded = {
            url: String(input),
            path: url.pathname,
            query: Object.fromEntries(url.searchParams.entries()),
            method: (init?.method ?? 'GET').toUpperCase(),
            headers,
            body,
            ...(rawBody !== null ? { rawBody } : {})
        }
        requests.push(req)
        return handler(req)
    })
    vi.stubGlobal('fetch', mock)
    return { requests, mock }
}

function jsonOf(req: Recorded): unknown {
    return req.body ? JSON.parse(req.body) : null
}

describe('ApiClient native /api/v1 core routes (W2-03/W3-02 strangler)', () => {
    beforeEach(() => {
        sessionStorage.clear()
        window.history.replaceState(null, '', '/?core=rust')
        setDefaultLegacyTransport(undefined)
    })

    afterEach(() => {
        window.history.replaceState(null, '', '/')
        sessionStorage.clear()
        setDefaultLegacyTransport(undefined)
        vi.unstubAllGlobals()
        vi.useRealTimers()
    })

    it('reads hub settings with a session overlay and writes telemetry + flags through hub/settings', async () => {
        const { requests } = stubFetch((req) => {
            if (req.path === '/api/v1/hub/settings' && req.method === 'GET') {
                return respond(200, { settings: { siteName: 'Core' }, updatedAt: 5, restricted: false })
            }
            if (req.path === '/api/v1/hub/settings' && req.method === 'PUT') return respond(200, { ok: true })
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok-settings')
        const initial = await api.getHubSettings()
        expect(initial).toMatchObject({
            sessionSummaryContract: false,
            disablePeerTools: false,
            agentQuotaAutoRefresh: true,
            agentAutoUpgrade: true,
            telemetryLevel: 0,
            telemetryLevelSource: 'default',
            peerSpawnDefaults: { agent: 'claude', permissionMode: 'yolo', models: { claude: 'sonnet' } }
        })
        expect(requests.some((r) => r.path === '/api/v1/hub/settings' && r.method === 'GET')).toBe(true)

        const updated = await api.updateHubSettings({ sessionSummaryContract: true, disablePeerTools: true, telemetryLevel: 2 })
        expect(updated).toMatchObject({ sessionSummaryContract: true, disablePeerTools: true, telemetryLevel: 2, telemetryLevelSource: 'file' })
        const put = requests.find((r) => r.path === '/api/v1/hub/settings' && r.method === 'PUT')!
        expect(jsonOf(put)).toEqual({ telemetryEnabled: true, disablePeerTools: true, sessionSummaryContract: true })

        const peer = await api.updateHubSettings({ peerSpawnDefaults: { agent: 'codex', models: { claude: '' } } })
        expect(peer.peerSpawnDefaults).toMatchObject({ agent: 'codex', models: {} })
        const after = await api.getHubSettings()
        expect(after).toMatchObject({ sessionSummaryContract: true, disablePeerTools: true, telemetryLevel: 2 })

        const empty = await api.updateHubSettings({}).then(() => null, (error: unknown) => error as ApiError)
        expect(empty).toBeInstanceOf(ApiError)
        expect(empty!.status).toBe(400)
        expect(empty!.code).toBe('invalid_request')
    })

    it('keeps hub-settings readable when the hub read fails but lets 401 through', async () => {
        stubFetch(() => respond(500, { error: { code: 'boom', message: 'boom' } }))
        const api = new ApiClient('tok')
        expect((await api.getHubSettings()).sessionSummaryContract).toBe(false)

        stubFetch(() => respond(401, { error: { code: 'unauthorized', message: 'unauthorized' } }))
        const denied = await new ApiClient('tok').getHubSettings().then(() => null, (error: unknown) => error as Error)
        expect(denied?.message).toBe('Session expired. Please sign in again.')
    })

    it('maps hub usage to the legacy summary and uses the native query window', async () => {
        vi.useFakeTimers()
        vi.setSystemTime(1_111)
        const { requests } = stubFetch((req) => {
            if (req.path === '/api/v1/usage') {
                return respond(200, {
                    inputTokens: 100,
                    outputTokens: 50,
                    cacheReadTokens: 20,
                    cacheCreationTokens: 10,
                    totalTokens: 150,
                    events: 4,
                    lastTimestamp: 999,
                    byModel: [{ model: 'sonnet', inputTokens: 80, outputTokens: 40, cacheReadTokens: 20, cacheCreationTokens: 0, totalTokens: 120, events: 3 }]
                })
            }
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok-usage')
        const res = await api.getUsageSummary('30d', 'Asia/Shanghai')
        const usageReq = requests.find((r) => r.path === '/api/v1/usage')!
        expect(usageReq.query).toEqual({
            from: String(1_111 - 30 * 24 * 60 * 60 * 1000),
            to: '1111',
            namespace: 'default'
        })
        expect(res).toEqual({
            range: { from: 1_111 - 30 * 24 * 60 * 60 * 1000, to: 1_111 },
            totals: {
                inputTokens: 100,
                outputTokens: 50,
                cacheReadTokens: 20,
                cacheCreationTokens: 10,
                totalTokens: 150,
                uncachedTokens: 70,
                requests: 4,
                sessions: 0
            },
            daily: [],
            byAgent: [],
            byModel: [{ key: 'sonnet', inputTokens: 80, outputTokens: 40, cacheReadTokens: 20, cacheCreationTokens: 0, totalTokens: 120, uncachedTokens: 60, requests: 3 }],
            updatedAt: 999
        })
        const all = await api.getUsageSummary('all')
        const allReq = requests.filter((r) => r.path === '/api/v1/usage').at(-1)!
        expect(allReq.query.from).toBeUndefined()
        expect(allReq.query.to).toBeUndefined()
        expect(all.range).toEqual({ from: null, to: null })
    })

    it('answers safe native defaults for quotas/storage/agent-config/attended-upgrade/recovery/maintenance', async () => {
        vi.useFakeTimers()
        vi.setSystemTime(1_111)
        const { requests } = stubFetch((req) => {
            if (req.path === '/health') return respond(200, { status: 'ok', version: 'v-core-test' })
            if (req.path === '/api/v1/machines/m1/recovery') return respond(200, { items: [] })
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok-safe')
        expect(await api.getUsageQuotas()).toEqual({ machines: [], updatedAt: 1_111 })
        expect(await api.getMachineAgentQuotas('m1')).toEqual({ accounts: [], fetchedAt: 1_111 })
        expect(await api.getSqliteStorageUsage()).toMatchObject({ databaseBytes: 0, walBytes: 0, shmBytes: 0, totalBytes: 0 })
        expect(await api.getAgentModelConfig()).toEqual({ config: null, machines: [] })
        expect(await api.updateAgentModelConfig({} as never)).toEqual({ config: null, machines: [] })
        expect(await api.getAttendedUpgrades()).toEqual({ targetVersion: 'v-core-test', machines: [] })
        expect(await api.getMachineRecovery('m1')).toEqual({ items: [] })

        const upgrade = await api.hubUpgradeStatus()
        expect(upgrade).toMatchObject({ phase: 'idle', mode: 'idle', currentVersion: 'v-core-test', targetVersion: null })
        await api.hubUpgrade({})
        await api.cancelHubUpgrade()
        const prune = await api.dbPruneStatus()
        expect(prune).toMatchObject({ enabled: true, running: false, runId: null, lastRunAt: null, intervalMs: 86_400_000 })
        expect((prune.policy as unknown as Record<string, unknown>).protectPinned).toBe(true)
        expect(await api.dbPruneDryRun()).toMatchObject({ dryRun: true, totalPrunableMessages: 0, sessions: [] })
        await api.cancelDbPrune()
        expect(requests.every((r) => r.path.startsWith('/api/v1/') || r.path === '/health')).toBe(true)
    })

    it('uploads a legacy file and chunked upload through the hub files API', async () => {
        const files = new Map<string, { filename: string; mime: string; size: number }>()
        const uploads = new Map<string, { filename: string; size: number; received: number }>()
        let seq = 1
        const { requests } = stubFetch((req) => {
            if (req.path === '/api/v1/files' && req.method === 'POST') {
                const fileId = `file_${(seq++).toString(16).padStart(16, '0')}`
                const size = req.rawBody?.length ?? 0
                if (size > 25) return respond(413, { error: { code: 'file_too_large', message: 'file must be at most 25 bytes' } })
                files.set(fileId, { filename: req.query.filename ?? '', mime: req.headers.get('content-type') ?? '', size })
                return respond(201, {
                    fileId, namespace: 'default', sessionId: req.query.sessionId, filename: req.query.filename,
                    mime: req.headers.get('content-type'), size, status: 'complete', createdAt: 50
                })
            }
            if (req.path.startsWith('/api/v1/files/file_') && req.method === 'DELETE') {
                const id = req.path.slice('/api/v1/files/'.length)
                return files.delete(id) ? respond(204, undefined) : respond(404, { error: { code: 'not_found', message: 'no file' } })
            }
            if (req.path === '/api/v1/files/uploads' && req.method === 'POST') {
                const body = jsonOf(req) as Record<string, unknown>
                const uploadId = `up_${uploads.size + 1}`
                uploads.set(uploadId, { filename: String(body.filename), size: Number(body.size), received: 0 })
                return respond(200, { success: true, uploadId, chunkSize: 1_048_576, maxUploadBytes: 104_857_600 })
            }
            const chunk = /^\/api\/v1\/files\/uploads\/([^/]+)\/chunks\/(\d+)$/.exec(req.path)
            if (chunk && req.method === 'PUT') {
                const upload = uploads.get(chunk[1]!)
                if (!upload) return respond(404, { error: { code: 'not_found', message: 'no upload' } })
                if (chunk[2] !== String(Math.floor(upload.received / 1_048_576))) {
                    return respond(409, { error: { code: 'upload_chunk_out_of_order', message: 'chunk out of order' } })
                }
                upload.received += req.rawBody?.length ?? 0
                return respond(200, { success: true, receivedBytes: upload.received })
            }
            const complete = /^\/api\/v1\/files\/uploads\/([^/]+)\/complete$/.exec(req.path)
            if (complete && req.method === 'POST') {
                const upload = uploads.get(complete[1]!)
                if (!upload) return respond(404, { error: { code: 'not_found', message: 'no upload' } })
                const fileId = `file_${(seq++).toString(16).padStart(16, '0')}`
                files.set(fileId, { filename: upload.filename, mime: 'application/octet-stream', size: upload.received })
                uploads.delete(complete[1]!)
                return respond(200, { success: true, fileId })
            }
            const abort = /^\/api\/v1\/files\/uploads\/([^/]+)$/.exec(req.path)
            if (abort && req.method === 'DELETE') {
                return uploads.delete(abort[1]!)
                    ? respond(200, { success: true })
                    : respond(404, { error: { code: 'not_found', message: 'no upload' } })
            }
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok-upload')
        const uploaded = await api.uploadFile('s1', 'shot.png', btoa('hello'), 'image/png')
        expect(uploaded).toEqual({ success: true, path: 'file_0000000000000001' })
        const fileReq = requests.find((r) => r.path === '/api/v1/files')!
        expect(fileReq.query).toEqual({ sessionId: 's1', filename: 'shot.png' })
        expect(fileReq.headers.get('content-type')).toBe('image/png')
        expect(Array.from(fileReq.rawBody ?? [])).toEqual([104, 101, 108, 108, 111])

        const init = await api.initChunkedUpload('s1', { filename: 'big.bin', size: 6, mimeType: 'application/octet-stream' } as never)
        expect(init).toEqual({ success: true, uploadId: 'up_1', chunkSize: 1_048_576, maxUploadBytes: 104_857_600 })
        expect(jsonOf(requests.find((r) => r.path === '/api/v1/files/uploads')!)).toEqual({ filename: 'big.bin', mimeType: 'application/octet-stream', size: 6, sessionId: 's1' })
        const chunk = await api.uploadFileChunk('s1', 'up_1', 0, new TextEncoder().encode('world!'))
        expect(chunk).toEqual({ success: true, receivedBytes: 6 })
        const finalized = await api.finalizeChunkedUpload('s1', 'up_1')
        expect(finalized).toEqual({ success: true, path: 'file_0000000000000002' })
        expect(files.get('file_0000000000000002')).toEqual({ filename: 'big.bin', mime: 'application/octet-stream', size: 6 })

        const second = await api.initChunkedUpload('s1', { filename: 'two.bin', size: 2_000_000, mimeType: 'application/octet-stream' } as never)
        const uploadId = second.uploadId as string
        const late = await api.uploadFileChunk('s1', uploadId, 1, new TextEncoder().encode('x'))
        expect(late).toEqual({ success: false, error: 'chunk out of order', code: 'upload_chunk_out_of_order' })
        expect(await api.abortChunkedUpload('s1', uploadId)).toEqual({ success: true })
        expect(await api.abortChunkedUpload('s1', uploadId)).toEqual({ success: true })

        const refused = await api.uploadFile('s1', 'big.txt', btoa('hello world hello world hello world'), 'text/plain')
        expect(refused).toEqual({ success: false, error: 'file must be at most 25 bytes', code: 'upload_too_large' })
        const badName = await api.initChunkedUpload('s1', { filename: '', size: 0 } as never)
        expect(badName).toMatchObject({ success: false, code: 'upload_invalid_chunk' })
        const malformed = await api.uploadFile('s1', 'x', '%%%not-base64', 'text/plain')
        expect(malformed.success).toBe(false)

        expect(await api.deleteUploadFile('s1', 'file_0000000000000001')).toEqual({ success: true })
        expect(files.has('file_0000000000000001')).toBe(false)
        expect(await api.deleteUploadFile('s1', 'file_0000000000000001')).toEqual({ success: true })
    })

    it('restarts and upgrades a machine runner natively, mapping modes and stale errors', async () => {
        const { requests } = stubFetch((req) => {
            if (req.path === '/api/v1/machines' && req.method === 'GET') {
                return respond(200, { machines: [{ id: 'm1', runnerVersion: '0.2.87' }] })
            }
            if (req.path === '/api/v1/machines/m1/upgrade-runner' && req.method === 'POST') {
                return respond(200, { ok: true, state: 'staged', build: { version: '0.2.90' }, message: 'in place' })
            }
            if (req.path === '/api/v1/machines/m2/restart-runner' && req.method === 'POST') {
                return respond(404, { error: { code: 'method_not_found', message: 'runner has no restart' } })
            }
            if (req.path === '/api/v1/machines/m1/restart-runner' && req.method === 'POST') {
                return respond(200, { message: 'restarting now' })
            }
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok-maint')
        const sent: unknown[] = []
        for (const body of [{ mode: 'stalled' }, { mode: 'drain' }, { mode: ' idle ' }, { force: true }, { resume: true }, {}]) {
            const answer = await api.upgradeMachineRunner('m1', body as never)
            expect(answer.status).toBe('upgraded')
            expect(answer.currentVersion).toBe('0.2.87')
            sent.push(jsonOf(requests.filter((r) => r.path === '/api/v1/machines/m1/upgrade-runner').at(-1)!))
        }
        expect(sent).toEqual([{ mode: 'stalled' }, { mode: 'drain' }, { mode: 'idle' }, { mode: 'forced' }, { mode: 'resume' }, {}])

        expect(await api.restartMachineRunner('m1')).toEqual({ message: 'restarting now' })
        const stale = await api.restartMachineRunner('m2').then(() => null, (error: unknown) => error as ApiError)
        expect(stale).toBeInstanceOf(ApiError)
        expect(stale!.status).toBe(409)
        expect(stale!.code).toBe('runner_too_old')
    })

    it('runs, previews, reads and cancels restart-all runs on the hub maintenance routes', async () => {
        const { requests } = stubFetch((req) => {
            if (req.path === '/api/v1/maintenance/session-restarts' && req.method === 'POST') {
                const body = jsonOf(req) as Record<string, unknown>
                if (body.dryRun) {
                    return respond(200, {
                        plan: { sessions: [{ sessionId: 's1', machineId: 'm1', flavor: 'claude', busy: false, wouldRestart: true }] },
                        counts: { total: 1, queued: 1, skipped: 0, byReason: {} }
                    })
                }
                return respond(202, { runId: 'rrun_1', status: 'running' })
            }
            if (req.path === '/api/v1/maintenance/session-restarts' && req.method === 'GET') {
                return respond(200, { current: { runId: 'rrun_1', state: 'running', total: 1, done: 0, startedAt: 5, results: [] } })
            }
            if (req.path === '/api/v1/maintenance/session-restarts/rrun_1' && req.method === 'GET') {
                return respond(200, { run: { runId: 'rrun_1', state: 'done', total: 1, done: 1, startedAt: 5, finishedAt: 9, results: [] } })
            }
            if (req.path === '/api/v1/maintenance/session-restarts/rrun_1/cancel' && req.method === 'POST') {
                return respond(200, { cancelling: true })
            }
            if (req.path === '/api/v1/maintenance/session-restarts/run_gone' && req.method === 'GET') {
                return respond(404, { error: { code: 'run_not_found', message: 'gone' } })
            }
            if (req.path === '/api/v1/maintenance/prune' && req.method === 'POST') {
                return respond(200, { archivedSessions: 2, archivedSessionMessages: 7, events: 3, archivedSessionEvents: 4 })
            }
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok-restart')
        const preview = await api.previewSessionRestartAll({ machineIds: ['m1'] })
        expect(preview).toMatchObject({ total: 1, queued: 1, skipped: 0, byReason: {} })
        expect(jsonOf(requests.find((r) => r.path === '/api/v1/maintenance/session-restarts')!)).toMatchObject({ machineIds: ['m1'], dryRun: true })

        const started = await api.runSessionRestartAll({ machineIds: ['m1'] })
        expect(started).toEqual({ runId: 'rrun_1', status: 'running' })
        const current = await api.getCurrentSessionRestartRun()
        expect(current).toMatchObject({ runId: 'rrun_1', state: 'running' })
        const run = await api.getSessionRestartRun('rrun_1')
        expect(run).toMatchObject({ runId: 'rrun_1', state: 'done', finishedAt: 9 })
        const gone = await api.getSessionRestartRun('run_gone').then(() => null, (error: unknown) => error as ApiError)
        expect(gone).toBeInstanceOf(ApiError)
        expect(gone!.status).toBe(404)
        expect(gone!.code).toBe('run_not_found')
        expect(await api.cancelSessionRestartRun('rrun_1')).toEqual({ cancelling: true })

        const prune = await api.dbPruneStart()
        expect(prune.started).toBe(true)
        expect(prune.runId.startsWith('prune_')).toBe(true)
        expect(prune.status.lastStats).toMatchObject({ prunedSessions: 2, prunedMessages: 7, prunedEvents: 7 })
    })

    it('keeps drafts on the hub drafts routes with legacy entry and attachment shapes', async () => {
        const drafts: Array<Record<string, unknown>> = []
        const files = new Map<string, { filename: string; size: number }>()
        let nextFile = 1
        const { requests } = stubFetch((req) => {
            const base = '/api/v1/sessions/s1/drafts'
            if (req.path === '/api/v1/drafts/sessions' && req.method === 'GET') return respond(200, { sessionIds: ['s1', 7] })
            if (req.path === base && req.method === 'GET') return respond(200, { drafts })
            if (req.path === base && req.method === 'POST') {
                const body = jsonOf(req) as Record<string, unknown>
                const found = drafts.find((draft) => draft.id === body.id)
                if (found) return respond(200, { draft: found })
                const draft = {
                    id: typeof body.id === 'string' ? body.id : `d${drafts.length + 1}`,
                    text: body.text,
                    createdAt: typeof body.createdAt === 'number' ? body.createdAt : 50,
                    updatedAt: 51,
                    attachments: body.attachments ?? []
                }
                drafts.push(draft)
                return respond(201, { draft })
            }
            const one = /^\/api\/v1\/sessions\/s1\/drafts\/([^/]+)$/.exec(req.path)
            if (one && req.method === 'PATCH') {
                const draft = drafts.find((item) => item.id === decodeURIComponent(one[1]!))
                if (!draft) return respond(404, { error: { code: 'not_found', message: 'no draft' } })
                const body = jsonOf(req) as Record<string, unknown>
                if (typeof body.text === 'string') draft.text = body.text
                if (Array.isArray(body.attachments)) draft.attachments = body.attachments
                return respond(200, { draft })
            }
            if (one && req.method === 'DELETE') {
                const before = drafts.length
                for (let i = drafts.length - 1; i >= 0; i -= 1) {
                    if (drafts[i]!.id === decodeURIComponent(one[1]!)) drafts.splice(i, 1)
                }
                return before === drafts.length ? respond(404, { error: { code: 'not_found', message: 'no draft' } }) : respond(204, undefined)
            }
            if (req.path === '/api/v1/files' && req.method === 'POST') {
                const fileId = `file_${(nextFile++).toString(16).padStart(16, '0')}`
                files.set(fileId, { filename: req.query.filename ?? '', size: req.rawBody?.length ?? 0 })
                return respond(201, { fileId, filename: req.query.filename, mime: req.headers.get('content-type'), size: req.rawBody?.length ?? 0 })
            }
            if (req.path.startsWith('/api/v1/files/file_') && req.method === 'DELETE') {
                const id = req.path.slice('/api/v1/files/'.length)
                return files.delete(id) ? respond(204, undefined) : respond(404, { error: { code: 'not_found', message: 'no file' } })
            }
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok-drafts')
        expect(await api.getScratchlistSessionIds()).toEqual(['s1'])
        expect(await api.getScratchlist('s1')).toEqual({ entries: [] })

        const upload = await api.uploadScratchlistAttachment('s1', 'a.txt', btoa('hello'), 'text/plain')
        expect(upload).toEqual({
            success: true,
            attachment: { id: 'file_0000000000000001', filename: 'a.txt', mimeType: 'text/plain', size: 5, path: 'berry-bot:scratchlist/file_0000000000000001' }
        })
        expect(requests.find((r) => r.path === '/api/v1/files')!.query).toEqual({ sessionId: 's1', filename: 'a.txt' })
        const badUpload = await api.uploadScratchlistAttachment('s1', '', btoa('x'), 'text/plain')
        expect(badUpload).toMatchObject({ success: false, code: 'invalid_request' })

        const created = await api.createScratchlistEntry('s1', {
            text: 'note',
            entryId: 'e1',
            createdAt: 20,
            attachments: [{ id: '3f2a9c1e-0000-4000-8000-000000000001', filename: 'a.txt', mimeType: 'text/plain', size: 5, path: 'berry-bot:scratchlist/file_0000000000000001' }] as never
        })
        expect(created.entry).toEqual({
            entryId: 'e1',
            text: 'note',
            createdAt: 20,
            updatedAt: 51,
            attachments: [{ id: 'file_0000000000000001', filename: 'a.txt', mimeType: 'text/plain', size: 5, path: 'berry-bot:scratchlist/file_0000000000000001' }]
        })
        expect(jsonOf(requests.find((r) => r.path === '/api/v1/sessions/s1/drafts' && r.method === 'POST')!)).toEqual({
            text: 'note', id: 'e1', createdAt: 20, attachments: [{ fileId: 'file_0000000000000001', filename: 'a.txt', mime: 'text/plain', size: 5 }]
        })
        expect((await api.getScratchlist('s1')).entries).toEqual([created.entry])

        const edited = await api.updateScratchlistEntry('s1', 'e1', 'edited')
        expect(edited.entry).toMatchObject({ entryId: 'e1', text: 'edited', updatedAt: 51 })
        expect(edited.entry.attachments).toHaveLength(1)
        expect(jsonOf(requests.find((r) => r.path === '/api/v1/sessions/s1/drafts/e1' && r.method === 'PATCH')!)).toEqual({ text: 'edited' })

        await api.deleteScratchlistAttachment('s1', 'file_0000000000000001')
        expect(files.size).toBe(0)
        expect(drafts[0]!.attachments).toEqual([])

        await api.deleteScratchlistEntry('s1', 'e1')
        expect(drafts).toEqual([])
        expect((await api.getScratchlist('s1')).entries).toEqual([])
        // Forgetting an id that is not a hub file is a no-op.
        await api.deleteScratchlistAttachment('s1', 'local-id')
    })

    it('lists and imports the agents\' local sessions on the hub agent-sessions routes', async () => {
        const { requests } = stubFetch((req) => {
            if (req.path === '/api/v1/machines' && req.method === 'GET') {
                return respond(200, { machines: [{ id: 'm1', onlineState: 'online' }, { id: 'm2', onlineState: 'offline' }] })
            }
            if (req.path === '/api/v1/machines/m1/agent-sessions' && req.method === 'GET') {
                return respond(200, {
                    sessions: [
                        { nativeSessionId: 'n1', title: 'First', lastUserMessage: 'hi', cwd: '/work', file: 'a.jsonl', modifiedAt: 5, messageCount: 2, berrySessionId: 's1' },
                        { nativeSessionId: 'n2', title: '', file: 'b.jsonl' }
                    ]
                })
            }
            if (req.path === '/api/v1/machines/m1/agent-sessions/import' && req.method === 'POST') {
                const body = jsonOf(req) as Record<string, unknown>
                return respond(200, {
                    results: (body.sessionIds as string[]).map((id) => ({
                        nativeSessionId: id,
                        berrySessionId: `s-${id}`,
                        action: 'created',
                        appended: 3
                    }))
                })
            }
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok-agents')
        const claude = await api.getClaudeSessions('/work', 'm1')
        expect(claude).toEqual({
            success: true,
            machineId: 'm1',
            sessions: [
                { id: 'n1', title: 'First', lastUserMessage: 'hi', cwd: '/work', file: 'a.jsonl', modifiedAt: 5, messageCount: 2, berrySessionId: 's1' },
                { id: 'n2', title: '(untitled)', lastUserMessage: null, cwd: null, file: 'b.jsonl', modifiedAt: 0 }
            ]
        })
        expect(requests.find((r) => r.path === '/api/v1/machines/m1/agent-sessions')!.query).toEqual({ agent: 'claude', cwd: '/work' })

        // An offline machine asked for explicitly is not silently swapped for another.
        const offline = await api.getDshSessions('', 'm2')
        expect(offline).toEqual({ success: false, error: 'No machine is online', sessions: [] })

        const imported = await api.importClaudeSessions({ sessionIds: ['n1', ' '], model: 'auto', effort: 'high', machineId: 'm1' })
        expect(imported).toEqual({
            success: true,
            machineId: 'm1',
            results: [{ claudeSessionId: 'n1', berrySessionId: 's-n1', action: 'created', appended: 3 }]
        })
        const importReq = requests.find((r) => r.path === '/api/v1/machines/m1/agent-sessions/import')!
        expect(jsonOf(importReq)).toEqual({ agent: 'claude', sessionIds: ['n1'], reasoningEffort: 'high' })

        const nothing = await api.importDshSessions({ sessionIds: [''] })
        expect(nothing).toEqual({ success: false, results: [], error: 'No session was chosen' })

        // Codex's desktop routes are answered plainly in core mode.
        expect(await api.getCodexDesktopStatus()).toEqual({ success: true, codexDesktopRunning: false, codexClientAvailable: false })
        expect(await api.restartCodexDesktop()).toMatchObject({ success: false })
        expect(await api.archiveCodexSession('n1', 'm1')).toMatchObject({ success: false, machineId: 'm1' })
        expect(await api.getCodexDuplicateSessions({ sessionIds: ['n1'] } as never)).toEqual({ success: true, duplicates: [] })
        expect(await api.mergeCodexDuplicateSessions({ sessionIds: ['n1'] } as never)).toEqual({ success: true, merged: [], mergedCount: 0 })
        expect(await api.syncCodexSession({ sessionIds: ['n1'] } as never)).toEqual({
            success: true,
            syncedCount: 1,
            sessionIds: ['n1'],
            berrySessionIds: ['s-n1'],
            machineId: 'm1'
        })
        expect(requests.every((r) => r.path.startsWith('/api/v1/machines') || r.path.startsWith('/api/v1/agent'))).toBe(true)
    })

    it('asks the machine for skills, commands, directories, files and git on the native hub routes', async () => {
        const { requests } = stubFetch((req) => {
            if (req.path === '/api/v1/sessions/s1/skills') {
                return respond(200, { skills: [{ name: 'review', description: 'review code' }, { name: '' }] })
            }
            if (req.path === '/api/v1/sessions/s1/slash-commands') {
                return respond(200, { commands: [{ name: 'compact', description: 'compact', source: 'builtin' }, { name: 'deploy', source: 'user', content: 'run deploy' }] })
            }
            if (req.path === '/api/v1/sessions/s1/directory') {
                return respond(200, { path: '/work', entries: [{ name: 'src', isDir: true, isGitRepo: true }, { name: '.hidden', isDir: true }] })
            }
            if (req.path === '/api/v1/sessions/s1/files') {
                return respond(200, { paths: ['/work/src/a.ts', '/other/b.ts'] })
            }
            if (req.path === '/api/v1/sessions/s1/file') {
                if (req.query.path === '/work/bin') return respond(200, { file: { encoding: 'base64', content: 'AA==', size: 1 } })
                return respond(200, { file: { encoding: 'utf8', content: 'hello', size: 5, modifiedAt: 7, truncated: true } })
            }
            if (req.path === '/api/v1/sessions/s1') return respond(200, { session: { id: 's1', cwd: '/work' } })
            if (req.path === '/api/v1/sessions/s1/git') return respond(200, { git: { output: 'branch main\n' } })
            if (req.path === '/api/v1/sessions/s1/git/numstat') return respond(200, { git: { output: '1\t2\ta.ts\n' } })
            if (req.path === '/api/v1/sessions/s1/git/diff') {
                if (req.query.path === '/work/missing') {
                    return respond(409, { error: { code: 'local_not_a_repository', message: 'not a repository' } })
                }
                return respond(200, { git: { diff: 'diff --git a.ts' } })
            }
            if (req.path === '/api/v1/machines/m1/directory') {
                if (req.query.path === '/nowhere') return respond(404, { error: { code: 'not_a_directory', message: 'no such dir' } })
                return respond(200, { entries: [{ name: 'notes.txt', isDir: false }, { name: '.git', isDir: true }] })
            }
            if (req.path === '/api/v1/machines/m1/paths/exists') {
                return respond(200, { exists: req.query.path === '/a' })
            }
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok-machine')
        expect(await api.getSkills('s1')).toEqual({ success: true, skills: [{ name: 'review', description: 'review code' }] })
        expect(await api.getSlashCommands('s1')).toEqual({
            success: true,
            commands: [
                { name: 'compact', description: 'compact', source: 'project' },
                { name: 'deploy', source: 'user', content: 'run deploy' }
            ]
        })
        const dir = await api.listSessionDirectory('s1', '/work')
        expect(dir).toEqual({
            success: true,
            entries: [
                { name: 'src', type: 'directory', isGitRepo: true },
                { name: '.hidden', type: 'directory' }
            ]
        })
        expect(requests.find((r) => r.path === '/api/v1/sessions/s1/directory')!.query).toEqual({ path: '/work' })

        const files = await api.searchSessionFiles('s1', 'a', 10)
        expect(files).toEqual({
            success: true,
            pathSearch: true,
            files: [
                { fileName: 'a.ts', filePath: 'src/a.ts', fullPath: '/work/src/a.ts', fileType: 'file' },
                { fileName: 'b.ts', filePath: '/other/b.ts', fullPath: '/other/b.ts', fileType: 'file' }
            ]
        })
        expect(await api.readSessionFile('s1', '/work/a.ts')).toEqual({ success: true, content: 'hello', size: 5, modified: 7, truncated: true })
        expect(await api.readSessionFile('s1', '/work/bin')).toMatchObject({ success: false, code: 'binary_file' })
        expect(await api.readSessionFile('s1', '')).toMatchObject({ success: false, code: 'invalid_request' })

        expect(await api.getGitStatus('s1')).toEqual({ success: true, stdout: 'branch main\n', stderr: '', exitCode: 0 })
        expect(await api.getGitDiffNumstat('s1', true)).toEqual({ success: true, stdout: '1\t2\ta.ts\n', stderr: '', exitCode: 0 })
        expect(await api.getGitDiffFile('s1', '/work/a.ts', true)).toEqual({ success: true, stdout: 'diff --git a.ts', stderr: '', exitCode: 0 })
        const notRepo = await api.getGitDiffFile('s1', '/work/missing')
        expect(notRepo).toMatchObject({ success: false, code: 'local_not_a_repository', error: 'not a repository' })
        expect(requests.find((r) => r.path === '/api/v1/sessions/s1/git/diff' && r.query.path === '/work/a.ts')!.query).toEqual({ path: '/work/a.ts', staged: 'true' })

        const machineDir = await api.listMachineDirectory('m1', '/a', { includeHidden: true })
        expect(machineDir).toEqual({ success: true, entries: [{ name: 'notes.txt', type: 'file' }, { name: '.git', type: 'directory' }] })
        const hiddenHidden = await api.listMachineDirectory('m1', '/a', { includeHidden: false })
        expect(hiddenHidden).toEqual({ success: true, entries: [{ name: 'notes.txt', type: 'file' }] })
        const missing = await api.listMachineDirectory('m1', '/nowhere')
        expect(missing).toMatchObject({ success: false, code: 'not_a_directory' })
        expect(await api.checkMachinePathsExists('m1', ['/a', '/b'])).toEqual({ exists: { '/a': true, '/b': false } })
    })

    it('answers the degraded routes natively: bind 501, empty jobs, cursor store probe, model-error and migrate refusals', async () => {
        const requests: Recorded[] = []
        const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = new URL(String(input))
            const req: Recorded = {
                url: String(input),
                path: url.pathname,
                query: Object.fromEntries(url.searchParams.entries()),
                method: (init?.method ?? 'GET').toUpperCase(),
                headers: new Headers(init?.headers),
                body: typeof init?.body === 'string' ? init.body : null
            }
            requests.push(req)
            if (req.path === '/api/v1/sessions/s1/cursor-chat-store') {
                return respond(200, { onDisk: true, store: 'acp' })
            }
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        vi.stubGlobal('fetch', mock)
        const api = new ApiClient('tok-degrade')
        const bind = await api.bind({ initData: 'x', accessToken: 'y' }).then(() => null, (error: unknown) => error as ApiError)
        expect(bind).toBeInstanceOf(ApiError)
        expect(bind!.status).toBe(501)
        expect(bind!.code).toBe('core_auth_unsupported')
        expect(mock).not.toHaveBeenCalled()

        expect(await api.listSessionJobs('s1')).toEqual({ jobs: [], primary: null, primaryState: 'none' })
        expect(await api.getCursorChatStoreStatus('s1')).toEqual({ onDisk: true, store: 'acp' })
        expect(await api.getCursorChatStoreStatus('s2')).toEqual({ onDisk: false, store: null })
        expect(await api.bridgeModelError('s1', 'evt-1')).toEqual({ ok: false, reason: 'Model error bridging is not available in core mode' })
        const migrated = await api.migrateCursorSessionToAcp('s1', {})
        expect(migrated).toMatchObject({ ok: false, sessionId: 's1', reason: 'no_legacy_store_on_disk', durationMs: 0 })
        expect(requests.every((r) => r.path === '/api/v1/sessions/s1/cursor-chat-store' || r.path === '/api/v1/sessions/s2/cursor-chat-store')).toBe(true)
    })

    it('keeps the legacy paths when core mode is off', async () => {
        window.history.replaceState(null, '', '/')
        sessionStorage.clear()
        const { requests } = stubFetch((req) => {
            if (req.path === '/api/storage/sqlite') {
                return respond(200, { path: 'x', databaseBytes: 1, walBytes: 2, shmBytes: 3, totalBytes: 6 })
            }
            if (req.path === '/api/hub-settings') return respond(200, { sessionSummaryContract: true })
            return respond(404, { error: { code: 'not_found', message: 'no' } })
        })
        const api = new ApiClient('tok', { baseUrl: 'https://old.test' })
        expect(await api.getSqliteStorageUsage()).toMatchObject({ databaseBytes: 1 })
        expect(await api.getHubSettings()).toMatchObject({ sessionSummaryContract: true })
        expect(requests.every((r) => new URL(r.url).origin === 'https://old.test')).toBe(true)
    })
})
