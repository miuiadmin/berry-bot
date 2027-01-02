/**
 * Native `/api/v1` adapters for a session's drafts (the page calls them the
 * scratchlist), moved out of `core-bridge/routes-drafts.ts`. The hub keeps
 * them (`/api/v1/sessions/{id}/drafts`, `/api/v1/drafts/sessions`) and their
 * files live in the hub's files API; only the page's shapes live here.
 */

import { HUB_SCRATCHLIST_ATTACHMENT_PATH_PREFIX } from '@berry/protocol'
import type { ScratchlistAttachmentMetadata } from '@berry/protocol'
import {
    coreNativeErrorStatus,
    decodeBase64Bytes,
    isHubFileId,
    isRecord,
    nativeUploadToCoreHub,
    type CoreNativeTransport
} from './coreNative'

const enc = encodeURIComponent
type Row = Record<string, unknown>

function text(value: unknown): string {
    return typeof value === 'string' ? value : ''
}

function number(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

const draftsPath = (sessionId: string, tail = ''): string =>
    `/api/v1/sessions/${enc(sessionId)}/drafts${tail}`

function draftAttachment(attachment: unknown): ScratchlistAttachmentMetadata | null {
    if (!isRecord(attachment) || typeof attachment.fileId !== 'string' || !attachment.fileId) return null
    const fileId = attachment.fileId
    return {
        id: fileId,
        filename: text(attachment.filename),
        mimeType: text(attachment.mime),
        size: number(attachment.size),
        path: `${HUB_SCRATCHLIST_ATTACHMENT_PATH_PREFIX}${fileId}`
    }
}

function hubFileIdOfPath(value: unknown): string | null {
    if (typeof value !== 'string' || !value) return null
    const key = value.startsWith(HUB_SCRATCHLIST_ATTACHMENT_PATH_PREFIX)
        ? value.slice(HUB_SCRATCHLIST_ATTACHMENT_PATH_PREFIX.length)
        : value
    return isHubFileId(key) ? key : null
}

function hubAttachments(raw: unknown): Array<Record<string, unknown>> {
    if (!Array.isArray(raw)) return []
    const out: Array<Record<string, unknown>> = []
    for (const attachment of raw) {
        if (!isRecord(attachment)) continue
        const hubId = (isHubFileId(text(attachment.id)) ? text(attachment.id) : null)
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

export interface NativeDraftEntry {
    entryId: string
    text: string
    createdAt: number
    updatedAt: number
    attachments: ScratchlistAttachmentMetadata[]
}

/** A hub draft as the page's entry (the same shape in the session's export). */
export function nativeDraftEntry(draft: Row): NativeDraftEntry {
    return {
        entryId: text(draft.id),
        text: text(draft.text),
        createdAt: number(draft.createdAt),
        updatedAt: number(draft.updatedAt),
        attachments: Array.isArray(draft.attachments)
            ? draft.attachments.map(draftAttachment).filter((item): item is ScratchlistAttachmentMetadata => item !== null)
            : []
    }
}

function draftFrom(raw: unknown, fallback: () => NativeDraftEntry): NativeDraftEntry {
    return isRecord(raw) && isRecord(raw.draft) ? nativeDraftEntry(raw.draft) : fallback()
}

function isLoginError(error: unknown): boolean {
    return coreNativeErrorStatus(error) === 401
}

export async function nativeGetScratchlistSessionIds(
    t: CoreNativeTransport,
    options?: { signal?: AbortSignal }
): Promise<string[]> {
    try {
        const raw = await t.request('GET', '/api/v1/drafts/sessions', { signal: options?.signal })
        if (isRecord(raw) && Array.isArray(raw.sessionIds)) {
            return raw.sessionIds.filter((id): id is string => typeof id === 'string')
        }
    } catch (error) {
        if (isLoginError(error)) throw error
    }
    return []
}

export async function nativeGetScratchlist(t: CoreNativeTransport, sessionId: string, options?: { signal?: AbortSignal }): Promise<{ entries: NativeDraftEntry[] }> {
    const raw = await t.request('GET', draftsPath(sessionId), { signal: options?.signal })
    const drafts = isRecord(raw) && Array.isArray(raw.drafts) ? raw.drafts.filter(isRecord) : []
    return { entries: drafts.map(nativeDraftEntry) }
}

export async function nativeCreateScratchlistEntry(
    t: CoreNativeTransport,
    sessionId: string,
    body: { text: string; entryId?: string; createdAt?: number; attachments?: ScratchlistAttachmentMetadata[] }
): Promise<{ entry: NativeDraftEntry }> {
    const draftText = typeof body.text === 'string' ? body.text : ''
    const entryId = typeof body.entryId === 'string' && body.entryId.trim() ? body.entryId.trim() : undefined
    const createdAt = typeof body.createdAt === 'number' && Number.isFinite(body.createdAt)
        ? Math.trunc(body.createdAt)
        : undefined
    const raw = await t.request('POST', draftsPath(sessionId), {
        body: {
            text: draftText,
            ...(entryId ? { id: entryId } : {}),
            ...(createdAt !== undefined ? { createdAt } : {}),
            attachments: hubAttachments(body.attachments)
        }
    })
    return {
        entry: draftFrom(raw, () => ({
            entryId: entryId ?? '',
            text: draftText,
            createdAt: createdAt ?? 0,
            updatedAt: t.now(),
            attachments: Array.isArray(body.attachments) ? body.attachments : []
        }))
    }
}

export async function nativeUpdateScratchlistEntry(
    t: CoreNativeTransport,
    sessionId: string,
    entryId: string,
    entryText: string
): Promise<{ entry: NativeDraftEntry }> {
    const raw = await t.request('PATCH', draftsPath(sessionId, `/${enc(entryId)}`), {
        body: { text: entryText }
    })
    return {
        entry: draftFrom(raw, () => ({ entryId, text: entryText, createdAt: 0, updatedAt: t.now(), attachments: [] }))
    }
}

export async function nativeDeleteScratchlistEntry(t: CoreNativeTransport, sessionId: string, entryId: string): Promise<void> {
    await t.request('DELETE', draftsPath(sessionId, `/${enc(entryId)}`))
}

export async function nativeUploadScratchlistAttachment(
    t: CoreNativeTransport,
    sessionId: string,
    filename: string,
    content: string,
    mimeType: string
): Promise<{ success: boolean; attachment?: ScratchlistAttachmentMetadata; error?: string; code?: string }> {
    const name = typeof filename === 'string' ? filename.trim() : ''
    const bytes = decodeBase64Bytes(content)
    const mime = typeof mimeType === 'string' && mimeType ? mimeType : 'application/octet-stream'
    if (!name || !bytes) {
        return { success: false, error: 'filename and base64 content are required', code: 'invalid_request' }
    }
    const result = await nativeUploadToCoreHub(t, { sessionId, filename: name, bytes, mimeType: mime })
    if (!result.ok) return { success: false, error: result.message, code: result.code }
    return {
        success: true,
        attachment: {
            id: result.fileId!,
            filename: result.filename!,
            mimeType: result.mimeType!,
            size: result.size!,
            path: `${HUB_SCRATCHLIST_ATTACHMENT_PATH_PREFIX}${result.fileId}`
        }
    }
}

export async function nativeDeleteScratchlistAttachment(
    t: CoreNativeTransport,
    sessionId: string,
    attachmentId: string
): Promise<void> {
    if (!isHubFileId(attachmentId)) return
    try {
        await t.request('DELETE', `/api/v1/files/${enc(attachmentId)}`)
    } catch (error) {
        if (isLoginError(error)) throw error
    }
    try {
        const raw = await t.request('GET', draftsPath(sessionId))
        const drafts = isRecord(raw) && Array.isArray(raw.drafts) ? raw.drafts.filter(isRecord) : []
        for (const draft of drafts) {
            const attachments = Array.isArray(draft.attachments) ? draft.attachments : []
            if (!attachments.some((item) => isRecord(item) && item.fileId === attachmentId)) continue
            const kept = attachments.filter((item) => !(isRecord(item) && item.fileId === attachmentId))
            await t.request('PATCH', draftsPath(sessionId, `/${enc(text(draft.id))}`), { body: { attachments: kept } })
        }
    } catch (error) {
        if (isLoginError(error)) throw error
    }
}
