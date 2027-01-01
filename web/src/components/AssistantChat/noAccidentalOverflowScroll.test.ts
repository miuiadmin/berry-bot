import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * CSS Overflow Level 3 §3.1 invariant:
 * Setting `overflow-x: hidden` on an element whose `overflow-y` is `visible`
 * forces the browser to compute `overflow-y: auto`, silently turning the
 * element into a vertical scroll container. On mobile Chrome/WebKit, even a
 * 1–4px subpixel overhang inside a message or tool card traps the touch pan
 * gesture on that tiny accidental scrollport instead of scrolling the chat
 * viewport. Always use `overflow-x-clip` on non-scrolling message/shell nodes.
 */
const NON_SCROLLING_CHAT_FILES = [
    'src/components/AssistantChat/messages/AssistantMessage.tsx',
    'src/components/AssistantChat/messages/ToolMessage.tsx',
    'src/components/AssistantChat/messages/UserMessage.tsx',
    'src/components/AssistantChat/PendingUserMessages.tsx',
    'src/components/AssistantChat/HappyThreadView.tsx',
    'src/components/SessionChatView.tsx',
    'src/components/SessionHeader.tsx',
    'src/components/StatusStack.tsx',
    'src/router.tsx',
    'src/workspace/SidePaneHost.tsx',
]

describe('no accidental overflow-x-hidden vertical scroll traps in chat thread', () => {
    for (const relPath of NON_SCROLLING_CHAT_FILES) {
        it(`${relPath} never uses overflow-x-hidden (use overflow-x-clip instead)`, () => {
            const content = readFileSync(resolve(process.cwd(), relPath), 'utf8')
            expect(content).not.toMatch(/\boverflow-x-hidden\b/)
        })
    }

    it('.zcode-collapse-inner uses overflow: clip rather than overflow: hidden', () => {
        const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')
        const match = css.match(/\.zcode-collapse-panel\s*>\s*\.zcode-collapse-inner\s*\{([^}]+)\}/)
        expect(match).not.toBeNull()
        expect(match![1]).toMatch(/overflow:\s*clip\s*;/)
        expect(match![1]).not.toMatch(/overflow:\s*hidden\s*;/)
    })
})
