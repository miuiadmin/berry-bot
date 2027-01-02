import type { ToolCallBlock } from '@/chat/types'
import { visibleBlockRole, type VisibleChatBlock } from '@/chat/toolGroups'

/**
 * Blocks that must not share an assistant-ui joined card with their neighbours.
 *
 * `joinExternalMessages` spreads each output's `metadata.custom` into the joined
 * card with later blocks overwriting earlier ones, so a standalone-rendered
 * special card (`cli-output`, `codex-review`) merged into an assistant run
 * replaces the whole card's `kind` and hides the reasoning/tools around it.
 * `convertConfig.joinStrategy: 'none'` only closes the chunk *after* an output,
 * so the block before the special card and the special card itself both need
 * it: the first closes the preceding run, the second starts a fresh run after.
 */
export function joinBoundaryBlockIds(blocks: readonly VisibleChatBlock[]): Set<string> {
    const ids = new Set<string>()
    for (let index = 0; index < blocks.length; index += 1) {
        const block = blocks[index]
        if (!block) continue
        const standalone = block.kind === 'codex-review'
            || (block.kind === 'cli-output' && block.source !== 'user')
        if (!standalone) continue
        ids.add(block.id)
        const previous = blocks[index - 1]
        if (previous && visibleBlockRole(previous) === 'assistant') ids.add(previous.id)
    }
    return ids
}

/** The reasoning text a Codex synthetic `CodexReasoning` tool call carries. */
export function codexReasoningText(block: ToolCallBlock): string {
    const readText = (value: unknown): string | null => {
        if (typeof value === 'string') return value
        if (Array.isArray(value)) {
            const parts = value.map(readText).filter((part): part is string => Boolean(part && part.trim()))
            return parts.length > 0 ? parts.join('\n') : null
        }
        if (!value || typeof value !== 'object') return null
        const record = value as Record<string, unknown>
        for (const key of ['content', 'text', 'output', 'message']) {
            const found = readText(record[key])
            if (found && found.trim()) return found
        }
        return null
    }
    const body = readText(block.tool.result)?.trim() ?? ''
    const input = block.tool.input
    const title = input && typeof input === 'object' && typeof (input as Record<string, unknown>).title === 'string'
        ? ((input as Record<string, unknown>).title as string).trim()
        : ''
    if (title && body && title !== body) return `${title}\n\n${body}`
    return body || title
}
