import { logger } from '@/ui/logger'
import { createReadStream } from 'node:fs'
import { readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import type { BlobPushRequestPayload } from '@berry/protocol'
import type { FileReadResponse, GeneratedImageResponse } from '@berry/protocol/apiTypes'
import { RPC_METHODS } from '@berry/protocol/rpcMethods'
import type { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager'
import { validatePath } from '../pathSecurity'
import { getGeneratedImage, readBoundedRegularFile } from '../generatedImages'
import { getErrorMessage, rpcError } from '../rpcResponses'

/** Hard upper bound for JSON-RPC `readFile` to prevent unbounded disk reads + Base64 OOM. */
export const DEFAULT_READ_FILE_MAX_BYTES = 16 * 1024 * 1024
export const DEFAULT_BLOB_PUSH_MAX_BYTES = 64 * 1024 * 1024

export interface RegisterFileHandlersOptions {
    /** Override hard safety ceiling for `readFile` (defaults to 16 MiB). */
    readFileMaxBytes?: number
    /** Hub base URL resolver for raw binary `blob-push-request` streaming. */
    getHubUrl?: () => string
    /** Optional extra HTTP headers (e.g., tunnel/proxy headers) for Hub blob PUT requests. */
    getHubHeaders?: () => Record<string, string>
    /** Injectable fetch implementation for testing. */
    fetchImpl?: typeof fetch
}

export interface BlobPushResult {
    success: boolean
    bytes?: number
    code?: string
    error?: string
}

interface ReadFileRequest {
    path: string
    maxBytes?: number
}

type ReadFileResponse = FileReadResponse

interface ReadGeneratedImageRequest {
    id: string
}

type ReadGeneratedImageResponse = GeneratedImageResponse

interface WriteFileRequest {
    path: string
    content: string
    expectedHash?: string | null
}

interface WriteFileResponse {
    success: boolean
    hash?: string
    error?: string
}

async function resolveReadablePath(path: string, workingDirectory: string): Promise<string> {
    const [realWorkingDirectory, realPath] = await Promise.all([
        realpath(workingDirectory),
        realpath(path),
    ])
    const relativePath = relative(realWorkingDirectory, realPath)
    if (relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
        throw new Error('Access denied: resolved path is outside the working directory')
    }
    return realPath
}

function fileTooLargeResponse(sizeBytes: number, limitBytes: number): ReadFileResponse {
    return {
        success: false,
        code: 'file_too_large',
        error: `file_too_large: File is too large (${sizeBytes} bytes exceeds ${limitBytes} byte limit)`
    }
}

/**
 * Streams a generated image or session file directly to the Hub's one-time
 * `/cli/blob-transfer/:ticket` endpoint using raw binary (no Base64 +33% bloat,
 * never blocking the `/cli` Socket.IO control channel).
 */
export async function handleBlobPushRequest(
    payload: BlobPushRequestPayload,
    deps: {
        workingDirectory?: string
        getHubUrl: () => string
        getHubHeaders?: () => Record<string, string>
        fetchImpl?: typeof fetch
    }
): Promise<BlobPushResult> {
    const fetchFn = deps.fetchImpl ?? globalThis.fetch
    const hubUrl = deps.getHubUrl().replace(/\/+$/, '')
    const transferUrl = `${hubUrl}/cli/blob-transfer/${payload.ticket}`
    const extraHeaders = deps.getHubHeaders?.() ?? {}
    const maxBytes = payload.maxBytes ?? DEFAULT_BLOB_PUSH_MAX_BYTES

    const notifyAbort = async (code: string, status: number, error: string): Promise<void> => {
        try {
            await fetchFn(transferUrl, {
                method: 'DELETE',
                headers: {
                    ...extraHeaders,
                    'content-type': 'application/json'
                },
                body: JSON.stringify({ code, status, error })
            })
        } catch {
            // Best effort — ticket TTL will clean up if Hub is unreachable.
        }
    }

    if (payload.kind === 'generated-image') {
        const image = payload.imageId ? getGeneratedImage(payload.imageId) : null
        if (!image) {
            await notifyAbort('not_found', 404, 'Generated image not found')
            return { success: false, code: 'not_found', error: 'Generated image not found' }
        }
        if (image.content.byteLength > maxBytes) {
            const error = `Blob exceeds maximum allowed size (${maxBytes} bytes)`
            await notifyAbort('blob_too_large', 413, error)
            return { success: false, code: 'blob_too_large', error }
        }
        try {
            const body = new Uint8Array(
                image.content.buffer,
                image.content.byteOffset,
                image.content.byteLength
            )
            const response = await fetchFn(transferUrl, {
                method: 'PUT',
                headers: {
                    ...extraHeaders,
                    'content-type': image.mimeType || 'application/octet-stream',
                    'content-length': String(body.byteLength),
                    'x-blob-filename': encodeURIComponent(image.fileName)
                },
                body
            })
            if (!response.ok) {
                const text = await response.text().catch(() => '')
                return {
                    success: false,
                    code: response.status === 413 ? 'blob_too_large' : 'transfer_failed',
                    error: text || `Blob transfer failed with HTTP ${response.status}`
                }
            }
            return { success: true, bytes: body.byteLength }
        } catch (error) {
            const message = getErrorMessage(error, 'Failed to stream generated image')
            await notifyAbort('transfer_failed', 502, message)
            return { success: false, code: 'transfer_failed', error: message }
        }
    }

    // kind === 'session-file'
    const workingDirectory = deps.workingDirectory
    if (!workingDirectory || !payload.path) {
        await notifyAbort('not_found', 404, 'Session file path unavailable')
        return { success: false, code: 'not_found', error: 'Session file path unavailable' }
    }

    const validation = validatePath(payload.path, workingDirectory)
    if (!validation.valid) {
        const error = validation.error ?? 'Invalid file path'
        await notifyAbort('not_found', 404, error)
        return { success: false, code: 'not_found', error }
    }

    let resolvedPath: string
    let fileSize: number
    try {
        resolvedPath = await resolveReadablePath(resolve(workingDirectory, payload.path), workingDirectory)
        const stats = await stat(resolvedPath)
        if (!stats.isFile()) {
            await notifyAbort('not_found', 404, 'Path is not a regular file')
            return { success: false, code: 'not_found', error: 'Path is not a regular file' }
        }
        if (stats.size > maxBytes) {
            const error = `file_too_large: File size (${stats.size} bytes) exceeds limit (${maxBytes} bytes)`
            await notifyAbort('blob_too_large', 413, error)
            return { success: false, code: 'blob_too_large', error }
        }
        fileSize = stats.size
    } catch (error) {
        const message = getErrorMessage(error, 'File not found')
        await notifyAbort('not_found', 404, message)
        return { success: false, code: 'not_found', error: message }
    }

    const readStream = createReadStream(resolvedPath)
    try {
        const webStream = Readable.toWeb(readStream) as unknown as RequestInit['body']
        const init: RequestInit & { duplex?: 'half' } = {
            method: 'PUT',
            headers: {
                ...extraHeaders,
                'content-type': 'application/octet-stream',
                'content-length': String(fileSize),
                'x-blob-filename': encodeURIComponent(basename(resolvedPath))
            },
            body: webStream,
            duplex: 'half'
        }
        const response = await fetchFn(transferUrl, init)
        if (!response.ok) {
            readStream.destroy()
            const text = await response.text().catch(() => '')
            return {
                success: false,
                code: response.status === 413 ? 'blob_too_large' : 'transfer_failed',
                error: text || `Blob transfer failed with HTTP ${response.status}`
            }
        }
        return { success: true, bytes: fileSize }
    } catch (error) {
        readStream.destroy()
        const message = getErrorMessage(error, 'Failed to stream session file')
        await notifyAbort('transfer_failed', 502, message)
        return { success: false, code: 'transfer_failed', error: message }
    }
}

export function registerFileHandlers(
    rpcHandlerManager: RpcHandlerManager,
    workingDirectory: string,
    options: RegisterFileHandlersOptions = {}
): void {
    const hardMaxBytes = typeof options.readFileMaxBytes === 'number'
        && Number.isFinite(options.readFileMaxBytes)
        && options.readFileMaxBytes > 0
        ? Math.floor(options.readFileMaxBytes)
        : DEFAULT_READ_FILE_MAX_BYTES

    rpcHandlerManager.registerHandler<ReadFileRequest, ReadFileResponse>(RPC_METHODS.ReadFile, async (data) => {
        logger.debug('Read file request:', data.path)

        const validation = validatePath(data.path, workingDirectory)
        if (!validation.valid) {
            return rpcError(validation.error ?? 'Invalid file path')
        }

        try {
            const resolvedPath = await resolveReadablePath(resolve(workingDirectory, data.path), workingDirectory)
            const requestedMaxBytes = typeof data.maxBytes === 'number' && Number.isFinite(data.maxBytes) && data.maxBytes > 0
                ? Math.min(Math.floor(data.maxBytes), hardMaxBytes)
                : hardMaxBytes

            // R3-13: Always stat before reading so oversized files fail fast with
            // `file_too_large` instead of loading unbounded bytes + Base64 OOM.
            const preStats = await stat(resolvedPath)
            if (!preStats.isFile()) {
                return rpcError('Path is not a regular file')
            }
            if (preStats.size > requestedMaxBytes) {
                return fileTooLargeResponse(preStats.size, requestedMaxBytes)
            }

            const buffer = await readBoundedRegularFile(resolvedPath, requestedMaxBytes)
            const finalStats = await stat(resolvedPath)
            const content = buffer.toString('base64')
            return {
                success: true,
                content,
                size: finalStats.size,
                modified: finalStats.mtime.getTime()
            }
        } catch (error) {
            logger.debug('Failed to read file:', error)
            const message = getErrorMessage(error, 'Failed to read file')
            if (/too large/i.test(message)) {
                return {
                    success: false,
                    code: 'file_too_large',
                    error: `file_too_large: ${message}`
                }
            }
            return rpcError(message)
        }
    })

    if (options.getHubUrl) {
        const getHubUrl = options.getHubUrl
        rpcHandlerManager.registerHandler<BlobPushRequestPayload, BlobPushResult>(
            RPC_METHODS.BlobPushRequest,
            async (data) => await handleBlobPushRequest(data, {
                workingDirectory,
                getHubUrl,
                getHubHeaders: options.getHubHeaders,
                fetchImpl: options.fetchImpl
            })
        )
    }

    rpcHandlerManager.registerHandler<ReadGeneratedImageRequest, ReadGeneratedImageResponse>(RPC_METHODS.ReadGeneratedImage, async (data) => {
        logger.debug('Read generated image request:', data.id)

        const image = getGeneratedImage(data.id)
        if (!image) {
            return rpcError('Generated image not found')
        }

        try {
            return {
                success: true,
                content: image.content.toString('base64'),
                mimeType: image.mimeType,
                fileName: image.fileName
            }
        } catch (error) {
            logger.debug('Failed to read generated image:', error)
            return rpcError(getErrorMessage(error, 'Failed to read generated image'))
        }
    })

    rpcHandlerManager.registerHandler<WriteFileRequest, WriteFileResponse>(RPC_METHODS.WriteFile, async (data) => {
        logger.debug('Write file request:', data.path)

        const validation = validatePath(data.path, workingDirectory)
        if (!validation.valid) {
            return rpcError(validation.error ?? 'Invalid file path')
        }

        try {
            if (data.expectedHash !== null && data.expectedHash !== undefined) {
                try {
                    const existingBuffer = await readFile(data.path)
                    const existingHash = createHash('sha256').update(existingBuffer).digest('hex')

                    if (existingHash !== data.expectedHash) {
                        return rpcError(`File hash mismatch. Expected: ${data.expectedHash}, Actual: ${existingHash}`)
                    }
                } catch (error) {
                    const nodeError = error as NodeJS.ErrnoException
                    if (nodeError.code !== 'ENOENT') {
                        throw error
                    }
                    return rpcError('File does not exist but hash was provided')
                }
            } else {
                try {
                    await stat(data.path)
                    return rpcError('File already exists but was expected to be new')
                } catch (error) {
                    const nodeError = error as NodeJS.ErrnoException
                    if (nodeError.code !== 'ENOENT') {
                        throw error
                    }
                }
            }

            const buffer = Buffer.from(data.content, 'base64')
            await writeFile(data.path, buffer)

            const hash = createHash('sha256').update(buffer).digest('hex')

            return { success: true, hash }
        } catch (error) {
            logger.debug('Failed to write file:', error)
            return rpcError(getErrorMessage(error, 'Failed to write file'))
        }
    })
}
