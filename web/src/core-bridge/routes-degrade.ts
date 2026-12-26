/**
 * W1.6 legacy routes answered with safe empty/default shapes (degradations).
 *
 * The old Web has no `/api/features` switches for bots, voice, scratchlist,
 * tasks, skills, or workspace files — its shell always asks for them. In core
 * mode every such call must come back with the legacy shape it expects
 * (`200`, empty arrays / safe defaults) instead of `501`, so pages render
 * instead of turning red. Routes that actually map onto a Rust hub endpoint
 * (scratchlist single-entry, simple upload, file delete) do so; the rest are
 * documented as gaps in the W1.6 report.
 */

import { isCoreBridgeError, isRecord } from './index'
import {
    bridgeHttpError,
    coreRequest,
    decodeBase64Content,
    looksLikeHubFileId,
    notFound,
    parseBodyObject,
    uploadToCoreHub
} from './routes-helpers'
import type { CoreUploadResult, CoreUploadFailure } from './routes-helpers'
import type { HandlerResult, RouteContext, RouteDef } from './routes-helpers'

const ID = '([^/]+)'
const MAX_SCRATCHLIST_ENTRY_ID = 128

// ---------------------------------------------------------------------------
// Bots / voice / skills / slash commands / tasks / jobs
// ---------------------------------------------------------------------------

function emptyVoiceCredentials(): Record<string, unknown> {
    const masked = () => ({ configured: false, source: 'none', hint: null, editable: true })
    return {
        openai: masked(),
        elevenlabs: masked(),
        deepgram: masked(),
        groq: masked(),
        openaiCompatible: {
            configured: false,
            source: 'none',
            baseUrl: null,
            model: null,
            baseUrlEditable: true,
            modelEditable: true,
            apiKey: masked()
        },
        voiceBackends: {
            elevenlabs: masked(),
            geminiLive: masked(),
            qwenRealtime: masked()
        }
    }
}

// ---------------------------------------------------------------------------
// Scratchlist (legacy multi-entry ↔ Rust hub single draft)
// ---------------------------------------------------------------------------

function projectHubScratchlistAttachments(raw: unknown): Array<Record<string, unknown>> {
    if (!Array.isArray(raw)) return []
    const out: Array<Record<string, unknown>> = []
    for (const item of raw) {
        if (!isRecord(item)) continue
        const fileId = typeof item.fileId === 'string' && item.fileId.length > 0 ? item.fileId : null
        if (!fileId) continue
        out.push({
            id: fileId,
            filename: typeof item.filename === 'string' ? item.filename : '',
            mimeType: typeof item.mime === 'string'
                ? item.mime
                : (typeof item.mimeType === 'string' ? item.mimeType : 'application/octet-stream'),
            size: typeof item.size === 'number' && Number.isFinite(item.size) ? item.size : 0,
            path: fileId
        })
    }
    return out
}

function oldScratchlistAttachmentsToHub(raw: unknown): Array<Record<string, unknown>> {
    if (!Array.isArray(raw)) return []
    const out: Array<Record<string, unknown>> = []
    for (const item of raw) {
        if (!isRecord(item)) continue
        const fileId = looksLikeHubFileId(item.path)
            ? item.path
            : (looksLikeHubFileId(item.fileId) ? item.fileId : (looksLikeHubFileId(item.id) ? item.id : null))
        if (!fileId) continue
        out.push({
            fileId,
            filename: typeof item.filename === 'string' ? item.filename : '',
            mime: typeof item.mimeType === 'string'
                ? item.mimeType
                : (typeof item.mime === 'string' ? item.mime : 'application/octet-stream'),
            size: typeof item.size === 'number' && Number.isFinite(item.size) ? item.size : 0
        })
    }
    return out
}

function scratchlistRecord(raw: unknown): Record<string, unknown> | null {
    if (!isRecord(raw)) return null
    const inner = isRecord(raw.scratchlist) ? raw.scratchlist : null
    return inner
}

function projectScratchlistEntry(
    hubRecord: Record<string, unknown> | null,
    entryId: string,
    fallback: { text?: string; updatedAt?: number } = {}
): Record<string, unknown> {
    const updatedAt = hubRecord && typeof hubRecord.updatedAt === 'number' ? hubRecord.updatedAt : (fallback.updatedAt ?? 0)
    const text = hubRecord && typeof hubRecord.content === 'string' ? hubRecord.content : (fallback.text ?? '')
    return {
        entryId,
        text,
        createdAt: updatedAt,
        updatedAt,
        attachments: hubRecord ? projectHubScratchlistAttachments(hubRecord.attachments) : []
    }
}

async function fetchHubScratchlist(ctx: RouteContext, sessionId: string): Promise<Record<string, unknown> | null> {
    const raw = await coreRequest(ctx, 'GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}/scratchlist`)
    return scratchlistRecord(raw)
}

async function putHubScratchlist(
    ctx: RouteContext,
    sessionId: string,
    body: { content: string; attachments?: unknown[] }
): Promise<Record<string, unknown> | null> {
    const payload: Record<string, unknown> = { content: body.content }
    if (body.attachments && body.attachments.length > 0) payload.attachments = body.attachments
    const raw = await coreRequest(ctx, 'PUT', `/api/v1/sessions/${encodeURIComponent(sessionId)}/scratchlist`, { body: payload })
    return scratchlistRecord(raw)
}

async function handleGetScratchlist(ctx: RouteContext): Promise<HandlerResult> {
    const sessionId = ctx.params[0]!
    const record = await fetchHubScratchlist(ctx, sessionId)
    if (!record) return { body: { entries: [] } }
    const text = typeof record.content === 'string' ? record.content : ''
    const attachments = projectHubScratchlistAttachments(record.attachments)
    if (!text && attachments.length === 0) return { body: { entries: [] } }
    return { body: { entries: [projectScratchlistEntry(record, 'core')] } }
}

async function handleCreateScratchlistEntry(ctx: RouteContext): Promise<HandlerResult> {
    const sessionId = ctx.params[0]!
    const body = parseBodyObject(ctx.req)
    const text = typeof body.text === 'string' ? body.text : ''
    const attachments = oldScratchlistAttachmentsToHub(body.attachments)
    const record = await putHubScratchlist(ctx, sessionId, { content: text, attachments })
    const entryId = typeof body.entryId === 'string' && body.entryId.trim()
        ? body.entryId.trim().slice(0, MAX_SCRATCHLIST_ENTRY_ID)
        : 'core'
    const fallbackAt = typeof body.createdAt === 'number' && Number.isFinite(body.createdAt) ? Math.trunc(body.createdAt) : 0
    return { body: { entry: projectScratchlistEntry(record, entryId, { text, updatedAt: fallbackAt }) } }
}

async function handleUpdateScratchlistEntry(ctx: RouteContext): Promise<HandlerResult> {
    const sessionId = ctx.params[0]!
    const entryId = ctx.params[1]!
    const body = parseBodyObject(ctx.req)
    const text = typeof body.text === 'string' ? body.text : ''
    // Preserve hub-attached files while replacing the single draft's text.
    // A failed read aborts the edit instead of risking a wipe with `[]`.
    const current = await fetchHubScratchlist(ctx, sessionId)
    const attachments: unknown[] = current && Array.isArray(current.attachments) ? current.attachments : []
    const record = await putHubScratchlist(ctx, sessionId, { content: text, attachments })
    return { body: { entry: projectScratchlistEntry(record, entryId.slice(0, MAX_SCRATCHLIST_ENTRY_ID), { text }) } }
}

async function handleDeleteScratchlistEntry(ctx: RouteContext): Promise<HandlerResult> {
    const sessionId = ctx.params[0]!
    // Single-draft model: "delete the entry" clears the draft (and its files).
    await putHubScratchlist(ctx, sessionId, { content: '', attachments: [] })
    return { body: { ok: true } }
}

async function handleUploadScratchlistAttachment(ctx: RouteContext): Promise<HandlerResult> {
    const sessionId = ctx.params[0]!
    const body = parseBodyObject(ctx.req)
    const filename = typeof body.filename === 'string' ? body.filename.trim() : ''
    const bytes = decodeBase64Content(body.content)
    const mimeType = typeof body.mimeType === 'string' ? body.mimeType : 'application/octet-stream'
    if (!filename || !bytes) {
        return { body: { success: false, error: 'filename and base64 content are required', code: 'invalid_request' } }
    }
    const result = await uploadToCoreHub(ctx, { sessionId, filename, bytes, mimeType })
    if (!result.ok) {
        return { body: { success: false, error: result.message, code: result.code } }
    }
    return {
        body: {
            success: true,
            attachment: {
                id: result.fileId,
                filename: result.filename,
                mimeType: result.mimeType,
                size: result.size,
                path: result.fileId
            }
        }
    }
}

async function handleDeleteScratchlistAttachment(ctx: RouteContext): Promise<HandlerResult> {
    const sessionId = ctx.params[0]!
    const attachmentId = ctx.params[1]!
    try {
        const current = await fetchHubScratchlist(ctx, sessionId)
        if (current) {
            const kept = Array.isArray(current.attachments)
                ? current.attachments.filter((item) => !(isRecord(item) && item.fileId === attachmentId))
                : []
            const content = typeof current.content === 'string' ? current.content : ''
            await putHubScratchlist(ctx, sessionId, { content, attachments: kept })
        }
    } catch (error) {
        if (isCoreBridgeError(error) && error.status === 401) throw error
    }
    if (looksLikeHubFileId(attachmentId)) {
        try {
            await coreRequest(ctx, 'DELETE', `/api/v1/files/${encodeURIComponent(attachmentId)}`)
        } catch {
            // Best-effort blob cleanup; the draft already dropped the reference.
        }
    }
    return { body: { ok: true } }
}

// ---------------------------------------------------------------------------
// Uploads (legacy single upload ↔ hub POST /api/v1/files; chunked → 404 fallback)
// ---------------------------------------------------------------------------

function uploadFailureBody(result: CoreUploadFailure | CoreUploadResult): Record<string, unknown> {
    return result.ok
        ? { success: true, path: result.fileId }
        : { success: false, error: result.message, code: result.code }
}

async function handleUploadFile(ctx: RouteContext): Promise<HandlerResult> {
    const sessionId = ctx.params[0]!
    const body = parseBodyObject(ctx.req)
    const filename = typeof body.filename === 'string' ? body.filename.trim() : ''
    const mimeType = typeof body.mimeType === 'string' ? body.mimeType : 'application/octet-stream'
    const bytes = decodeBase64Content(body.content)
    if (!filename || !bytes) {
        return { body: { success: false, error: 'filename and base64 content are required', code: 'upload_invalid_chunk' } }
    }
    const result = await uploadToCoreHub(ctx, { sessionId, filename, bytes, mimeType })
    return { body: uploadFailureBody(result) }
}

async function handleUploadDelete(ctx: RouteContext): Promise<HandlerResult> {
    const body = parseBodyObject(ctx.req)
    const path = typeof body.path === 'string' ? body.path.trim() : ''
    if (looksLikeHubFileId(path)) {
        try {
            await coreRequest(ctx, 'DELETE', `/api/v1/files/${encodeURIComponent(path)}`)
        } catch {
            // Best-effort — the old adapter ignores a delete failure.
        }
    }
    return { body: { success: true } }
}

function handleChunkedUnsupported(): never {
    // attachmentAdapter treats a 404 from init-chunk as "chunked unsupported" and
    // falls back to the simple upload path (for files up to 50 MiB).
    throw notFound('chunked_upload_unsupported', 'Chunked upload is not supported in core mode; use the single upload path')
}

function handleChunkedStep(ctx: RouteContext): HandlerResult {
    const step = ctx.params[2]!
    if (step === 'abort') return { body: { success: true } }
    return { body: { success: false, error: 'Chunked upload is not supported in core mode', code: 'chunked_upload_unsupported' } }
}

// ---------------------------------------------------------------------------
// Safe empty workspace / git / verify-delivery / push
// ---------------------------------------------------------------------------

function handleVerifyDelivery(ctx: RouteContext): HandlerResult {
    const body = parseBodyObject(ctx.req)
    const localIds = Array.isArray(body.localIds)
        ? body.localIds.filter((id): id is string => typeof id === 'string')
        : []
    return {
        body: {
            verdicts: localIds.map((localId) => ({ localId, state: 'unknown' })),
            unsupported: true
        }
    }
}

export const degradeRoutes: RouteDef[] = [
    // Bots: never used by the Rust hub; the sidebar renders an empty Bots section.
    {
        method: 'GET',
        pattern: /^\/api\/bots$/,
        name: 'listBots',
        handler: async () => ({ body: { bots: [] } })
    },

    // Voice: the hub has no voice backend; every read answers the disabled shape.
    {
        method: 'GET',
        pattern: /^\/api\/voice\/voices$/,
        name: 'fetchVoices',
        handler: async () => ({ body: { voices: [] } })
    },
    {
        method: 'GET',
        pattern: /^\/api\/voice\/transcription\/providers$/,
        name: 'fetchTranscriptionProviders',
        handler: async () => ({ body: { providers: [] } })
    },
    {
        method: 'GET',
        pattern: /^\/api\/voice\/transcription\/credentials$/,
        name: 'fetchTranscriptionCredentials',
        handler: async () => ({ body: emptyVoiceCredentials() })
    },
    {
        method: 'PUT',
        pattern: /^\/api\/voice\/transcription\/credentials$/,
        name: 'updateTranscriptionCredentials',
        handler: async () => ({ body: emptyVoiceCredentials() })
    },
    {
        method: 'POST',
        pattern: /^\/api\/voice\/telemetry$/,
        name: 'sendVoiceTelemetry',
        handler: async () => ({ body: { ok: true } })
    },
    {
        method: 'POST',
        pattern: /^\/api\/voice\/(?:token|qwen-token|gemini-token)$/,
        name: 'fetchVoiceToken',
        handler: async () => ({ body: { allowed: false, error: 'Voice is not available in core mode' } })
    },

    // Scratchlist: hub single draft mapped to the legacy entries array.
    {
        method: 'GET',
        pattern: /^\/api\/sessions\/scratchlist-status$/,
        name: 'getScratchlistSessionIds',
        handler: async () => ({ body: { sessionIds: [] } })
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/scratchlist$`),
        name: 'getScratchlist',
        handler: handleGetScratchlist
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/scratchlist$`),
        name: 'createScratchlistEntry',
        handler: handleCreateScratchlistEntry
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/scratchlist/upload$`),
        name: 'uploadScratchlistAttachment',
        handler: handleUploadScratchlistAttachment
    },
    {
        method: 'DELETE',
        pattern: new RegExp(`^/api/sessions/${ID}/scratchlist/attachments/${ID}$`),
        name: 'deleteScratchlistAttachment',
        handler: handleDeleteScratchlistAttachment
    },
    {
        method: 'PUT',
        pattern: new RegExp(`^/api/sessions/${ID}/scratchlist/${ID}$`),
        name: 'updateScratchlistEntry',
        handler: handleUpdateScratchlistEntry
    },
    {
        method: 'DELETE',
        pattern: new RegExp(`^/api/sessions/${ID}/scratchlist/${ID}$`),
        name: 'deleteScratchlistEntry',
        handler: handleDeleteScratchlistEntry
    },

    // Session tasks (multi-run scheduler): the Rust hub has none — empty lists.
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/tasks$`),
        name: 'listSessionTasks',
        handler: async () => ({ body: { tasks: [] } })
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/tasks/history$`),
        name: 'listSessionTaskRuns',
        handler: async () => ({ body: { runs: [] } })
    },

    // Attached session jobs: empty primary; the Rust hub tracks background work in event state.
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/jobs$`),
        name: 'listSessionJobs',
        handler: async () => ({ body: { jobs: [], primary: null, primaryState: 'none' } })
    },

    // Slash commands / skills: empty lists; the composer merges its built-ins.
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/slash-commands$`),
        name: 'getSlashCommands',
        handler: async () => ({ body: { success: true, commands: [] } })
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/skills$`),
        name: 'getSkills',
        handler: async () => ({ body: { success: true, skills: [] } })
    },

    // Message delivery verification: the old UI asks when a row is indeterminate.
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/messages/verify-delivery$`),
        name: 'verifyDelivery',
        handler: handleVerifyDelivery
    },

    // Uploads: single upload maps to hub files; chunked init 404s to trigger the legacy fallback.
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/upload$`),
        name: 'uploadFile',
        handler: handleUploadFile
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/uploads$`),
        name: 'initChunkedUpload',
        handler: handleChunkedUnsupported
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/uploads/${ID}/(chunk|finalize|abort)$`),
        name: 'chunkedUploadStep',
        handler: handleChunkedStep
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/upload/delete$`),
        name: 'deleteUploadFile',
        handler: handleUploadDelete
    },

    // Workspace files / git: no runner file RPC on the Rust hub — safe empty states.
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/directory$`),
        name: 'listSessionDirectory',
        handler: async () => ({ body: { success: true, entries: [] } })
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/files$`),
        name: 'searchSessionFiles',
        handler: async () => ({ body: { success: true, files: [] } })
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/file$`),
        name: 'readSessionFile',
        handler: async () => ({ body: { success: false, error: 'Workspace files are not available in core mode' } })
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/git-status$`),
        name: 'getGitStatus',
        handler: async () => ({ body: { success: true, stdout: '', stderr: '', exitCode: 0 } })
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/git-diff-numstat$`),
        name: 'getGitDiffNumstat',
        handler: async () => ({ body: { success: true, stdout: '', stderr: '', exitCode: 0 } })
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/git-diff-file$`),
        name: 'getGitDiffFile',
        handler: async () => ({ body: { success: true, stdout: '', stderr: '', exitCode: 0 } })
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/cursor-chat-store$`),
        name: 'getCursorChatStoreStatus',
        handler: async () => ({ body: { onDisk: false, store: null } })
    },

    // Web Push: no VAPID endpoint on the Rust hub. The old hook catches the
    // 404 silently; subscribe/unsubscribe are no-ops so the control settles.
    {
        method: 'GET',
        pattern: /^\/api\/push\/vapid-public-key$/,
        name: 'getPushVapidPublicKey',
        handler: () => {
            throw bridgeHttpError(404, 'push_unsupported', 'Web Push is not supported by the Rust hub')
        }
    },
    {
        method: 'POST',
        pattern: /^\/api\/push\/subscribe$/,
        name: 'subscribePushNotifications',
        handler: async () => ({ body: { ok: true } })
    },
    {
        method: 'DELETE',
        pattern: /^\/api\/push\/subscribe$/,
        name: 'unsubscribePushNotifications',
        handler: async () => ({ body: { ok: true } })
    },

    // Passkey / Telegram bind: the Rust hub has no passkey routes and no
    // Telegram initData binding. Direct login calls are intercepted in
    // client.ts and come here; the list endpoint answers empty so a passkey
    // settings surface renders, and the login ceremonies fail with a clear
    // `core_auth_unsupported` instead of reaching the old hub.
    {
        method: 'GET',
        pattern: /^\/api\/passkeys$/,
        name: 'listPasskeys',
        handler: async () => ({ body: { passkeys: [] } })
    },
    {
        method: 'DELETE',
        pattern: new RegExp(`^/api/passkeys/${ID}$`),
        name: 'deletePasskey',
        handler: async () => ({ body: { ok: true } })
    },
    {
        method: 'POST',
        pattern: /^\/api\/passkey\/browser\/(?:login|register)\/start$/,
        name: 'startPasskeyBrowser',
        handler: () => {
            throw bridgeHttpError(501, 'core_auth_unsupported', 'Passkey login is not supported by the Rust hub yet')
        }
    },
    {
        method: 'POST',
        pattern: /^\/api\/passkey\/browser\/exchange$/,
        name: 'exchangePasskeyCode',
        handler: () => {
            throw bridgeHttpError(501, 'core_auth_unsupported', 'Passkey login is not supported by the Rust hub yet')
        }
    },
    {
        method: 'POST',
        pattern: /^\/api\/bind$/,
        name: 'legacyBind',
        handler: () => {
            throw bridgeHttpError(501, 'core_auth_unsupported', 'Telegram login is not supported by the Rust hub yet')
        }
    },

    // Direct-fetch fallbacks intercepted in client.ts (no old-hub traffic in core mode).
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/model-error/bridge$`),
        name: 'bridgeModelError',
        handler: async () => ({ body: { ok: false, reason: 'Model error bridging is not available in core mode' } })
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/migrate-to-acp$`),
        name: 'migrateCursorSessionToAcp',
        handler: async (ctx) => ({
            body: {
                ok: false,
                sessionId: ctx.params[0],
                reason: 'no_legacy_store_on_disk',
                message: 'Cursor session migration is not available in core mode',
                durationMs: 0
            }
        })
    }
]