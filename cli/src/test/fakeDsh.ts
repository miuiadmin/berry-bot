import { readFileSync } from 'node:fs'
import { parse, stringify } from 'yaml'
import type { RunDsh } from '@/agentModelConfig/dshConfig'

/**
 * A stand-in for the `dsh` CLI, for tests of the hub model overlay.
 *
 * `fakeDsh()` answers like `dsh <args> --dump-config` with the composition
 * rules measured against the real CLI on 2026-12-04: later `--patch` files
 * win, and a patch entry replaces the whole `config` of the plugin with the
 * same id. `DSH_BASE_DUMP` is the shape of a real dump on a machine: an entry
 * list with a comment line before each entry, and an unrelated plugin holding
 * a JS expression.
 */
export const DSH_BASE_DUMP = `# == @deepseek-ai/dsh-base
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: deepseek-official
    model: glm-5.3
# == @deepseek-ai/dsh-base, patched by /home/me/.dsh/profiles/acp/cordis.patch.yml
- id: llm-deepseek
  name: '@deepseek-ai/dsh-llm-deepseek-api-key'
  config:
    models:
      - id: glm-5.4
        name: GLM-5.4
        description: main
        contextWindow: 1000000
        maxTokens: 131072
      - id: glm-5.3
        name: GLM-5.3
        contextWindow: 1000000
        maxTokens: 131072
# == @deepseek-ai/dsh-skill
- id: skill-filesystem
  name: '@deepseek-ai/dsh-skill-filesystem'
  config:
    customSkillDirs:
      - !!js process.getBuiltinModule('node:path').join(process.g, 'skills')
# == @deepseek-ai/dsh-acp-app, patched by /home/me/.dsh/profiles/acp/cordis.patch.yml
- id: acp
  name: '@deepseek-ai/dsh-acp'
  inject:
    - acpAppStartup
  config:
    provider: deepseek-official
    model: glm-5.3
`

export type FakeDshEntry = { id: string; config?: Record<string, unknown> }

export type FakeDshOptions = {
    baseDump?: string
    /** Compose as if dsh ignored patches for this plugin id (a candidate that "does not take"). */
    ignorePatchFor?: string
    /** Make every call fail with this on stderr and exit code 127. */
    fail?: string
}

export type FakeDsh = RunDsh & { calls: string[][] }

export function fakeDsh(options: FakeDshOptions = {}): FakeDsh {
    const calls: string[][] = []
    const run: RunDsh = async (_command, args) => {
        calls.push(args)
        if (options.fail) return { code: 127, stdout: '', stderr: options.fail }
        if (args[args.length - 1] !== '--dump-config') return { code: 2, stdout: '', stderr: 'unexpected arguments' }
        const patches: string[] = []
        for (let i = 0; i < args.length; i += 1) {
            if (args[i] === '--patch') patches.push(args[i + 1])
        }
        const entries = parse(options.baseDump ?? DSH_BASE_DUMP) as FakeDshEntry[]
        for (const patchPath of patches) {
            for (const entry of parse(readFileSync(patchPath, 'utf8')) as FakeDshEntry[]) {
                if (options.ignorePatchFor === entry.id) continue
                const index = entries.findIndex((existing) => existing.id === entry.id)
                if (index >= 0) entries[index] = { ...entries[index], ...entry }
                else entries.push(entry)
            }
        }
        return { code: 0, stdout: stringify(entries), stderr: '' }
    }
    return Object.assign(run, { calls })
}
