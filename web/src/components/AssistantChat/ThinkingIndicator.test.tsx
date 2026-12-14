import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { selectLastMessageId } from './messages/MessageActions'
import { ThinkingIndicator } from './ThinkingIndicator'

describe('ThinkingIndicator', () => {
    it('is a blue breathing dot with one word beside it', () => {
        render(<ThinkingIndicator />)
        const indicator = screen.getByTestId('thinking-indicator')
        const dot = indicator.firstElementChild as HTMLElement
        expect(dot.className).toContain('bg-[#007AFF]')
        expect(dot.className).toContain('animate-pulse')
        expect(indicator.textContent).toMatch(/…$/)
    })

    it('keeps its word across re-renders, so a streaming reply does not reshuffle it', () => {
        const { rerender } = render(<ThinkingIndicator />)
        const first = screen.getByTestId('thinking-indicator').textContent
        rerender(<ThinkingIndicator />)
        expect(screen.getByTestId('thinking-indicator').textContent).toBe(first)
    })
})

describe('selectLastMessageId', () => {
    it('names the newest message, and nothing when there is none', () => {
        expect(selectLastMessageId({ message: { id: 'a' }, thread: { messages: [{ id: 'a' }, { id: 'b' }] } })).toBe('b')
        expect(selectLastMessageId({ message: { id: 'a' }, thread: { messages: [] } })).toBeNull()
        expect(selectLastMessageId({ message: { id: 'a' }, thread: null })).toBeNull()
    })
})
