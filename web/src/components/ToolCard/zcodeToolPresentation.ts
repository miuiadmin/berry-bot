import { diffLines } from 'diff'
import { isObject } from '@berry/protocol'
import type { ToolGroupBlock, ToolGroupActionKind } from '@/chat/toolGroups'
import { getToolGroupActionKind } from '@/chat/toolGroups'
import type { ToolCallBlock } from '@/chat/types'
import { codexPatchFiles } from '@/components/ToolCard/codexPatch'
import { getInputStringAny } from '@/lib/toolInputUtils'

type Translator = (key: string, params?: Record<string, string | number>) => string

export type ToolChangeStats = {
    files: string[]
    added: number
    removed: number
}

function splitLines(text: string): string[] {
    if (text.length === 0) return []
    const lines = text.split('\n')
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    return lines
}

function countDiffParts(parts: ReturnType<typeof diffLines>, kind: 'added' | 'removed'): number {
    return parts.reduce((sum, part) => {
        if ((kind === 'added' && !part.added) || (kind === 'removed' && !part.removed)) return sum
        return sum + splitLines(part.value).length
    }, 0)
}

function diffCounts(oldText: string, newText: string): { added: number; removed: number } {
    const parts = diffLines(oldText, newText)
    return { added: countDiffParts(parts, 'added'), removed: countDiffParts(parts, 'removed') }
}

function uniquePaths(paths: readonly string[]): string[] {
    const seen = new Set<string>()
    const out: string[] = []
    for (const raw of paths) {
        const path = raw.trim()
        if (!path || seen.has(path)) continue
        seen.add(path)
        out.push(path)
    }
    return out
}

function patchPaths(patch: string): string[] {
    const out: string[] = []
    for (const line of patch.split(/\r?\n/)) {
        const fileMatch = /^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/.exec(line)
        if (fileMatch?.[1]) out.push(fileMatch[1].trim())
        const plusMatch = /^\+\+\+\s+(?:b\/)?(.+)$/.exec(line)
        if (plusMatch?.[1] && plusMatch[1] !== '/dev/null') out.push(plusMatch[1].trim())
    }
    return uniquePaths(out)
}

function patchLineCounts(patch: string): { added: number; removed: number } {
    let added = 0
    let removed = 0
    for (const line of patch.split(/\r?\n/)) {
        if (line.startsWith('+++') || line.startsWith('---')) continue
        if (line.startsWith('+')) added += 1
        else if (line.startsWith('-')) removed += 1
    }
    return { added, removed }
}

function primaryPath(block: ToolCallBlock): string | null {
    return getInputStringAny(block.tool.input, ['file_path', 'path', 'file', 'filePath', 'notebook_path'])
}

/** Changed files and line additions/deletions for one tool call (mutation tools only). */
export function toolChangeStats(block: ToolCallBlock): ToolChangeStats {
    if (getToolGroupActionKind(block) !== 'mutation') return { files: [], added: 0, removed: 0 }
    const input = block.tool.input
    const files: string[] = []
    let added = 0
    let removed = 0
    const path = primaryPath(block)
    if (path) files.push(path)

    if (isObject(input)) {
        if (typeof input.old_string === 'string' && typeof input.new_string === 'string') {
            const counts = diffCounts(input.old_string, input.new_string)
            added += counts.added
            removed += counts.removed
        }
        if (Array.isArray(input.edits)) {
            for (const edit of input.edits) {
                if (!isObject(edit)) continue
                if (typeof edit.old_string === 'string' && typeof edit.new_string === 'string') {
                    const counts = diffCounts(edit.old_string, edit.new_string)
                    added += counts.added
                    removed += counts.removed
                }
            }
        }
        const writeContent = typeof input.content === 'string'
            ? input.content
            : typeof input.text === 'string' ? input.text : null
        if (writeContent !== null && !('old_string' in input)) {
            added += splitLines(writeContent).length
        }
        const patch = typeof input.patch === 'string'
            ? input.patch
            : typeof input.input === 'string' ? input.input : null
        if (patch) {
            files.push(...patchPaths(patch))
            const counts = patchLineCounts(patch)
            added += counts.added
            removed += counts.removed
        }
    }

    for (const file of codexPatchFiles(input)) {
        files.push(file.path)
        if (file.diff) {
            const counts = patchLineCounts(file.diff)
            added += counts.added
            removed += counts.removed
        }
    }

    return { files: uniquePaths(files), added, removed }
}

export type FileChangeSummary = {
    files: number
    added: number
    removed: number
    paths: string[]
}

export function summarizeFileChanges(blocks: readonly { kind: string; tools?: readonly ToolCallBlock[] }[]): FileChangeSummary {
    const paths: string[] = []
    let added = 0
    let removed = 0
    const visit = (tool: ToolCallBlock) => {
        const stats = toolChangeStats(tool)
        paths.push(...stats.files)
        added += stats.added
        removed += stats.removed
    }
    for (const block of blocks) {
        if (block.kind === 'tool-call') {
            visit(block as ToolCallBlock)
        } else if (block.kind === 'tool-group') {
            for (const tool of block.tools ?? []) visit(tool)
        }
    }
    const unique = uniquePaths(paths)
    return { files: unique.length, added, removed, paths: unique }
}

function summaryKey(category: 'explore' | 'run' | 'change' | 'unresolved', count: number, completed: boolean): string {
    return `chat.summaryGroup.${category}.${completed ? 'completed.' : ''}${count === 1 ? 'one' : 'other'}`
}

/** ZCode-style group summary: past tense once closed, present tense while open-ended. */
export function formatZCodeGroupSummary(block: ToolGroupBlock, completed: boolean, t: Translator): string {
    let explore = 0
    let run = 0
    let other = 0
    let unresolved = 0
    const files: string[] = []
    for (const tool of block.tools) {
        const kind = getToolGroupActionKind(tool)
        if (kind === 'read' || kind === 'search' || kind === 'web') {
            explore += 1
        } else if (kind === 'command') {
            run += 1
        } else if (kind === 'mutation') {
            const stats = toolChangeStats(tool)
            if (stats.files.length === 0) unresolved += 1
            else files.push(...stats.files)
        } else {
            other += 1
        }
    }
    const unique = uniquePaths(files)
    const parts: string[] = []
    if (explore > 0) parts.push(t(summaryKey('explore', explore, completed), { count: explore }))
    if (run > 0) parts.push(t(summaryKey('run', run, completed), { count: run }))
    if (unique.length > 0) parts.push(t(summaryKey('change', unique.length, completed), { count: unique.length }))
    if (unresolved > 0) parts.push(t(summaryKey('unresolved', unresolved, completed), { count: unresolved }))
    if (other > 0) parts.push(t('toolGroup.summary.other', { n: other }))
    return parts.join(t('chat.summaryGroup.separator')) || t('chat.summaryGroup.reasoning')
}

/** The leading verb on one tool row: 已执行 / 已读取 / 已编辑 / 正在执行... */
export function zcodeToolActionLabel(block: ToolCallBlock, t: Translator): string {
    const kind: ToolGroupActionKind = getToolGroupActionKind(block)
    const state = block.tool.state
    const permission = block.tool.permission?.status
    if (state === 'pending' || permission === 'pending') return t('chat.toolCall.status.pending')
    if (permission === 'denied' || permission === 'canceled') {
        return t(permission === 'denied' ? 'chat.toolCall.status.denied' : 'chat.toolCall.status.stopped')
    }
    if (state === 'error') return t('chat.toolCall.status.failed')
    if (state === 'running') {
        switch (kind) {
            case 'read':
                return t('chat.toolCall.read.reading')
            case 'search':
                return t('chat.toolCall.search.searching')
            case 'mutation':
                return t('chat.toolCall.edit.editing')
            case 'command':
                return t('chat.toolCall.execute.running')
            case 'web':
                return t('chat.toolCall.webFetch.fetching')
            default:
                return t('chat.toolCall.status.running')
        }
    }
    switch (kind) {
        case 'read':
            return t('chat.toolCall.read.read')
        case 'search':
            return t('chat.toolCall.search.searched')
        case 'mutation':
            return t('chat.toolCall.edit.edited')
        case 'command':
            return t('chat.toolCall.execute.ran')
        case 'web':
            return t('chat.toolCall.status.completed')
        default:
            return t('chat.toolCall.status.completed')
    }
}
