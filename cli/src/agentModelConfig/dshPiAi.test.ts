import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { parse as parseYaml } from 'yaml'
import { extractDshPiAiConfig } from './dshConfig'

/** The `llm-pi-ai` row of a dsh configuration as dsh prints it: seven routes over four protocols, written by another tool on that machine. */
const ROW = readFileSync(new URL('./__fixtures__/dsh-pi-ai-routes.yml', import.meta.url), 'utf8')
const CONFIG = (parseYaml(ROW) as Array<{ config: Record<string, unknown> }>)[0]!.config

describe('extractDshPiAiConfig', () => {
    it('takes the row as dsh prints it, every route of it', () => {
        const result = extractDshPiAiConfig(`# == @deepseek-ai/dsh-base\n- id: llm-deepseek\n  name: '@deepseek-ai/dsh-llm-deepseek-api-key'\n${ROW}# == @deepseek-ai/dsh-skill\n- id: skill-filesystem\n  config:\n    customSkillDirs:\n      - !!js process.getBuiltinModule('node:path').join(process.g, 'skills')\n`)
        expect(result).toEqual({ present: true, repeatable: true, config: CONFIG, providers: CONFIG.providers })
        expect(Object.keys(result.present && result.repeatable ? result.providers : {})).toEqual([
            'gwA', 'gwB', 'gwAGemini', 'vendor-c', 'local-proxy', 'gwAAnthropic', 'gwASecondKey',
        ])
    })

    it('says there are no routes without a row, with an empty configuration, or with the dormant form', () => {
        expect(extractDshPiAiConfig('- id: llm-deepseek\n  config: {}\n')).toEqual({ present: false })
        expect(extractDshPiAiConfig('- id: llm-pi-ai\n  config: null\n')).toEqual({ present: false })
        expect(extractDshPiAiConfig('- id: llm-pi-ai\n')).toEqual({ present: false })
        expect(extractDshPiAiConfig('- id: llm-pi-ai\n  config:\n    providers: {}\n')).toEqual({ present: false })
        expect(extractDshPiAiConfig('- id: llm-pi-ai\n  config:\n    providers:\n')).toEqual({ present: false })
    })

    it('refuses what it could not repeat as it is, and names the reason', () => {
        const refuse = (row: string) => {
            const result = extractDshPiAiConfig(row)
            expect(result.present).toBe(true)
            return result.present && !result.repeatable ? result.reason : `(${JSON.stringify(result)})`
        }
        expect(refuse('- id: llm-pi-ai\n  config:\n    providers:\n      r:\n        models:\n          - id: m1\n            contextWindow: !!js 1e6\n')).toMatch(/cannot be repeated/)
        expect(refuse('- id: llm-pi-ai\n  config:\n    providers:\n      a: &anchor\n        baseURL: https://a.example.com\n      b: *anchor\n')).toMatch(/anchor or alias/)
        expect(refuse('- id: llm-pi-ai\n  config:\n    providers:\n      r:\n        apiKey: sk-inline\n')).toMatch(/credential written into them \(providers\.r\.apiKey\)/)
        expect(refuse('- id: llm-pi-ai\n  config:\n    providers:\n      r:\n        models:\n          - id: m1\n            headers:\n              Authorization: Bearer sk-inline\n')).toMatch(/credential written into them \(providers\.r\.models\.headers\.Authorization\)/)
        expect(refuse('- id: llm-pi-ai\n  config:\n    providers:\n      r: https://r.example.com\n')).toMatch(/route r is not a mapping/)
        // A list names no route: there is nothing to repeat and nothing to lose.
        expect(extractDshPiAiConfig('- id: llm-pi-ai\n  config:\n    providers: []\n')).toEqual({ present: false })
        expect(refuse('- id: llm-pi-ai\n  config:\n    providers:\n      berry-abcdefgh:\n        baseURL: https://r.example.com\n')).toMatch(/name the hub gives its own routes/)
        expect(refuse('- id: llm-pi-ai\n  config: just a string\n')).toMatch(/not a mapping/)
    })

    it('does not mistake a field that only names a key, or a number under a secret-looking name, for a credential', () => {
        const result = extractDshPiAiConfig('- id: llm-pi-ai\n  config:\n    providers:\n      r:\n        apiKeyEnv: R_API_KEY\n        baseURL: https://r.example.com\n        maxTokens: 8192\n')
        expect(result.present && result.repeatable ? result.providers : null).toEqual({
            r: { apiKeyEnv: 'R_API_KEY', baseURL: 'https://r.example.com', maxTokens: 8192 },
        })
    })
})
