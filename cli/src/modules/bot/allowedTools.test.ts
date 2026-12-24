import { describe, expect, it } from 'vitest'
import {
    BOT_BERRY_CLI_ALLOWED_TOOLS,
    BOT_BERRY_PEER_TOOL_NAMES,
    botPeerMcpAllowedTools,
    withBotCliAllowedTools
} from './allowedTools'

describe('bot allowed tools', () => {
    it('is exactly the harmless berry-bot shell families — no job, no git, no ping-peer / spawn-peer', () => {
        expect([...BOT_BERRY_CLI_ALLOWED_TOOLS]).toEqual([
            'Bash(berry-bot --help)',
            'Bash(berry-bot -v)',
            'Bash(berry-bot --version)',
            'Bash(berry-bot item:*)',
            'Bash(berry-bot task:*)',
            'Bash(berry-bot inspect-peer:*)',
            'Bash(berry-bot peer-answer:*)'
        ])
        // Each of these can read a file, run a command, or deliver into another session.
        for (const banned of ['berry-bot job', 'git ', 'berry-bot ping-peer', 'berry-bot spawn-peer', 'berry-bot runner', 'berry-bot mcp']) {
            expect(BOT_BERRY_CLI_ALLOWED_TOOLS.some((rule) => rule.startsWith(`Bash(${banned}`))).toBe(false)
        }
        expect([...BOT_BERRY_PEER_TOOL_NAMES]).toEqual(['spawn_peer', 'ping_peer', 'inspect_peer'])
    })

    it('names the peer MCP tools only when the session registered them', () => {
        expect(botPeerMcpAllowedTools()).toEqual(['mcp__berry__spawn_peer', 'mcp__berry__ping_peer', 'mcp__berry__inspect_peer'])
        expect(botPeerMcpAllowedTools(['list_peers', 'ping_peer', 'session_job'])).toEqual(['mcp__berry__ping_peer'])
        expect(botPeerMcpAllowedTools([])).toEqual([])
    })

    it('appends the peer tools and the shell rules for a bot session and leaves an ordinary session unchanged', () => {
        const base = ['mcp__berry__list_peers', 'mcp__berry__session_job']
        const registered = ['list_peers', 'ping_peer', 'inspect_peer', 'spawn_peer', 'session_job']
        expect(withBotCliAllowedTools(base, true, { registeredToolNames: registered })).toEqual([
            ...base,
            'mcp__berry__spawn_peer',
            'mcp__berry__ping_peer',
            'mcp__berry__inspect_peer',
            ...BOT_BERRY_CLI_ALLOWED_TOOLS
        ])
        expect(withBotCliAllowedTools(base, false, { registeredToolNames: registered })).toEqual(base)
    })

    it('advertises no stale peer tool when the session has peer tools off', () => {
        const result = withBotCliAllowedTools(['mcp__berry__session_job'], true, { registeredToolNames: ['session_job'] })
        expect(result).toEqual(['mcp__berry__session_job', ...BOT_BERRY_CLI_ALLOWED_TOOLS])
        expect(result.filter((rule) => rule.startsWith('mcp__berry__'))).toEqual(['mcp__berry__session_job'])
    })

    it('returns a new array, de-duplicates and tolerates an empty base', () => {
        const base = ['Bash(berry-bot item:*)']
        const result = withBotCliAllowedTools(base, true)
        expect(result.filter((rule) => rule === 'Bash(berry-bot item:*)')).toHaveLength(1)
        expect(result).toHaveLength(BOT_BERRY_PEER_TOOL_NAMES.length + BOT_BERRY_CLI_ALLOWED_TOOLS.length)
        expect(base).toEqual(['Bash(berry-bot item:*)'])
        expect(withBotCliAllowedTools([], false)).toEqual([])
        expect(withBotCliAllowedTools([], true)).toHaveLength(BOT_BERRY_PEER_TOOL_NAMES.length + BOT_BERRY_CLI_ALLOWED_TOOLS.length)
    })
})
