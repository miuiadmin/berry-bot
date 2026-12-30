import { describe, expect, it } from 'vitest'
import { activityElapsedText, splitActivityByTerminal } from './sessionStatusView'

describe('sessionStatusView', () => {
    it('shows settled duration for terminal items instead of live elapsed time', () => {
        const item = { phase: 'terminal', startedAt: 1_000, settledAt: 61_000 }
        expect(activityElapsedText(item, 99_999_999)).toBe('1m')
        expect(activityElapsedText({ phase: 'terminal', startedAt: 1_000, settledAt: null }, 99_999_999)).toBeNull()
        expect(activityElapsedText({ phase: 'active', startedAt: 1_000, settledAt: null }, 61_000)).toBe('1m')
    })

    it('splits terminal history from live items', () => {
        const split = splitActivityByTerminal([
            { id: 'done', kind: 'subagent', phase: 'terminal' },
            { id: 'live', kind: 'subagent', phase: 'active' },
            { id: 'wait', kind: 'workflow', phase: 'waiting' }
        ])
        expect(split.live.map((item) => item.id)).toEqual(['live', 'wait'])
        expect(split.terminal.map((item) => item.id)).toEqual(['done'])
    })
})
