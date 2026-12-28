/**
 * A session's drafts — what the composer keeps for it before it is sent.
 * The hub owns them (`/api/v1/sessions/{id}/drafts`: several per session,
 * each with the files it carries), so a draft written on one page is found
 * on another; this module only speaks the page's shapes around that.
 *
 * A draft's files are the hub's files: the page parks them with the same
 * upload the hub takes for a prompt's attachments, and reads them back by
 * file id (`fetchScratchlistAttachmentBlob` already goes to the hub).
 */

import { isCoreBridgeError, isRecord } from './index'
import {
    coreRequest,
    decodeBase64Content,
    hubFileIdOfPath,
    looksLikeHubFileId,
    parseBodyObject,
    uploadToCoreHub
} from './routes-helpers'
import type { HandlerResult, RouteContext, RouteDef } from './routes-helpers'

const ID = '([^/]+)'
const enc = encodeURIComponent

type Row = Record<string, unknown>

function text(value: unknown): string {
    return typeof value === 'string' ? value : ''
}

function number(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

const draftsPath = (ctx: RouteContext, tail = ''): string =>
    `/api/v1/sessions/${enc(ctx.params[0]!)}/drafts${tail}`

/** A hub attachment as the page's draft attachment: the hub file's id names it, and its path says it lives on the hub. */
function draftAttachment(attachment: unknown): Row | null {
    if (!isRecord(attachment) || typeof attachment.fileId !== 'string' || !attachment.fileId) return null
    const fileId = attachment.fileId
    return {
        id: fileId,
        filename: text(attachment.filename),
        mimeType: text(attachment.mime),
        size: number(attachment.size),
        path: `berry-bot:scratchlist/${fileId}`
    }
}

/** The page's attachments for the hub: what names a file the hub filed —
 * the hub file id the upload answered as `id`, or the parked path around it. */
function hubAttachments(raw: unknown): Array<Record<string, unknown>> {
    if (!Array.isArray(raw)) return []
    const out: Array<Record<string, unknown>> = []
    for (const attachment of raw) {
        if (!isRecord(attachment)) continue
        const hubId = (looksLikeHubFileId(text(attachment.id)) ? text(attachment.id) : null)
            ?? hubFileIdOfPath(attachment.path)
            ?? (text(attachment.fileId) || null)
        if (!hubId) continue
        out.push({
            fileId: hubId,
            ...(text(attachment.filename) ? { filename: text(attachment.filename) } : {}),
            ...(text(attachment.mimeType) ? { mime: text(attachment.mimeType) } : {}),
            ...(number(attachment.size) > 0 ? { size: number(attachment.size) } : {})
        })
    }
    return out
}

/** A lost login is the page's to know; anything else here is not worth failing a delete over. */
function rethrowLogin(error: unknown): void {
    if (isCoreBridgeError(error) && error.status === 401) throw error
}

/** A hub draft as the page's entry (the same shape in the session's export). */
export function draftEntry(draft: Row): Row {
    return {
        entryId: text(draft.id),
        text: text(draft.text),
        createdAt: number(draft.createdAt),
        updatedAt: number(draft.updatedAt),
        attachments: Array.isArray(draft.attachments)
            ? draft.attachments.map(draftAttachment).filter((item): item is Row => item !== null)
            : []
    }
}

async function draftFrom(raw: unknown, fallback: () => Row): Promise<Row> {
    return isRecord(raw) && isRecord(raw.draft) ? draftEntry(raw.draft) : fallback()
}

export const draftRoutes: RouteDef[] = [
    {
        method: 'GET',
        pattern: /^\/api\/sessions\/scratchlist-status$/,
        name: 'getScratchlistSessionIds',
        handler: async (ctx) => {
            // The sessions that keep a draft, for the list's draft marks. Marks
            // the hub cannot name just now are no marks — not a failed list.
            let sessionIds: string[] = []
            try {
                const raw = await coreRequest(ctx, 'GET', '/api/v1/drafts/sessions')
                if (isRecord(raw) && Array.isArray(raw.sessionIds)) {
                    sessionIds = raw.sessionIds.filter((id): id is string => typeof id === 'string')
                }
            } catch (error) {
                rethrowLogin(error)
            }
            return { body: { sessionIds } }
        }
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/scratchlist$`),
        name: 'getScratchlist',
        handler: async (ctx) => {
            const raw = await coreRequest(ctx, 'GET', draftsPath(ctx))
            const drafts = isRecord(raw) && Array.isArray(raw.drafts) ? raw.drafts.filter(isRecord) : []
            return { body: { entries: drafts.map(draftEntry) } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/scratchlist$`),
        name: 'createScratchlistEntry',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            const draftText = typeof body.text === 'string' ? body.text : ''
            const entryId = typeof body.entryId === 'string' && body.entryId.trim() ? body.entryId.trim() : undefined
            const createdAt = typeof body.createdAt === 'number' && Number.isFinite(body.createdAt)
                ? Math.trunc(body.createdAt)
                : undefined
            const raw = await coreRequest(ctx, 'POST', draftsPath(ctx), {
                body: {
                    text: draftText,
                    ...(entryId ? { id: entryId } : {}),
                    ...(createdAt !== undefined ? { createdAt } : {}),
                    attachments: hubAttachments(body.attachments)
                }
            })
            return {
                body: {
                    entry: await draftFrom(raw, () => ({
                        entryId: entryId ?? '',
                        text: draftText,
                        createdAt: createdAt ?? 0,
                        updatedAt: ctx.facade.now(),
                        attachments: Array.isArray(body.attachments) ? body.attachments : []
                    }))
                }
            }
        }
    },
    {
        method: 'PUT',
        pattern: new RegExp(`^/api/sessions/${ID}/scratchlist/([^/]+)$`),
        name: 'updateScratchlistEntry',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const entryId = ctx.params[1]!
            const body = parseBodyObject(ctx.req)
            const draftText = typeof body.text === 'string' ? body.text : ''
            const raw = await coreRequest(ctx, 'PATCH', draftsPath(ctx, `/${enc(entryId)}`), {
                body: { text: draftText }
            })
            return {
                body: {
                    entry: await draftFrom(raw, () => ({ entryId, text: draftText, createdAt: 0, updatedAt: ctx.facade.now(), attachments: [] }))
                }
            }
        }
    },
    {
        method: 'DELETE',
        pattern: new RegExp(`^/api/sessions/${ID}/scratchlist/([^/]+)$`),
        name: 'deleteScratchlistEntry',
        handler: async (ctx) => {
            await coreRequest(ctx, 'DELETE', draftsPath(ctx, `/${enc(ctx.params[1]!)}`))
            return { body: { ok: true } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/scratchlist/upload$`),
        name: 'uploadScratchlistAttachment',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            const filename = typeof body.filename === 'string' ? body.filename.trim() : ''
            const bytes = decodeBase64Content(body.content)
            const mimeType = typeof body.mimeType === 'string' && body.mimeType ? body.mimeType : 'application/octet-stream'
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
                        path: `berry-bot:scratchlist/${result.fileId}`
                    }
                }
            }
        }
    },
    {
        method: 'DELETE',
        pattern: new RegExp(`^/api/sessions/${ID}/scratchlist/attachments/([^/]+)$`),
        name: 'deleteScratchlistAttachment',
        handler: async (ctx) => {
            const attachmentId = ctx.params[1]!
            if (!looksLikeHubFileId(attachmentId)) return { body: { ok: true } }
            // The file goes, and with it every draft's reference to it.
            try {
                await coreRequest(ctx, 'DELETE', `/api/v1/files/${enc(attachmentId)}`)
            } catch (error) {
                rethrowLogin(error)
                // Already gone: nothing left to forget.
            }
            try {
                const raw = await coreRequest(ctx, 'GET', draftsPath(ctx))
                const drafts = isRecord(raw) && Array.isArray(raw.drafts) ? raw.drafts.filter(isRecord) : []
                for (const draft of drafts) {
                    const attachments = Array.isArray(draft.attachments) ? draft.attachments : []
                    if (!attachments.some((item) => isRecord(item) && item.fileId === attachmentId)) continue
                    const kept = attachments.filter((item) => !(isRecord(item) && item.fileId === attachmentId))
                    await coreRequest(ctx, 'PATCH', draftsPath(ctx, `/${enc(text(draft.id))}`), { body: { attachments: kept } })
                }
            } catch (error) {
                rethrowLogin(error)
                // The file is gone whatever became of the references.
            }
            return { body: { ok: true } }
        }
    }
]
