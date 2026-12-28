/**
 * An image a tool returned, as the old Web itself reads the row the bridge
 * makes of it: the window keeps a row only when its normalizer makes a
 * message of it, and the page shows that message by its file id.
 */
import { describe, expect, it } from 'vitest'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@berry/protocol'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import { projectToolImages } from './projections'

const tool = {
    callId: 'c9',
    name: 'Read',
    status: 'completed',
    output: [
        { type: 'text', text: 'the screenshot' },
        { type: 'image', source: { type: 'file', file_id: 'file_imgabc', media_type: 'image/png' }, image_id: 'file_imgabc', file_name: 'Read-49779094.png' }
    ]
}

describe('an image a tool returned, read by the old Web', () => {
    it('is kept by the window and shown as a generated image of its file', () => {
        const [row] = projectToolImages(tool, 1300, AGENT_MESSAGE_PAYLOAD_TYPE)
        expect(row).toBeTruthy()
        const normalized = normalizeDecryptedMessage(row as never)
        expect(normalized).not.toBeNull()
        expect(normalized!.role).toBe('agent')
        expect(normalized!.content).toMatchObject([
            {
                type: 'generated-image',
                imageId: 'file_imgabc',
                fileName: 'Read-49779094.png',
                mimeType: 'image/png',
                source: { ingress: 'tool_result', toolCallId: 'c9', toolName: 'Read' }
            }
        ])
    })
})
