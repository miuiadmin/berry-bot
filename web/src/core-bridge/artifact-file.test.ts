import { describe, expect, it } from 'vitest'
import { projectArtifactFile } from '@/core-bridge/projectionSession'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import { TRANSCRIPT_EVENT_TYPES } from '@/core-bridge/transcript'

describe('artifact.file end-to-end web projection (P10 / 2.2-W2-07)', () => {
    it('counts artifact.file as a visible transcript event', () => {
        expect(TRANSCRIPT_EVENT_TYPES.has('artifact.file')).toBe(true)
    })

    it('projects artifact.file payload into a delivered-file agent message and normalizes cleanly', () => {
        const projected = projectArtifactFile({
            fileId: 'file_abc123',
            filename: '人情登记簿整理统计_20261231.pdf',
            mimeType: 'application/pdf',
            size: 2287783,
            sha256: 'a'.repeat(64),
            title: '人情登记簿打印版',
            caption: '共 7 页 A4，总额 ¥45,664',
            expiresAt: 1900000000000,
        }, 'codex')
        expect(projected).not.toBeNull()
        expect(projected!.id).toBe('file:file_abc123')

        const normalized = normalizeDecryptedMessage({
            id: projected!.id,
            seq: 10,
            localId: null,
            createdAt: 1700000000000,
            content: projected!.content,
        })
        expect(normalized).not.toBeNull()
        expect(normalized!.role).toBe('agent')
        if (normalized!.role === 'agent') {
            expect(normalized!.content).toHaveLength(1)
            const part = normalized!.content[0]!
            expect(part.type).toBe('delivered-file')
            if (part.type === 'delivered-file') {
                expect(part.fileId).toBe('file_abc123')
                expect(part.fileName).toBe('人情登记簿整理统计_20261231.pdf')
                expect(part.mimeType).toBe('application/pdf')
                expect(part.size).toBe(2287783)
                expect(part.title).toBe('人情登记簿打印版')
                expect(part.caption).toBe('共 7 页 A4，总额 ¥45,664')
                expect(part.expiresAt).toBe(1900000000000)
            }
        }
    })

    it('rejects malformed payloads missing fileId', () => {
        expect(projectArtifactFile({ filename: 'x.pdf' }, 'codex')).toBeNull()
        expect(projectArtifactFile(null, 'codex')).toBeNull()
    })

    it('preserves inline video metadata (displayMode, dimensions, durationMs, posterFileId)', () => {
        const projected = projectArtifactFile({
            fileId: 'file_vid_60fps',
            filename: 'berryos-desktop-demo.mp4',
            mimeType: 'video/mp4',
            size: 603646,
            title: 'BerryOS 60fps 录屏',
            displayMode: 'inline',
            width: 1080,
            height: 1920,
            durationMs: 14500,
            posterFileId: 'file_poster_1',
        }, 'codex')
        expect(projected).not.toBeNull()
        const normalized = normalizeDecryptedMessage({
            id: projected!.id,
            seq: 42,
            localId: null,
            createdAt: 1700000000000,
            content: projected!.content,
        })
        expect(normalized?.role).toBe('agent')
        if (normalized?.role === 'agent') {
            const part = normalized.content[0]!
            expect(part.type).toBe('delivered-file')
            if (part.type === 'delivered-file') {
                expect(part.displayMode).toBe('inline')
                expect(part.width).toBe(1080)
                expect(part.height).toBe(1920)
                expect(part.durationMs).toBe(14500)
                expect(part.posterFileId).toBe('file_poster_1')
            }
        }
    })
})
