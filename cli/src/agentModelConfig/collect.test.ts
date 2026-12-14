import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { parse as parseYaml } from 'yaml'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CollectModelSetupResponseSchema, CollectModelSetupV2ResponseSchema, CollectModelSetupV3ResponseSchema, type CollectModelSetupRequest } from '@berry/protocol/modelCatalog'
import { configuration } from '@/configuration'
import { DSH_BASE_DUMP, fakeDsh } from '@/test/fakeDsh'
import { heldKeysOf } from '@/modelRelay/machineKeys'
import { DSH_DEFAULT_BASE_URL, DshUnavailableError, type RunDsh } from './dshConfig'
import { claudeKeyOnThisMachine, collectModelSetup, keylessAnswerOf, readMachineSetup, type CollectModelSetupDeps } from './collect'

/** The `llm-pi-ai` row of a dsh configuration as dsh prints it: seven routes over four protocols, written by another tool on that machine. */
const PIAI_ROW = readFileSync(new URL('./__fixtures__/dsh-pi-ai-routes.yml', import.meta.url), 'utf8')
const PIAI_PROVIDERS = (parseYaml(PIAI_ROW) as Array<{ config: { providers: Record<string, Record<string, unknown>> } }>)[0]!.config.providers
const PIAI_ROUTE_IDS = Object.keys(PIAI_PROVIDERS)

/** dsh's print, returned as it is (the shared fake re-serialises, which would drop YAML tags). */
const rawDsh = (stdout: string): RunDsh => async () => ({ code: 0, stdout, stderr: '' })

/** The answer of a hub of the previous build (no `shape`): keys simply absent. Checked against its schema, which also tells the two shapes apart. */
async function collectV1(request: CollectModelSetupRequest | undefined, deps: CollectModelSetupDeps) {
    return CollectModelSetupResponseSchema.parse(await collectModelSetup(request, deps))
}
/** The answer of a hub of this build (`shape: 2`): `hasKey` instead of every key. */
async function collectV2(request: CollectModelSetupRequest | undefined, deps: CollectModelSetupDeps) {
    return CollectModelSetupV2ResponseSchema.parse(await collectModelSetup({ ...(request ?? {}), shape: 2 }, deps))
}

/** Every value on this page that is a key: none of them may be in an answer, whichever shape. */
const FAKE_KEYS = ['sk-settings-auth-token', 'sk-settings-api-key', 'sk-env-token', 'sk-env-api-key', 'sk-dsh-env-key', 'sk-env-key', 'sk-from-cred-file', 'sk-fixed-route-key', 'key-a-from-env', 'key-a-second-from-env', 'key-b-from-the-file', 'key-local-from-the-file']

describe('collectModelSetup', () => {
    const dirs: string[] = []

    function createTempDir(): string {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-collect-test-'))
        dirs.push(dir)
        return dir
    }

    afterEach(() => {
        while (dirs.length > 0) {
            rmSync(dirs.pop()!, { recursive: true, force: true })
        }
    })

    it('refuses default real paths under vitest when not injected', async () => {
        await expect(collectModelSetup({ agents: ['claude'] })).rejects.toThrow(/explicit claudeSettingsPath/i)
        await expect(collectModelSetup({ agents: ['dsh'] })).rejects.toThrow(/injected runDsh/i)
        await expect(collectModelSetup({ agents: ['dsh'] }, { runDsh: fakeDsh() })).rejects.toThrow(/explicit dshHome/i)
        await expect(claudeKeyOnThisMachine()).rejects.toThrow(/explicit claudeSettingsPath/i)
    })

    it('refuses a request that is not one, without echoing it', async () => {
        await expect(collectModelSetup({ agents: ['claude'], shape: 4 }, { claudeSettingsPath: '/nonexistent/settings.json', env: {} })).rejects.toThrow('Invalid collect-model-setup request')
        await expect(collectModelSetup({ agents: ['nope'] })).rejects.toThrow('Invalid collect-model-setup request')
        await expect(collectModelSetup({ agents: ['claude'], claudeKey: 'sk-never-echoed' })).rejects.toThrow(/^Invalid collect-model-setup request$/)
    })

    it('collects Claude settings with settings > env precedence, seats, and listed models; the key stays on the machine and only the fact of it is reported', async () => {
        const dir = createTempDir()
        const settingsPath = join(dir, 'settings.json')
        writeFileSync(settingsPath, JSON.stringify({
            env: {
                ANTHROPIC_BASE_URL: 'https://settings-gw.example.com',
                ANTHROPIC_AUTH_TOKEN: 'sk-settings-auth-token',
                ANTHROPIC_API_KEY: 'sk-settings-api-key',
                ANTHROPIC_MODEL: 'glm-5.4[1m]',
                ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-5.3-flash[1m]',
            },
        }), { mode: 0o600 })
        const deps: CollectModelSetupDeps = {
            claudeSettingsPath: settingsPath,
            env: {
                ANTHROPIC_BASE_URL: 'https://env-gw.example.com',
                ANTHROPIC_AUTH_TOKEN: 'sk-env-token',
                ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.4[1m]',
            },
            listClaudeModels: async () => ({
                success: true,
                availableModels: [{ value: 'default', displayName: 'Default' }, { value: 'opus', displayName: 'Opus' }],
            }),
        }

        // What the machine uses, keys included, for its own use.
        const setup = await readMachineSetup(deps, { agents: ['claude'] })
        expect(setup.dsh).toBeUndefined()
        expect(setup.claude).toEqual({
            status: 'managed',
            baseUrl: 'https://settings-gw.example.com',
            authEnvName: 'ANTHROPIC_AUTH_TOKEN',
            key: 'sk-settings-auth-token',
            seats: {
                ANTHROPIC_MODEL: 'glm-5.4[1m]',
                ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-5.3-flash[1m]',
                ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.4[1m]',
            },
            models: [
                { value: 'default', displayName: 'Default' },
                { value: 'opus', displayName: 'Opus' },
            ],
        })

        // A hub of the previous build: the same picture, with no key in it.
        const answer = await collectV1({ agents: ['claude'] }, deps)
        expect(answer.dsh).toBeUndefined()
        expect(answer.claude).toEqual({
            status: 'managed',
            baseUrl: 'https://settings-gw.example.com',
            authEnvName: 'ANTHROPIC_AUTH_TOKEN',
            seats: {
                ANTHROPIC_MODEL: 'glm-5.4[1m]',
                ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-5.3-flash[1m]',
                ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.4[1m]',
            },
            models: [
                { value: 'default', displayName: 'Default' },
                { value: 'opus', displayName: 'Opus' },
            ],
        })
        expect(JSON.stringify(answer)).not.toContain('sk-settings-auth-token')
        expect(JSON.stringify(answer)).not.toContain('sk-settings-api-key')
        expect(JSON.stringify(answer)).not.toContain('sk-env-token')

        // A hub of this build: told whether there is a key.
        const current = await collectV2({ agents: ['claude'] }, deps)
        expect(current.claude).toEqual({ ...answer.claude!, hasKey: true })
    })

    it('falls back to env ANTHROPIC_API_KEY when settings.json is absent, and gives Claude Code\'s key on this machine to nobody but this machine', async () => {
        const dir = createTempDir()
        const settingsPath = join(dir, 'missing-settings.json')
        const deps: CollectModelSetupDeps = {
            claudeSettingsPath: settingsPath,
            env: {
                ANTHROPIC_BASE_URL: 'https://env-gw.example.com',
                ANTHROPIC_API_KEY: 'sk-env-api-key',
            },
        }

        expect(await collectV1({ agents: ['claude'] }, deps)).toEqual({
            claude: { status: 'managed', baseUrl: 'https://env-gw.example.com', authEnvName: 'ANTHROPIC_API_KEY', seats: {} },
        })
        expect((await collectV2({ agents: ['claude'] }, deps)).claude).toEqual({ status: 'managed', baseUrl: 'https://env-gw.example.com', authEnvName: 'ANTHROPIC_API_KEY', hasKey: true, seats: {} })

        const listClaudeModels = vi.fn(async () => ({ success: true, availableModels: [{ value: 'm' }] }))
        expect(await claudeKeyOnThisMachine({ ...deps, listClaudeModels })).toEqual({
            baseUrl: 'https://env-gw.example.com',
            authEnvName: 'ANTHROPIC_API_KEY',
            value: 'sk-env-api-key',
        })
        // A key question lists no models.
        expect(listClaudeModels).not.toHaveBeenCalled()
    })

    it('reports Claude unconfigured only when nothing is set up; a set-up machine without a readable key is legacy', async () => {
        const dir = createTempDir()
        const emptyPath = join(dir, 'missing-settings.json')

        const unconfigured = await collectV1({ agents: ['claude'] }, { claudeSettingsPath: emptyPath, env: {} })
        expect(unconfigured.claude).toEqual({ status: 'unconfigured', seats: {} })
        expect((await collectV2({ agents: ['claude'] }, { claudeSettingsPath: emptyPath, env: {} })).claude).toEqual({ status: 'unconfigured', seats: {}, hasKey: false })

        const urlOnly = await collectV1({ agents: ['claude'] }, { claudeSettingsPath: emptyPath, env: { ANTHROPIC_BASE_URL: 'https://gw.example.com' } })
        expect(urlOnly.claude?.status).toBe('legacy')
        expect(urlOnly.claude?.note).toMatch(/base URL/i)

        const oauth = await collectV1({ agents: ['claude'] }, { claudeSettingsPath: emptyPath, env: { CLAUDE_CODE_OAUTH_TOKEN: 'oauth-tok-fake' } })
        expect(oauth.claude?.status).toBe('legacy')
        expect(oauth.claude?.note).toMatch(/OAuth/i)

        // A settings file of its own (permissions only), no key anywhere: set up, so legacy.
        const settingsOnlyPath = join(dir, 'settings-only.json')
        writeFileSync(settingsOnlyPath, JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }), { mode: 0o600 })
        const settingsOnly = await collectV1({ agents: ['claude'] }, { claudeSettingsPath: settingsOnlyPath, env: {} })
        expect(settingsOnly.claude?.status).toBe('legacy')
        expect(settingsOnly.claude?.note).toMatch(/own settings/i)

        // apiKeyHelper: the key is produced by a helper the runner cannot read.
        const helperPath = join(dir, 'helper-settings.json')
        writeFileSync(helperPath, JSON.stringify({ apiKeyHelper: '/usr/local/bin/my-key-helper' }), { mode: 0o600 })
        const helper = await collectV1({ agents: ['claude'] }, { claudeSettingsPath: helperPath, env: {} })
        expect(helper.claude?.status).toBe('legacy')
        expect(helper.claude?.note).toMatch(/apiKeyHelper/i)

        // An OAuth credential file next to settings (Linux/Windows Claude Code).
        const credDir = join(dir, 'with-cred')
        mkdirSync(credDir)
        const credSettingsPath = join(credDir, 'settings.json')
        writeFileSync(credSettingsPath, '{}', { mode: 0o600 })
        writeFileSync(join(credDir, '.credentials.json'), '{}', { mode: 0o600 })
        const withCred = await collectV1({ agents: ['claude'] }, { claudeSettingsPath: credSettingsPath, env: {} })
        expect(withCred.claude?.status).toBe('legacy')
        expect(withCred.claude?.note).toMatch(/login/i)

        // CLAUDE_CONFIG_DIR/.claude.json (set-up state file) with no settings at all.
        const configDir = join(dir, 'config-dir')
        mkdirSync(configDir)
        writeFileSync(join(configDir, '.claude.json'), '{"hasCompletedOnboarding": true}', { mode: 0o600 })
        const stateOnly = await collectV1({ agents: ['claude'] }, { claudeSettingsPath: join(configDir, 'settings.json'), env: { CLAUDE_CONFIG_DIR: configDir } })
        expect(stateOnly.claude?.status).toBe('legacy')
        expect(stateOnly.claude?.note).toMatch(/set up/i)

        // None of these is a machine that holds a key Claude Code could be started with.
        for (const deps of [
            { claudeSettingsPath: emptyPath, env: {} },
            { claudeSettingsPath: emptyPath, env: { ANTHROPIC_BASE_URL: 'https://gw.example.com' } },
            { claudeSettingsPath: settingsOnlyPath, env: {} },
            { claudeSettingsPath: helperPath, env: {} },
        ] satisfies CollectModelSetupDeps[]) {
            expect(await claudeKeyOnThisMachine(deps)).toBeNull()
        }
    })

    it('omits Claude models when listClaudeModels times out, and does not ask at all when told not to', async () => {
        const dir = createTempDir()
        const settingsPath = join(dir, 'settings.json')
        const deps: CollectModelSetupDeps = {
            claudeSettingsPath: settingsPath,
            env: { ANTHROPIC_BASE_URL: 'https://gw.example.com', ANTHROPIC_API_KEY: 'sk-fake' },
            listClaudeModels: () => new Promise(() => {}),
            claudeModelsTimeoutMs: 25,
        }

        const result = await collectV1({ agents: ['claude'] }, deps)
        expect(result.claude?.status).toBe('managed')
        expect(result.claude?.models).toBeUndefined()

        const listClaudeModels = vi.fn(async () => ({ success: true, availableModels: [{ value: 'm' }] }))
        expect((await readMachineSetup({ ...deps, listClaudeModels }, { agents: ['claude'], listModels: false })).claude?.models).toBeUndefined()
        expect(listClaudeModels).not.toHaveBeenCalled()
        // Models are listed unless told otherwise.
        expect((await readMachineSetup({ ...deps, listClaudeModels }, { agents: ['claude'] })).claude?.models).toEqual([{ value: 'm' }])
    })

    it('never leaks secret content when Claude settings.json is malformed', async () => {
        const dir = createTempDir()
        const settingsPath = join(dir, 'settings.json')
        const secret = 'sk-super-secret-corrupt-json-999'
        writeFileSync(settingsPath, `{ "env": { "ANTHROPIC_AUTH_TOKEN": "${secret}" `, { mode: 0o600 })

        let thrown: unknown
        try {
            await collectModelSetup({ agents: ['claude'] }, { claudeSettingsPath: settingsPath, env: {} })
        } catch (error) {
            thrown = error
        }
        expect(thrown).toBeInstanceOf(Error)
        expect((thrown as Error).message).toBe('Could not read Claude settings')
        expect((thrown as Error).message).not.toContain(secret)
    })

    it('collects DSH setup with one --dump-config call, envWithoutSecrets, and default base URL; the key and the name of its variable stay on the machine', async () => {
        const dir = createTempDir()
        const dshHome = join(dir, 'dsh')
        const seenEnvs: NodeJS.ProcessEnv[] = []
        const baseFake = fakeDsh()
        const runDsh: RunDsh = async (command, args, env) => {
            seenEnvs.push(env)
            return await baseFake(command, args, env)
        }
        const deps: CollectModelSetupDeps = {
            dshHome,
            runDsh,
            env: {
                DEEPSEEK_API_KEY: 'sk-dsh-env-key',
                HOME: dir,
            },
        }

        // What the machine uses, the key in memory.
        const setup = await readMachineSetup(deps, { agents: ['dsh'] })
        expect(setup.claude).toBeUndefined()
        expect(setup.dsh).toEqual({
            status: 'managed',
            baseUrl: DSH_DEFAULT_BASE_URL,
            apiKeyEnv: 'DEEPSEEK_API_KEY',
            key: 'sk-dsh-env-key',
            defaultModelId: 'glm-5.3',
            models: [
                { id: 'glm-5.4', name: 'GLM-5.4', description: 'main', contextWindow: 1000000, maxTokens: 131072 },
                { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000, maxTokens: 131072 },
            ],
            // What dsh composes for the machine's own route, for the hub to repeat when it adds models there.
            ownLlmConfig: {
                models: [
                    { id: 'glm-5.4', name: 'GLM-5.4', description: 'main', contextWindow: 1000000, maxTokens: 131072 },
                    { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000, maxTokens: 131072 },
                ],
                baseURL: DSH_DEFAULT_BASE_URL,
            },
            routes: [],
        })

        const older = await collectV1({ agents: ['dsh'] }, deps)
        // One call per reading (the machine's own composition): one for the key store's, one for the hub's.
        expect(baseFake.calls).toHaveLength(2)
        expect(seenEnvs).toHaveLength(2)
        for (const env of seenEnvs) expect(env).not.toHaveProperty('DEEPSEEK_API_KEY')
        expect(older.dsh).toEqual({
            status: 'managed',
            baseUrl: DSH_DEFAULT_BASE_URL,
            // A hub of the previous build expects a key here; it gets none, and so leaves this machine's sessions alone.
            apiKey: null,
            defaultModelId: 'glm-5.3',
            models: [
                { id: 'glm-5.4', name: 'GLM-5.4', description: 'main', contextWindow: 1000000, maxTokens: 131072 },
                { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000, maxTokens: 131072 },
            ],
            ownLlmConfig: {
                models: [
                    { id: 'glm-5.4', name: 'GLM-5.4', description: 'main', contextWindow: 1000000, maxTokens: 131072 },
                    { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000, maxTokens: 131072 },
                ],
                baseURL: DSH_DEFAULT_BASE_URL,
            },
        })

        const current = await collectV2({ agents: ['dsh'] }, deps)
        const { apiKey: _noKey, ...withoutKey } = older.dsh!
        expect(current.dsh).toEqual({ ...withoutKey, hasKey: true, routes: [] })
        const text = JSON.stringify(current)
        for (const key of FAKE_KEYS) expect(text).not.toContain(key)
        expect(text).not.toContain('DEEPSEEK_API_KEY')
        expect(text).not.toContain('apiKeyEnv')
    })

    it('reports the own-route configuration dsh runs on today, the older machine overlay included, and never a secret', async () => {
        const dir = createTempDir()
        const dump = [
            '# dump',
            '- id: llm-deepseek',
            '  config:',
            '    baseURL: https://gw.example.com',
            '    apiKeyEnv: DEEPSEEK_API_KEY',
            '    maxTokens: 256000',
            '    models:',
            '      - id: m1',
            '- id: acp',
            '  config:',
            '    provider: deepseek-official',
            '    model: m1',
            '',
        ].join('\n')
        const result = await collectV1({ agents: ['dsh'] }, { dshHome: dir, runDsh: async () => ({ code: 0, stdout: dump, stderr: '' }), env: { DEEPSEEK_API_KEY: 'sk-env-key' } })
        expect(result.dsh?.status).toBe('managed')
        // A field that names a key variable is a reference and stays; nothing that could hold a key is in the report.
        expect(result.dsh?.ownLlmConfig).toEqual({
            baseURL: 'https://gw.example.com',
            apiKeyEnv: 'DEEPSEEK_API_KEY',
            maxTokens: 256000,
            models: [{ id: 'm1' }],
        })
        expect(JSON.stringify(result.dsh?.ownLlmConfig)).not.toContain('sk-env-key')
    })

    it('leaves DSH alone when its own-route configuration holds something the hub could not repeat', async () => {
        const dir = createTempDir()
        const dump = [
            '- id: llm-deepseek',
            '  config:',
            '    maxTokens: !!js process.env.X',
            '    models:',
            '      - id: m1',
            '- id: acp',
            '  config:',
            '    provider: deepseek-official',
            '    model: m1',
            '',
        ].join('\n')
        const result = await collectV1({ agents: ['dsh'] }, { dshHome: dir, runDsh: async () => ({ code: 0, stdout: dump, stderr: '' }), env: { DEEPSEEK_API_KEY: 'sk-env-key' } })
        // dsh itself refuses the expression in the collect pass (it is reported as not repeatable), so the machine stays its own.
        expect(result.dsh?.status).toBe('legacy')
        expect(result.dsh?.ownLlmConfig).toBeUndefined()
        expect(result.dsh?.note).toMatch(/cannot repeat|inline/)
    })

    it('on a machine whose own dsh routes another tool wrote, a fixed route whose configuration holds a credential written into it is not repeated: its routes are still listed, and nothing is said about that route', async () => {
        const dir = createTempDir()
        const dump = [
            '- id: llm-deepseek',
            '  config:',
            '    maxTokens: !!js process.env.X',
            '    models:',
            '      - id: m1',
            '- id: acp',
            '  config:',
            '    provider: deepseek-official',
            '    model: m1',
            '',
        ].join('\n')
        const deps = { dshHome: dir, runDsh: fakeDsh({ baseDump: `${dump}\n${PIAI_ROW}` }), env: { DEEPSEEK_API_KEY: 'sk-env-key', GW_A_DSH_KEY: 'key-a-from-env' } }
        const setup = await readMachineSetup(deps, { agents: ['dsh'] })
        expect(setup.dsh?.status).toBe('routes')
        expect(setup.dsh?.ownLlmConfig).toBeUndefined()
        expect(setup.dsh?.routes.map((route) => route.routeId)).toEqual(PIAI_ROUTE_IDS)
        // The hub is told as much: it then puts nothing under the fixed route, which stays the machine's own.
        const result = await collectV2({ agents: ['dsh'] }, deps)
        expect(result.dsh).toMatchObject({ status: 'routes', hasKey: true, baseUrl: DSH_DEFAULT_BASE_URL })
        expect(result.dsh?.ownLlmConfig).toBeUndefined()
        expect(result.dsh?.routes?.map((route) => route.routeId)).toEqual(PIAI_ROUTE_IDS)
    })

    it('reads DSH key from 0600 .credentials.yaml and refuses world-readable .credentials.yaml', async () => {
        const dir = createTempDir()
        const credPath = join(dir, '.credentials.yaml')
        writeFileSync(credPath, 'refs:\n  DEEPSEEK_API_KEY: sk-from-cred-file\n', { mode: 0o600 })
        chmodSync(credPath, 0o600)
        const deps = { dshHome: dir, runDsh: fakeDsh(), env: { DEEPSEEK_BASE_URL: 'https://dsh-env.example.com' } }

        const okSetup = await readMachineSetup(deps, { agents: ['dsh'] })
        expect(okSetup.dsh).toMatchObject({ status: 'managed', baseUrl: 'https://dsh-env.example.com', key: 'sk-from-cred-file' })
        const okResult = await collectV2({ agents: ['dsh'] }, deps)
        expect(okResult.dsh).toMatchObject({ status: 'managed', baseUrl: 'https://dsh-env.example.com', hasKey: true })
        expect(JSON.stringify(okResult)).not.toContain('sk-from-cred-file')

        // Broaden permissions -> the key is not read, but the machine's dsh is
        // set up, so it is legacy (never unconfigured, which would let the hub
        // pick a gateway for its new sessions).
        chmodSync(credPath, 0o644)
        const refusedResult = await collectV2({ agents: ['dsh'] }, deps)
        expect(refusedResult.dsh).toMatchObject({ status: 'legacy', hasKey: false })
        expect(refusedResult.dsh?.note).toMatch(/not owner-only/i)
        expect(refusedResult.dsh?.note).not.toContain('sk-from-cred-file')
        expect((await collectV1({ agents: ['dsh'] }, deps)).dsh?.apiKey).toBeNull()
    })

    it('reads the key dsh really uses: a value stored in the credentials file comes before the environment\'s, as dsh resolves it — for the fixed route and for a route of the machine\'s own', async () => {
        const dir = createTempDir()
        const dshHome = join(dir, 'dsh')
        const credPath = join(dshHome, '.credentials.yaml')
        mkdirSync(dshHome, { recursive: true })
        writeFileSync(credPath, ['version: 1', 'refs:', '  DEEPSEEK_API_KEY: sk-stored-in-the-file', '  GW_A_DSH_KEY: key-a-stored', ''].join('\n'), { mode: 0o600 })

        // The fixed route: both places hold a key. The stored one is the one dsh sends.
        const fixed = await readMachineSetup({ dshHome, runDsh: fakeDsh(), env: { DEEPSEEK_API_KEY: 'sk-from-the-environment' } }, { agents: ['dsh'] })
        expect(fixed.dsh).toMatchObject({ status: 'managed', key: 'sk-stored-in-the-file' })
        // A route of the machine's own: the same. Where the file stores nothing, the environment still counts.
        const routed = await readMachineSetup(
            { dshHome, runDsh: fakeDsh({ baseDump: `${DSH_BASE_DUMP}\n${PIAI_ROW}` }), env: { DEEPSEEK_API_KEY: 'sk-from-the-environment', GW_A_DSH_KEY: 'key-a-from-env', GW_B_API_KEY: 'key-b-from-env' } },
            { agents: ['dsh'] }
        )
        const keyOf = (routeId: string) => routed.dsh?.routes.find((route) => route.routeId === routeId)?.key
        expect([keyOf('gwA'), keyOf('gwB'), keyOf('gwAAnthropic'), routed.dsh?.key]).toEqual(['key-a-stored', 'key-b-from-env', 'key-a-stored', 'sk-stored-in-the-file'])

        // A credentials file this runner may not read: dsh still takes its values, so the environment's is not
        // reported as the one in use — for the fixed route the machine is then left to itself.
        chmodSync(credPath, 0o644)
        const unreadable = await readMachineSetup({ dshHome, runDsh: fakeDsh(), env: { DEEPSEEK_API_KEY: 'sk-from-the-environment' } }, { agents: ['dsh'] })
        expect(unreadable.dsh).toMatchObject({ status: 'legacy', key: null })
        expect(unreadable.dsh?.note).toMatch(/not owner-only/)
    })

    it('reports DSH unconfigured only when the machine has nothing of its own', async () => {
        const dir = createTempDir()
        // What a stock dsh 0.2.2-rc.5 shows on a machine that configured nothing.
        const stockDump = `# == @deepseek-ai/dsh-base
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: deepseek-official
    model: deepseek-flash
- id: llm-deepseek
  name: '@deepseek-ai/dsh-llm-deepseek-api-key'
  config:
    models:
      - id: deepseek-flash
      - id: deepseek-v4-pro
- id: acp
  name: '@deepseek-ai/dsh-acp'
  config:
    provider: deepseek-official
    model: deepseek-v4-flash
`

        const nothing = await collectV1(
            { agents: ['dsh'] },
            { dshHome: dir, runDsh: fakeDsh({ baseDump: stockDump }), env: {}, listDshModels: async () => ({ success: true, availableModels: [] }) }
        )
        expect(nothing.dsh).toEqual({
            status: 'unconfigured',
            baseUrl: DSH_DEFAULT_BASE_URL,
            apiKey: null,
            // `acp.model` is what a new ACP session starts with.
            defaultModelId: 'deepseek-v4-flash',
            models: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }],
        })

        // dsh's own model listing answering: the machine's dsh works on its own.
        const listing = await collectV1(
            { agents: ['dsh'] },
            {
                dshHome: dir,
                runDsh: fakeDsh({ baseDump: stockDump }),
                env: {},
                listDshModels: async () => ({ success: true, availableModels: [{ modelId: '["deepseek-official","deepseek-flash"]' }] }),
            }
        )
        expect(listing.dsh?.status).toBe('legacy')
        expect(listing.dsh?.note).toMatch(/lists models/i)

        // A profile patch that configures a model plugin.
        const patchHome = join(dir, 'patched')
        mkdirSync(join(patchHome, 'profiles', 'acp'), { recursive: true })
        writeFileSync(
            join(patchHome, 'profiles', 'acp', 'cordis.patch.yml'),
            '- id: llm-deepseek\n  config:\n    models:\n      - id: glm-5.4\n',
        )
        const patched = await collectV1({ agents: ['dsh'] }, { dshHome: patchHome, runDsh: fakeDsh({ baseDump: stockDump }), env: {} })
        expect(patched.dsh?.status).toBe('legacy')
        expect(patched.dsh?.note).toMatch(/configured on this machine/i)

        // A key held in $DSH_HOME/.env, which dsh reads and the runner does not.
        const dotEnvHome = join(dir, 'dotenv')
        mkdirSync(dotEnvHome)
        writeFileSync(join(dotEnvHome, '.env'), 'DEEPSEEK_API_KEY=sk-in-dotenv\n')
        const dotEnv = await collectV1({ agents: ['dsh'] }, { dshHome: dotEnvHome, runDsh: fakeDsh({ baseDump: stockDump }), env: {} })
        expect(dotEnv.dsh?.status).toBe('legacy')
        expect(dotEnv.dsh?.note).toMatch(/\.env/i)
        expect(dotEnv.dsh?.note).not.toContain('sk-in-dotenv')
    })

    it('marks DSH legacy when llm-deepseek has an inline apiKey or an account login is active', async () => {
        const dir = createTempDir()

        const inlineKeyDump = DSH_BASE_DUMP.replace(
            '    models:',
            '    apiKey: sk-inline-secret\n    models:'
        )
        const inlineKeyResult = await collectV1(
            { agents: ['dsh'] },
            { dshHome: dir, runDsh: fakeDsh({ baseDump: inlineKeyDump }), env: { DEEPSEEK_API_KEY: 'sk-dsh-key' } }
        )
        expect(inlineKeyResult.dsh?.status).toBe('legacy')
        expect(inlineKeyResult.dsh?.note).toMatch(/credential/i)
        expect(inlineKeyResult.dsh?.note).not.toContain('sk-inline-secret')

        const accountDump = DSH_BASE_DUMP.replaceAll('provider: deepseek-official', 'provider: deepseek-account')
        const accountResult = await collectV1(
            { agents: ['dsh'] },
            { dshHome: dir, runDsh: fakeDsh({ baseDump: accountDump }), env: {} }
        )
        expect(accountResult.dsh?.status).toBe('legacy')
        expect(accountResult.dsh?.note).toMatch(/account/i)
    })

    it('reports the machine\'s own dsh routes as the hub may keep them — names, protocols, addresses, models, and whether a key was read — never a key or the name of its variable', async () => {
        const dir = createTempDir()
        const dshHome = join(dir, 'dsh')
        mkdirSync(dshHome, { recursive: true })
        writeFileSync(join(dshHome, '.credentials.yaml'), [
            'version: 1',
            'refs:',
            '  GW_B_API_KEY: key-b-from-the-file',
            '  LOCAL_PROXY_API_KEY: key-local-from-the-file',
            '',
        ].join('\n'), { mode: 0o600 })
        const deps = {
            dshHome,
            runDsh: fakeDsh({ baseDump: `${DSH_BASE_DUMP}\n${PIAI_ROW}` }),
            env: { DEEPSEEK_API_KEY: 'sk-fixed-route-key', GW_A_DSH_KEY: 'key-a-from-env', GW_A_DSH_KEY_SECOND: 'key-a-second-from-env' },
        }

        // On the machine: each route's key and the name of the variable it lives in.
        const setup = await readMachineSetup(deps, { agents: ['dsh'] })
        const own = setup.dsh!
        expect(own.status).toBe('routes')
        expect(own.note).toBeUndefined()
        expect(PIAI_ROUTE_IDS).toHaveLength(7)
        expect(own.routes.map((route) => [route.routeId, route.apiKeyEnv, route.key, route.machineLocal])).toEqual([
            ['gwA', 'GW_A_DSH_KEY', 'key-a-from-env', false],
            ['gwB', 'GW_B_API_KEY', 'key-b-from-the-file', false],
            ['gwAGemini', 'GW_A_DSH_KEY', 'key-a-from-env', false],
            ['vendor-c', 'VENDOR_C_DSH_KEY', null, false],
            ['local-proxy', 'LOCAL_PROXY_API_KEY', 'key-local-from-the-file', true],
            ['gwAAnthropic', 'GW_A_DSH_KEY', 'key-a-from-env', false],
            ['gwASecondKey', 'GW_A_DSH_KEY_SECOND', 'key-a-second-from-env', false],
        ])
        // The fixed route is read as before. What it is goes with it too, without anything secret: the hub builds the
        // route it points at the session's proxy from this, and it is the way back. No key, and not the name of its variable.
        expect(own.baseUrl).toBe(DSH_DEFAULT_BASE_URL)
        expect(own.apiKeyEnv).toBe('DEEPSEEK_API_KEY')
        expect(own.key).toBe('sk-fixed-route-key')
        expect(own.ownLlmConfig?.baseURL).toBe(DSH_DEFAULT_BASE_URL)
        expect((own.ownLlmConfig?.models as Array<{ id: string }> | undefined)?.map((model) => model.id)).toEqual(['glm-5.4', 'glm-5.3'])
        expect(Object.keys(own.ownLlmConfig!).sort()).toEqual(['baseURL', 'models'])
        expect(JSON.stringify(own.ownLlmConfig)).not.toMatch(/DEEPSEEK_API_KEY|sk-fixed-route-key/)
        // What the machine holds for other machines' sessions: the fixed route's key, and one per route that has one.
        expect(heldKeysOf(setup).map((key) => `${key.protocol} ${key.baseUrl}`)).toEqual([
            'anthropic-messages https://api.deepseek.com/anthropic',
            'openai-responses https://gw-a.example.com/v1',
            'anthropic-messages https://gw-b.example.com',
            'google-generative-ai https://gw-a.example.com/v1beta',
            'anthropic-messages http://127.0.0.1:18789',
            'anthropic-messages https://gw-a.example.com/v1',
        ])

        // To a hub of this build: each route reduced to what it may keep, and whether a key was read.
        const result = await collectV2({ agents: ['dsh'] }, deps)
        expect(result.dsh).toMatchObject({ status: 'routes', baseUrl: DSH_DEFAULT_BASE_URL, hasKey: true, defaultModelId: 'glm-5.3' })
        expect(result.dsh?.routes).toEqual([
            { routeId: 'gwA', displayName: 'Gateway A, gpt models', api: 'openai-responses', baseUrl: 'https://gw-a.example.com/v1', models: PIAI_PROVIDERS.gwA!.models, machineLocal: false, hasKey: true },
            { routeId: 'gwB', displayName: 'Gateway B', api: 'anthropic-messages', baseUrl: 'https://gw-b.example.com', models: PIAI_PROVIDERS.gwB!.models, machineLocal: false, hasKey: true },
            { routeId: 'gwAGemini', displayName: 'Gateway A, gemini protocol', api: 'google-generative-ai', baseUrl: 'https://gw-a.example.com/v1beta', provider: { reasoning: 'high' }, models: PIAI_PROVIDERS['gwAGemini']!.models, machineLocal: false, hasKey: true },
            { routeId: 'vendor-c', displayName: 'Vendor C', api: 'openai-completions', baseUrl: 'https://api.vendor-c.example.net/v1', models: PIAI_PROVIDERS['vendor-c']!.models, machineLocal: false, hasKey: false },
            { routeId: 'local-proxy', displayName: 'A proxy on this machine', api: 'anthropic-messages', baseUrl: 'http://127.0.0.1:18789', models: PIAI_PROVIDERS['local-proxy']!.models, machineLocal: true, hasKey: true },
            { routeId: 'gwAAnthropic', displayName: 'Gateway A, anthropic protocol', api: 'anthropic-messages', baseUrl: 'https://gw-a.example.com/v1', models: PIAI_PROVIDERS['gwAAnthropic']!.models, machineLocal: false, hasKey: true },
            { routeId: 'gwASecondKey', displayName: 'Gateway A, second key', api: 'openai-responses', baseUrl: 'https://gw-a.example.com/v1', models: PIAI_PROVIDERS['gwASecondKey']!.models, machineLocal: false, hasKey: true },
        ])
        const text = JSON.stringify(result)
        for (const key of FAKE_KEYS) expect(text, key).not.toContain(key)
        for (const name of ['apiKeyEnv', 'apiKey', 'GW_A_DSH_KEY', 'GW_B_API_KEY', 'LOCAL_PROXY_API_KEY', 'VENDOR_C_DSH_KEY', 'DEEPSEEK_API_KEY']) expect(text, name).not.toContain(name)
        // Nothing an older hub does not know (its checks reject the whole answer then): the
        // fingerprint of the machine's setup files travels with the heartbeat, not with this answer.
        expect(Object.keys(result)).toEqual(['dsh'])

        // To a hub of the previous build: the fixed route's picture with no key, and no routes at all.
        const older = await collectV1({ agents: ['dsh'] }, deps)
        expect(older.dsh).toMatchObject({ status: 'routes', baseUrl: DSH_DEFAULT_BASE_URL, apiKey: null, defaultModelId: 'glm-5.3' })
        expect(older.dsh).not.toHaveProperty('routes')
        expect(older.dsh).not.toHaveProperty('apiKeyEnv')
        expect(JSON.stringify(older)).not.toContain('key-a-from-env')
        expect(JSON.stringify(older)).not.toContain('GW_A_DSH_KEY')
    })

    it('reads no key from a credentials file that is not for its owner alone — nor one from the environment for a name that file may hold: dsh takes the file\'s, and this runner cannot see which name it holds', async () => {
        const dir = createTempDir()
        const dshHome = join(dir, 'dsh')
        mkdirSync(dshHome, { recursive: true })
        const file = join(dshHome, '.credentials.yaml')
        writeFileSync(file, 'refs:\n  GW_B_API_KEY: key-b-from-the-file\n', { mode: 0o600 })
        chmodSync(file, 0o644)

        const deps = { dshHome, runDsh: fakeDsh({ baseDump: `${DSH_BASE_DUMP}\n${PIAI_ROW}` }), env: { GW_A_DSH_KEY: 'key-a-from-env', GW_A_DSH_KEY_SECOND: 'key-a-second-from-env' } }

        const result = await collectV2({ agents: ['dsh'] }, deps)
        expect(result.dsh?.status).toBe('routes')
        expect(result.dsh?.routes?.find((route) => route.routeId === 'gwB')).toMatchObject({ hasKey: false })
        expect(result.dsh?.routes?.find((route) => route.routeId === 'gwA')).toMatchObject({ hasKey: false })
        expect(result.dsh).toMatchObject({ baseUrl: DSH_DEFAULT_BASE_URL, hasKey: false })
        expect(JSON.stringify(result)).not.toContain('key-b-from-the-file')

        const setup = await readMachineSetup(deps, { agents: ['dsh'] })
        expect(setup.dsh?.routes.map((route) => route.key)).toEqual(PIAI_ROUTE_IDS.map(() => null))
        expect(setup.dsh?.key).toBeNull()
        // Without that file, the environment's keys are dsh's.
        rmSync(file)
        const plain = await readMachineSetup(deps, { agents: ['dsh'] })
        expect(plain.dsh?.routes.find((route) => route.routeId === 'gwA')?.key).toBe('key-a-from-env')
    })

    it('leaves DSH alone when the machine\'s routes cannot be repeated, and says why without the secret', async () => {
        const dir = createTempDir()
        const cases: Array<[string, string, RegExp]> = [
            ['a YAML tag', '- id: llm-pi-ai\n  config:\n    providers:\n      r:\n        baseURL: !!js process.env.X\n', /cannot be repeated/],
            ['an anchor', '- id: llm-pi-ai\n  config:\n    providers:\n      a:\n        baseURL: &u https://a.example.com\n        apiKeyEnv: A_KEY\n      b:\n        baseURL: *u\n        apiKeyEnv: B_KEY\n', /anchor or alias/],
            ['a credential written into a route', '- id: llm-pi-ai\n  config:\n    providers:\n      r:\n        apiKey: sk-inline-route-secret\n        baseURL: https://r.example.com\n', /credential/],
            ['a route that is not a mapping', '- id: llm-pi-ai\n  config:\n    providers:\n      r: https://r.example.com\n', /not a mapping/],
            ['a route under a name the hub gives its own routes', '- id: llm-pi-ai\n  config:\n    providers:\n      berry-abcdefgh:\n        baseURL: https://r.example.com\n', /name the hub gives/],
        ]
        for (const [what, row, why] of cases) {
            const deps = { dshHome: dir, runDsh: rawDsh(`${DSH_BASE_DUMP}\n${row}`), env: { DEEPSEEK_API_KEY: 'sk-dsh-key' } }
            const result = await collectV2({ agents: ['dsh'] }, deps)
            expect(result.dsh?.status, what).toBe('legacy')
            expect(result.dsh?.note, what).toMatch(why)
            // Nothing of the routes is repeated.
            expect(result.dsh?.routes, what).toEqual([])
            expect((await readMachineSetup(deps, { agents: ['dsh'] })).dsh?.routes, what).toEqual([])
            expect(JSON.stringify(result), what).not.toContain('sk-inline-route-secret')
            expect(JSON.stringify(result), what).not.toContain('sk-dsh-key')
        }
    })

    it('reports what dsh uses now, including the hub\'s older per-machine overlay', async () => {
        const dir = createTempDir()
        // The earlier feature's machine-wide overlay (no key in it), which every
        // dsh on this machine is started with.
        const overlayDir = join(configuration.happyHomeDir, 'agent-model-config')
        mkdirSync(overlayDir, { recursive: true })
        const overlayPath = join(overlayDir, 'dsh-overlay.yml')
        writeFileSync(overlayPath, [
            '- id: llm-deepseek',
            '  config:',
            '    baseURL: https://v3-gw.example.com',
            '    models:',
            '      - id: glm-5.4',
            '- id: acp',
            '  config:',
            '    provider: deepseek-official',
            '    model: glm-5.4',
            '',
        ].join('\n'), { mode: 0o600 })

        try {
            const fake = fakeDsh()
            const result = await collectV2({ agents: ['dsh'] }, { dshHome: dir, runDsh: fake, env: { DEEPSEEK_API_KEY: 'sk-dsh-key' } })
            // Asked twice: the machine's own composition, then with the overlay.
            expect(fake.calls).toHaveLength(2)
            expect(fake.calls[0]).toEqual(['--profile', 'acp', '--dump-config'])
            expect(fake.calls[1]).toEqual(['--profile', 'acp', '--patch', overlayPath, '--dump-config'])
            expect(result.dsh).toMatchObject({ status: 'managed', baseUrl: 'https://v3-gw.example.com', hasKey: true })
            expect(result.dsh?.models.map((model) => model.id)).toEqual(['glm-5.4'])
            expect(result.dsh?.defaultModelId).toBe('glm-5.4')
            // The own-route configuration is what dsh runs on with that overlay: the last thing dsh printed.
            expect(result.dsh?.ownLlmConfig).toEqual({ baseURL: 'https://v3-gw.example.com', models: [{ id: 'glm-5.4' }] })
            expect(JSON.stringify(result)).not.toContain('sk-dsh-key')
        } finally {
            rmSync(overlayPath, { force: true })
        }
    })

    it('marks DSH unsupported when dsh is missing or uses a custom server command', async () => {
        const dir = createTempDir()
        const missingRunDsh: RunDsh = vi.fn(async () => {
            throw new DshUnavailableError('Could not start dsh: ENOENT')
        })

        const missing = await collectV1(
            { agents: ['dsh'] },
            { dshHome: dir, runDsh: missingRunDsh, env: {} }
        )
        expect(missing.dsh).toEqual({ status: 'unsupported', note: 'dsh is not available on this machine', baseUrl: null, apiKey: null, defaultModelId: null, models: [] })

        const custom = await collectV2(
            { agents: ['dsh'] },
            { dshHome: dir, runDsh: fakeDsh(), env: { BERRY_DSH_ACP_COMMAND: '/opt/custom-dsh' } }
        )
        expect(custom.dsh).toMatchObject({ status: 'unsupported', baseUrl: null, hasKey: false, defaultModelId: null, models: [] })
        expect(custom.dsh?.note).toMatch(/custom DSH server/)
    })

    it('no request (an RPC without parameters) means both agents, in the shape an older hub reads', async () => {
        const dir = createTempDir()
        const claudeSettingsPath = join(dir, 'settings.json')
        writeFileSync(claudeSettingsPath, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gw.example.com', ANTHROPIC_AUTH_TOKEN: 'sk-both-agents' } }), { mode: 0o600 })
        const deps: CollectModelSetupDeps = {
            claudeSettingsPath,
            dshHome: join(dir, 'dsh'),
            runDsh: fakeDsh(),
            env: { DEEPSEEK_API_KEY: 'sk-both-dsh', HOME: dir },
            listClaudeModels: async () => ({ success: false }),
        }

        for (const request of [undefined, null]) {
            const result = await collectModelSetup(request, deps)
            const answer = CollectModelSetupResponseSchema.parse(result)
            expect(Object.keys(answer).sort(), String(request)).toEqual(['claude', 'dsh'])
            expect(answer.claude).toMatchObject({ status: 'managed', authEnvName: 'ANTHROPIC_AUTH_TOKEN' })
            expect(answer.claude).not.toHaveProperty('apiKey')
            expect(answer.claude).not.toHaveProperty('hasKey')
            expect(answer.dsh).toMatchObject({ status: 'managed', apiKey: null })
            expect(JSON.stringify(answer)).not.toContain('sk-both-agents')
            expect(JSON.stringify(answer)).not.toContain('sk-both-dsh')
        }
    })

    it('one reading, two answers: shape 2 says whether there is a key and what the routes are; shape 1 leaves keys and routes out', async () => {
        const dir = createTempDir()
        const dshHome = join(dir, 'dsh')
        mkdirSync(dshHome, { recursive: true })
        writeFileSync(join(dshHome, '.credentials.yaml'), 'refs:\n  GW_B_API_KEY: key-b-from-the-file\n', { mode: 0o600 })
        const piAiRow = '- id: llm-pi-ai\n  config:\n    providers:\n      gwB:\n        displayName: Gateway B\n        apiKeyEnv: GW_B_API_KEY\n        api: anthropic-messages\n        baseURL: https://gw-b.example.com\n        reasoning: low\n        models:\n          - id: sonnet-x\n            name: Sonnet X\n      no-key:\n        displayName: No key here\n        apiKeyEnv: MISSING_KEY\n        api: openai-completions\n        baseURL: https://nokey.example.com/v1\n        models:\n          - id: m2\n'
        const setup = await readMachineSetup({
            claudeSettingsPath: join(dir, 'claude-settings.json'),
            dshHome,
            runDsh: rawDsh(`${DSH_BASE_DUMP}\n${piAiRow}`),
            env: { ANTHROPIC_BASE_URL: 'https://gw.example.com', ANTHROPIC_API_KEY: 'sk-claude-machine-key', DEEPSEEK_API_KEY: 'sk-fixed-route-key', HOME: dir },
        })

        // Each answer is what its shape's schema says; the parse narrows the union for the assertions that follow.
        const current = CollectModelSetupV2ResponseSchema.parse(keylessAnswerOf(setup, 2))
        expect(current.claude).toEqual({ status: 'managed', baseUrl: 'https://gw.example.com', authEnvName: 'ANTHROPIC_API_KEY', hasKey: true, seats: {} })
        expect(current.dsh).toMatchObject({ status: 'routes', hasKey: true })
        expect(current.dsh?.routes).toEqual([
            { routeId: 'gwB', displayName: 'Gateway B', api: 'anthropic-messages', baseUrl: 'https://gw-b.example.com', provider: { reasoning: 'low' }, models: [{ id: 'sonnet-x', name: 'Sonnet X' }], machineLocal: false, hasKey: true },
            { routeId: 'no-key', displayName: 'No key here', api: 'openai-completions', baseUrl: 'https://nokey.example.com/v1', models: [{ id: 'm2' }], machineLocal: false, hasKey: false },
        ])

        const older = CollectModelSetupResponseSchema.parse(keylessAnswerOf(setup, 1))
        expect(older).toEqual(keylessAnswerOf(setup, 1))
        expect(older.claude).toEqual({ status: 'managed', baseUrl: 'https://gw.example.com', authEnvName: 'ANTHROPIC_API_KEY', seats: {} })
        expect(older.dsh).toMatchObject({ status: 'routes', apiKey: null, defaultModelId: 'glm-5.3' })
        expect(older.dsh).not.toHaveProperty('routes')
        expect(older.dsh).not.toHaveProperty('apiKeyEnv')
        expect(older.dsh).not.toHaveProperty('hasKey')

        // Shape 3 — a hub that writes the catalog's routes beside the machine's own: each route whole, as dsh composes it on
        // this machine, the name of the variable its key lives in included. A name is not a key: no key value is in it.
        const whole = CollectModelSetupV3ResponseSchema.parse(keylessAnswerOf(setup, 3))
        expect(whole.claude).toEqual(current.claude)
        expect(whole.dsh).toMatchObject({ status: 'routes', hasKey: true })
        expect(whole.dsh?.routes).toEqual([
            { routeId: 'gwB', displayName: 'Gateway B', hasKey: true, machineLocal: false, config: { displayName: 'Gateway B', apiKeyEnv: 'GW_B_API_KEY', api: 'anthropic-messages', baseURL: 'https://gw-b.example.com', reasoning: 'low', models: [{ id: 'sonnet-x', name: 'Sonnet X' }] } },
            { routeId: 'no-key', displayName: 'No key here', hasKey: false, machineLocal: false, config: { displayName: 'No key here', apiKeyEnv: 'MISSING_KEY', api: 'openai-completions', baseURL: 'https://nokey.example.com/v1', models: [{ id: 'm2' }] } },
        ])
        for (const secret of ['sk-claude-machine-key', 'sk-fixed-route-key', 'key-b-from-the-file']) expect(JSON.stringify(whole), secret).not.toContain(secret)
        // Asked of this runner by the hub, it answers in that shape.
        const asked = await collectModelSetup({ shape: 3 }, {
            claudeSettingsPath: join(dir, 'claude-settings.json'),
            dshHome,
            runDsh: rawDsh(`${DSH_BASE_DUMP}\n${piAiRow}`),
            env: { ANTHROPIC_BASE_URL: 'https://gw.example.com', ANTHROPIC_API_KEY: 'sk-claude-machine-key', DEEPSEEK_API_KEY: 'sk-fixed-route-key', HOME: dir },
        })
        expect(CollectModelSetupV3ResponseSchema.safeParse(asked).success).toBe(true)

        // Neither answer holds a key, nor the name of a variable one lives in.
        for (const answer of [current, older]) {
            const text = JSON.stringify(answer)
            for (const secret of ['sk-claude-machine-key', 'sk-fixed-route-key', 'key-b-from-the-file', 'GW_B_API_KEY', 'MISSING_KEY', 'DEEPSEEK_API_KEY', 'apiKeyEnv']) expect(text, secret).not.toContain(secret)
        }
        // The reading itself still has them, for this machine's own use.
        expect(setup.claude?.key).toBe('sk-claude-machine-key')
        expect(setup.dsh?.key).toBe('sk-fixed-route-key')
        expect(setup.dsh?.apiKeyEnv).toBe('DEEPSEEK_API_KEY')
        expect(setup.dsh?.routes.map((route) => [route.apiKeyEnv, route.key])).toEqual([['GW_B_API_KEY', 'key-b-from-the-file'], ['MISSING_KEY', null]])
    })
})
