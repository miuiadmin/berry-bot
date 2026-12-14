import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, rm, stat, symlink, truncate, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { RpcHandlerManager } from '../../../api/rpc/RpcHandlerManager'
import {
    DEFAULT_READ_FILE_MAX_BYTES,
    handleBlobPushRequest,
    registerFileHandlers
} from './files'
import { registerGeneratedImage } from '../generatedImages'

async function createTempDir(prefix: string): Promise<string> {
    const path = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
    await mkdir(path, { recursive: true })
    return path
}

describe('file RPC handlers', () => {
    let rootDir: string
    let rpc: RpcHandlerManager

    beforeEach(async () => {
        rootDir = await createTempDir('berry-bot-file-handler')
        rpc = new RpcHandlerManager({ scopePrefix: 'session-test' })
        registerFileHandlers(rpc, rootDir)
    })

    afterEach(async () => {
        await rm(rootDir, { recursive: true, force: true })
    })

    it('returns file metadata alongside content', async () => {
        const filePath = join(rootDir, 'README.md')
        await writeFile(filePath, '# test')
        const expectedStats = await stat(filePath)

        const response = await rpc.handleRequest({
            method: 'session-test:readFile',
            params: JSON.stringify({ path: 'README.md' })
        })
        const parsed = JSON.parse(response) as {
            success: boolean
            content?: string
            size?: number
            modified?: number
        }

        expect(parsed.success).toBe(true)
        expect(parsed.content).toBe(Buffer.from('# test').toString('base64'))
        expect(parsed.size).toBe(expectedStats.size)
        expect(parsed.modified).toBe(expectedStats.mtime.getTime())
    })

    it('rejects bounded reads before loading an oversized file', async () => {
        const filePath = join(rootDir, 'large.png')
        await writeFile(filePath, Buffer.alloc(32))

        const response = await rpc.handleRequest({
            method: 'session-test:readFile',
            params: JSON.stringify({ path: 'large.png', maxBytes: 16 })
        })
        const parsed = JSON.parse(response) as { success: boolean; error?: string }

        expect(parsed.success).toBe(false)
        expect(parsed.error).toContain('too large')
    })

    it('rejects bounded reads of non-regular files', async () => {
        const directoryPath = join(rootDir, 'directory.png')
        await mkdir(directoryPath)

        const response = await rpc.handleRequest({
            method: 'session-test:readFile',
            params: JSON.stringify({ path: 'directory.png', maxBytes: 1024 })
        })
        const parsed = JSON.parse(response) as { success: boolean; error?: string }

        expect(parsed.success).toBe(false)
        expect(parsed.error).toContain('regular file')
    })

    it('keeps bounded reads within the limit when the file is sparse and oversized', async () => {
        const filePath = join(rootDir, 'growth.png')
        await writeFile(filePath, Buffer.from('small'))
        await truncate(filePath, 32)

        const response = await rpc.handleRequest({
            method: 'session-test:readFile',
            params: JSON.stringify({ path: 'growth.png', maxBytes: 16 })
        })
        const parsed = JSON.parse(response) as { success: boolean; error?: string }

        expect(parsed.success).toBe(false)
        expect(parsed.error).toContain('too large')
    })

    it('does not follow a symlink to a non-regular target for bounded reads', async () => {
        const target = join(rootDir, 'target-directory')
        const link = join(rootDir, 'linked.png')
        await mkdir(target)
        try {
            await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')
        } catch {
            return
        }

        const response = await rpc.handleRequest({
            method: 'session-test:readFile',
            params: JSON.stringify({ path: 'linked.png', maxBytes: 1024 })
        })
        const parsed = JSON.parse(response) as { success: boolean; error?: string }

        expect(parsed.success).toBe(false)
        expect(parsed.error).toContain('regular file')
    })

    it('rejects bounded reads through a symlink to an outside regular file', async () => {
        const outsideDir = await createTempDir('berry-bot-file-handler-outside')
        const outsidePath = join(outsideDir, 'secret.png')
        const link = join(rootDir, 'linked-secret.png')
        await writeFile(outsidePath, Buffer.from('secret'))

        try {
            if (process.platform === 'win32') {
                await symlink(outsidePath, link, 'file')
            } else {
                await symlink(outsidePath, link)
            }
        } catch {
            await rm(outsideDir, { recursive: true, force: true })
            return
        }

        try {
            const response = await rpc.handleRequest({
                method: 'session-test:readFile',
                params: JSON.stringify({ path: 'linked-secret.png', maxBytes: 1024 })
            })
            const parsed = JSON.parse(response) as { success: boolean; error?: string }

            expect(parsed.success).toBe(false)
            expect(parsed.error).toContain('outside')
        } finally {
            await rm(outsideDir, { recursive: true, force: true })
        }
    })

    it('rejects unbounded readFile exceeding default 16 MiB hard cap with file_too_large', async () => {
        const filePath = join(rootDir, 'huge.bin')
        await writeFile(filePath, Buffer.from('head'))
        await truncate(filePath, DEFAULT_READ_FILE_MAX_BYTES + 1)

        const response = await rpc.handleRequest({
            method: 'session-test:readFile',
            params: JSON.stringify({ path: 'huge.bin' })
        })
        const parsed = JSON.parse(response) as { success: boolean; code?: string; error?: string }

        expect(parsed.success).toBe(false)
        expect(parsed.code).toBe('file_too_large')
        expect(parsed.error).toContain('file_too_large')
    })

    it('streams generated images and session files directly to /cli/blob-transfer/:ticket without base64', async () => {
        const ticket = 'a'.repeat(64)
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 8, 9])
        const registered = registerGeneratedImage({
            id: 'img-test-1',
            path: join(rootDir, 'plot.png'),
            bytes: pngBytes,
            mimeType: 'image/png'
        })

        const requests: Array<{ url: string; init: RequestInit; bodyBytes: Uint8Array }> = []
        const mockFetch = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
            const url = String(input)
            let bodyBytes: Uint8Array = new Uint8Array(0)
            if (init.body instanceof Uint8Array) {
                bodyBytes = init.body
            } else if (init.body && typeof (init.body as ReadableStream<Uint8Array>).getReader === 'function') {
                const reader = (init.body as ReadableStream<Uint8Array>).getReader()
                const parts: Uint8Array[] = []
                let total = 0
                while (true) {
                    const { done, value } = await reader.read()
                    if (done) break
                    if (value) {
                        parts.push(value)
                        total += value.byteLength
                    }
                }
                bodyBytes = new Uint8Array(total)
                let offset = 0
                for (const p of parts) {
                    bodyBytes.set(p, offset)
                    offset += p.byteLength
                }
            } else if (typeof init.body === 'string') {
                bodyBytes = new TextEncoder().encode(init.body)
            }
            requests.push({ url, init, bodyBytes })
            return new Response(JSON.stringify({ ok: true, bytes: bodyBytes.byteLength }), { status: 200 })
        }) as unknown as typeof fetch

        const imgRes = await handleBlobPushRequest(
            { sessionId: 's1', ticket, kind: 'generated-image', imageId: registered.id },
            { workingDirectory: rootDir, getHubUrl: () => 'http://hub.local:3006/', fetchImpl: mockFetch }
        )
        expect(imgRes).toEqual({ success: true, bytes: pngBytes.byteLength })
        expect(requests[0]?.url).toBe(`http://hub.local:3006/cli/blob-transfer/${ticket}`)
        expect(requests[0]?.init.method).toBe('PUT')
        expect(requests[0]?.bodyBytes).toEqual(new Uint8Array(pngBytes))
        expect((requests[0]?.init.headers as Record<string, string>)['content-type']).toBe('image/png')

        const fileContent = Buffer.from('raw-streamed-file-payload-12345')
        await writeFile(join(rootDir, 'asset.bin'), fileContent)
        const fileRes = await handleBlobPushRequest(
            { sessionId: 's1', ticket, kind: 'session-file', path: 'asset.bin' },
            { workingDirectory: rootDir, getHubUrl: () => 'http://hub.local:3006', fetchImpl: mockFetch }
        )
        expect(fileRes).toEqual({ success: true, bytes: fileContent.byteLength })
        expect(requests[1]?.init.method).toBe('PUT')
        expect(requests[1]?.bodyBytes).toEqual(new Uint8Array(fileContent))

        // Missing image notifies Hub via DELETE so consumer does not stall until TTL.
        const missingRes = await handleBlobPushRequest(
            { sessionId: 's1', ticket, kind: 'generated-image', imageId: 'does-not-exist' },
            { workingDirectory: rootDir, getHubUrl: () => 'http://hub.local:3006', fetchImpl: mockFetch }
        )
        expect(missingRes.success).toBe(false)
        expect(missingRes.code).toBe('not_found')
        expect(requests[2]?.init.method).toBe('DELETE')
        expect(JSON.parse(new TextDecoder().decode(requests[2]?.bodyBytes))).toMatchObject({
            code: 'not_found',
            status: 404
        })
    })
})
