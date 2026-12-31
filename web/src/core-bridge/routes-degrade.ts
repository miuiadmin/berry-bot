/**
 * W1.6 legacy routes answered with safe empty/default shapes (degradations).
 *
 * The old Web has no `/api/features` switches for bots, voice, tasks or
 * workspace files — its shell always asks for them. In core mode every such
 * call must come back with the legacy shape it expects (`200`, empty arrays /
 * safe defaults) instead of `501`, so pages render instead of turning red.
 * Routes that actually map onto a Rust hub endpoint (simple upload, file
 * delete) do so; the rest are documented as gaps in the W1.6 report.
 *
 * Skills, slash commands, workspace files, Git, delivery verification, the
 * drafts, Web Push and bots left this table once the hub served them
 * (`routes-machine.ts`, `routes-session-ops.ts`, `routes-drafts.ts`,
 * `routes-push.ts`, `routes-bots.ts`).
 */

import { isCoreBridgeError, isRecord } from './index'
import {
    bridgeHttpError,
    coreRequest,
    decodeBase64Content,
    looksLikeHubFileId,
    parseBodyObject,
    uploadToCoreHub
} from './routes-helpers'
import type { CoreUploadResult, CoreUploadFailure } from './routes-helpers'
import type { HandlerResult, RouteContext, RouteDef } from './routes-helpers'

const ID = '([^/]+)'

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

// ---------------------------------------------------------------------------
// Safe empty cursor-chat-store / push
// ---------------------------------------------------------------------------

export const degradeRoutes: RouteDef[] = [
    // Bots live on the Rust hub (`routes-bots.ts`).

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

    // Session tasks live on the Rust hub (`routes-tasks.ts`).

    // Attached session jobs: empty primary; the Rust hub tracks background work in event state.
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/jobs$`),
        name: 'listSessionJobs',
        handler: async () => ({ body: { jobs: [], primary: null, primaryState: 'none' } })
    },

    // Uploads: the single upload maps to hub files; the chunked one is in `routes-maintenance.ts`.
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/upload$`),
        name: 'uploadFile',
        handler: handleUploadFile
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/upload/delete$`),
        name: 'deleteUploadFile',
        handler: handleUploadDelete
    },

    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/cursor-chat-store$`),
        name: 'getCursorChatStoreStatus',
        // Berry 2.1 (`RC-M9`): probe the live Runner `~/.cursor` store via Hub
        // `GET /api/v1/sessions/{id}/cursor-chat-store`, falling back to empty
        // only on 404/405/501 for older Hubs.
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            try {
                const raw = await coreRequest(
                    ctx,
                    'GET',
                    `/api/v1/sessions/${encodeURIComponent(sessionId)}/cursor-chat-store`
                )
                if (isRecord(raw) && typeof raw.onDisk === 'boolean') {
                    return { body: { onDisk: raw.onDisk, store: raw.store ?? null } }
                }
            } catch (error) {
                if (!isCoreBridgeError(error) || (error.status !== 404 && error.status !== 405 && error.status !== 501)) {
                    // Fall back safely when the runner is temporarily offline.
                }
            }
            return { body: { onDisk: false, store: null } }
        }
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
