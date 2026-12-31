import { describe, expect, it } from 'vitest'
import type { ToolCallBlock } from '@/chat/types'
import type { ToolGroupBlock } from '@/chat/toolGroups'
import { formatZCodeGroupSummary, summarizeFileChanges, toolChangeStats, zcodeToolActionLabel } from './zcodeToolPresentation'

const t = (key: string, params?: Record<string, string | number>) => {
    const map: Record<string, string> = {
        'chat.summaryGroup.explore.completed.other': 'Explored {count} items',
        'chat.summaryGroup.explore.completed.one': 'Explored {count} item',
        'chat.summaryGroup.run.completed.other': 'Ran {count} commands',
        'chat.summaryGroup.run.completed.one': 'Ran {count} command',
        'chat.summaryGroup.change.completed.other': 'Changed {count} files',
        'chat.summaryGroup.change.completed.one': 'Changed {count} file',
        'chat.summaryGroup.separator': ', ',
        'chat.summaryGroup.reasoning': 'Reasoning',
        'chat.toolCall.read.read': 'Read',
        'chat.toolCall.execute.ran': 'Ran',
        'chat.toolCall.edit.edited': 'Edited',
        'chat.toolCall.status.completed': 'Completed',
        'toolGroup.summary.other': '{n} tools',
    }
    let out = map[key] ?? key
    for (const [k, v] of Object.entries(params ?? {})) out = out.replace(`{${k}}`, String(v))
    return out
}

function tool(id: string, name: string, input: Record<string, unknown>, state: ToolCallBlock['tool']['state'] = 'completed'): ToolCallBlock {
    return {
        kind: 'tool-call', id, localId: null, createdAt: 1,
        tool: {
            id, name, state, input, createdAt: 1, startedAt: 1, completedAt: 2,
            execStartedAt: null, execCompletedAt: null, description: null, result: null, permission: undefined,
        },
        children: [],
    }
}

function group(tools: ToolCallBlock[]): ToolGroupBlock {
    return {
        kind: 'tool-group', id: 'g', createdAt: 1, invokedAt: null,
        firstToolId: tools[0]!.id, lastToolId: tools[1]!.id, tools, defaultOpen: false,
        historyState: 'complete', needsOlderHistory: false,
        summary: {
            totalTools: tools.length,
            countsByKind: { read: 2, search: 0, command: 1, mutation: 1, web: 0, other: 0 },
            fileTargets: [], commandTargets: [], searchTargets: [], urlTargets: [], otherTargets: [],
            errorCount: 0, runningCount: 0, pendingCount: 0,
        },
    }
}

describe('zcodeToolPresentation', () => {
    it('formats ZCode-style past-tense group summaries', () => {
        const tools = [
            tool('r1', 'Read', { file_path: 'src/a.ts' }),
            tool('r2', 'Read', { file_path: 'src/b.ts' }),
            tool('b1', 'Bash', { command: 'bun test' }),
            tool('e1', 'Edit', { file_path: 'src/c.ts', old_string: 'a\nb', new_string: 'a\nc\nd' }),
        ]
        expect(formatZCodeGroupSummary(group(tools), true, t)).toBe('Explored 2 items, Ran 1 command, Changed 1 file')
    })

    it('labels rows by kind and state', () => {
        expect(zcodeToolActionLabel(tool('r', 'Read', { file_path: 'a' }), t)).toBe('Read')
        expect(zcodeToolActionLabel(tool('b', 'Bash', { command: 'ls' }), t)).toBe('Ran')
        expect(zcodeToolActionLabel(tool('e', 'Edit', { file_path: 'a', old_string: 'a', new_string: 'b' }), t)).toBe('Edited')
        expect(zcodeToolActionLabel(tool('b2', 'Bash', { command: 'ls' }, 'running'), t)).toBe('chat.toolCall.execute.running')
    })

    it('counts per-file diff lines across edit/write/patch tools', () => {
        const edit = tool('e', 'Edit', { file_path: 'a.ts', old_string: 'one\ntwo', new_string: 'one\nthree\nfour' })
        expect(toolChangeStats(edit)).toEqual({ files: ['a.ts'], added: 2, removed: 1, entries: [{ path: 'a.ts', added: 2, removed: 1 }] })
        const write = tool('w', 'Write', { file_path: 'b.ts', content: 'x\ny' })
        expect(toolChangeStats(write)).toEqual({ files: ['b.ts'], added: 2, removed: 0, entries: [{ path: 'b.ts', added: 2, removed: 0 }] })
        const summary = summarizeFileChanges([edit, write, tool('r', 'Read', { file_path: 'c.ts' })])
        expect(summary).toEqual({ files: 2, added: 4, removed: 1, paths: ['a.ts', 'b.ts'], entries: [{ path: 'a.ts', added: 2, removed: 1 }, { path: 'b.ts', added: 2, removed: 0 }] })
    })
})
