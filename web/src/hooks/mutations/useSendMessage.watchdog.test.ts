import { describe, expect, it } from 'vitest'
import {
    SEND_WATCHDOG_MAX_MS,
    SEND_WATCHDOG_MS,
    computeSendWatchdogMs
} from './useSendMessage'

describe('computeSendWatchdogMs', () => {
    it('keeps small plain-text messages at the 10s base budget', () => {
        expect(computeSendWatchdogMs('hello world')).toBe(SEND_WATCHDOG_MS)
        expect(computeSendWatchdogMs('x'.repeat(16 * 1024))).toBe(SEND_WATCHDOG_MS)
        expect(computeSendWatchdogMs('x'.repeat(32 * 1024))).toBe(SEND_WATCHDOG_MS)
    })

    it('relaxes linearly for large payloads and messages with attachments, capped at 60s', () => {
        const sixtyFourKB = 'a'.repeat(64 * 1024)
        expect(computeSendWatchdogMs(sixtyFourKB)).toBe(12_000)

        const withPreview = [{
            id: 'att-1',
            filename: 'shot.png',
            mimeType: 'image/png',
            size: 100_000,
            path: '/uploads/shot.png',
            previewUrl: `data:image/webp;base64,${'A'.repeat(96 * 1024)}`,
        }]
        const budgetWithAttachment = computeSendWatchdogMs('check this', withPreview)
        expect(budgetWithAttachment).toBeGreaterThan(SEND_WATCHDOG_MS)
        expect(budgetWithAttachment).toBeLessThanOrEqual(SEND_WATCHDOG_MAX_MS)

        const hugeText = 'b'.repeat(3 * 1024 * 1024)
        expect(computeSendWatchdogMs(hugeText)).toBe(SEND_WATCHDOG_MAX_MS)
    })
})
