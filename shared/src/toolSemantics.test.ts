import { describe, expect, it } from 'bun:test'
import { TOOL_SEMANTICS_V1, decodeToolCatalog, projectToolCall } from './toolSemantics'

describe('tool semantics', () => {
    it('keeps call identity, projects only display metadata and has no ambiguous aliases', () => {
        const catalog = decodeToolCatalog(TOOL_SEMANTICS_V1)
        expect(catalog?.size).toBe(TOOL_SEMANTICS_V1.tools.reduce((n, r) => n + r.aliases.length + 1, 0))
        for (const [rawName, canonicalName, category] of [
            ['functions.exec_command', 'Bash', 'shell'], ['CodexBash', 'CodexBash', 'shell'],
            ['Read', 'Read', 'file-read'], ['read_file', 'Read', 'file-read'], ['apply_patch', 'CodexPatch', 'file-change'],
            ['list_directory', 'LS', 'search'], ['websearch', 'WebSearch', 'web'], ['subagent', 'Agent', 'agent']
        ]) {
            expect(projectToolCall(catalog, 'id', rawName)).toEqual({ callId: 'id', rawName, canonicalName, category })
        }
        for (const name of ['mcp__vendor__read', 'constructor', 'AskUserQuestion', 'future']) {
            expect(projectToolCall(catalog, 'id', name)).toBeNull()
        }
    })

    it('ignores bad versions, malformed rules and attempts to relabel unrelated calls', () => {
        const [bash] = TOOL_SEMANTICS_V1.tools
        for (const value of [null, {}, { version: '1', tools: [bash] }, { version: 2, tools: [bash] },
            { version: 1, tools: [null, 2, {}, { ...bash, category: 'file-read' }, { ...bash, aliases: ['Edit'] }] }]) {
            expect(decodeToolCatalog(value)).toBeNull()
        }
        const partial = decodeToolCatalog({ version: 1, tools: [bash, { canonicalName: 'Future' }] })
        expect(projectToolCall(partial, '1', 'Bash')?.category).toBe('shell')
        expect(projectToolCall(partial, '2', 'Read')).toBeNull()
    })
})
