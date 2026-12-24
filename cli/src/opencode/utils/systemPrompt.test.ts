import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureOpencodeConfig } from './opencodeConfig'
import { getOpencodeNativeToolInstruction, getTitleInstruction, TITLE_INSTRUCTION } from './systemPrompt'

describe('OpenCode local Berry Bot instructions', () => {
    let configDirectory: string | null = null

    afterEach(async () => {
        if (configDirectory) {
            await rm(configDirectory, { recursive: true, force: true })
            configDirectory = null
        }
    })

    it('writes the skill lookup instruction into the configured system prompt', async () => {
        configDirectory = await mkdtemp(join(tmpdir(), 'berry-bot-opencode-prompt-'))
        const { instructionsPath } = ensureOpencodeConfig(
            configDirectory,
            { command: 'berry-bot', args: ['mcp'] },
            getTitleInstruction({})
        )

        const instructions = await readFile(instructionsPath, 'utf8')
        expect(instructions).toContain('$name')
        expect(instructions).toContain('skill_lookup')
        expect(instructions).toContain('berry-bot job run')
        expect(instructions).toContain(TITLE_INSTRUCTION.trim())
    })
})

describe('OpenCode ACP title and peer instructions', () => {
    afterEach(() => {
        vi.unstubAllEnvs()
        vi.resetModules()
    })

    it.each([false, true])('keeps change_title available when peer tools are disabled=%s', async (disabled) => {
        vi.stubEnv('BERRY_DISABLE_PEER_TOOLS', disabled ? '1' : '')
        vi.resetModules()
        const { TITLE_INSTRUCTION, OPENCODE_NATIVE_TOOL_INSTRUCTION } = await import('./systemPrompt')

        // The local/headless path still carries the title steer in its prompt;
        // native ACP sessions discover change_title via MCP tool descriptions
        // (upstream #2416 moved per-tool guidance out of prompt layers).
        expect(TITLE_INSTRUCTION).toContain('berry_change_title')
        for (const prompt of [TITLE_INSTRUCTION, OPENCODE_NATIVE_TOOL_INSTRUCTION]) {
            expect(prompt).toContain('skill_lookup')
            if (disabled) {
                expect(prompt).not.toContain('berry_inspect_peer')
            } else {
                expect(prompt).toContain('berry_inspect_peer')
            }
        }
    })
})

describe('OpenCode media tool discovery', () => {
    it('keeps media delivery out of the local and ACP prompt injections', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'berry-bot-opencode-display-'))
        try {
            const { instructionsPath } = ensureOpencodeConfig(dir, { command: 'berry-bot', args: ['mcp'] }, getTitleInstruction({}))
            const localPrompt = await readFile(instructionsPath, 'utf8')
            const nativePrompt = getOpencodeNativeToolInstruction({})
            for (const prompt of [localPrompt, nativePrompt]) {
                expect(prompt).not.toContain('display_image')
                expect(prompt).not.toContain('display_video')
                expect(prompt).not.toContain('display_media')
                expect(prompt).toContain('skill_lookup')
            }
            // Title guidance stays in the local prompt; native ACP sessions
            // discover change_title through MCP tool descriptions (#2416).
            expect(localPrompt).toContain('berry_change_title')
        } finally {
            await rm(dir, { recursive: true, force: true })
        }
    })
})
