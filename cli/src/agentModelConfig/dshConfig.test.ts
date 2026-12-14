import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse, stringify } from 'yaml'
import { DSH_BASE_DUMP as BASE_DUMP, fakeDsh, type FakeDshEntry as Entry } from '../test/fakeDsh'
import type { DshModelConfig } from '@berry/protocol/agentModelConfig'
import { resolveDshAcpCommand } from '@/dsh/utils/dshBackend'
import {
    applyDshModelConfig,
    buildDshOverlay,
    checkDshDrift,
    dshPatchFiles,
    extractModelPlugins,
    inspectDshModelConfig,
    resolveDshLaunch,
    type RunDsh,
} from './dshConfig'
import { managedDshOverlayPath, withDshManagedModelConfigEnv } from './dshEnv'

/** Gives a file a modification time far from "now", so a later real change is unmistakable. */
const at = (path: string, seconds: number) => utimesSync(path, seconds, seconds)

const HUB_CONFIG: DshModelConfig = {
    baseUrl: 'https://llm.example.com',
    defaultModel: 'glm-5.4',
    models: [
        { id: 'glm-5.4', name: 'GLM-5.4', contextWindow: 1000000, maxTokens: 131072, systemPromptUpdate: 'in-history' },
        { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', contextWindow: 1000000, maxTokens: 131072, inputModalities: ['text', 'image'] },
    ],
}

describe('resolveDshLaunch', () => {
    it('supports the default launch and names its profile', () => {
        const launch = resolveDshLaunch({})
        expect(launch).toMatchObject({ command: 'dsh', args: ['--profile', 'acp'], supported: true, profile: 'acp' })
    })

    it('follows the same argument resolution as the session launch', () => {
        const fromJson = resolveDshLaunch({ BERRY_DSH_ACP_ARGS_JSON: '["--profile","ptc"]' })
        expect(fromJson).toEqual({ command: 'dsh', args: ['--profile', 'ptc'], supported: true, profile: 'ptc' })
        expect(fromJson.args).toEqual(resolveDshAcpCommand({ BERRY_DSH_ACP_ARGS_JSON: '["--profile","ptc"]' } as NodeJS.ProcessEnv).args)

        const fromConfig = resolveDshLaunch({ BERRY_DSH_ACP_CONFIG: '/etc/extra.yml' })
        expect(fromConfig.supported).toBe(true)
        expect(fromConfig.args).toEqual(['--profile', 'acp', '--patch', '/etc/extra.yml'])
    })

    it('leaves a custom server alone and says why', () => {
        const wrapper = resolveDshLaunch({ BERRY_DSH_ACP_COMMAND: '/opt/other-acp' })
        expect(wrapper.supported).toBe(false)
        expect(wrapper.reason).toContain('custom DSH server')

        const legacy = resolveDshLaunch({ BERRY_DSH_ACP_COMMAND: '/opt/other-acp', BERRY_DSH_ACP_CONFIG: '/etc/x.yml' })
        expect(legacy.supported).toBe(false)
        expect(legacy.reason).toContain('--config')

        const broken = resolveDshLaunch({ BERRY_DSH_ACP_ARGS_JSON: '{"not":"an array"}' })
        expect(broken.supported).toBe(false)
        expect(broken.reason).toContain('BERRY_DSH_ACP_ARGS_JSON')
    })

    it('names the two patch files that can change the model plugins', () => {
        expect(dshPatchFiles({ DSH_HOME: '/tmp/dsh-home' }, resolveDshLaunch({ DSH_HOME: '/tmp/dsh-home' }))).toEqual([
            '/tmp/dsh-home/profiles/acp/cordis.patch.yml',
            '/tmp/dsh-home/cordis.patch.yml',
        ])
        expect(dshPatchFiles({}, resolveDshLaunch({}))[1]).toBe(join(process.env.HOME ?? '', '.dsh', 'cordis.patch.yml'))
    })
})

describe('extractModelPlugins', () => {
    it('reads the three plugins out of a dump and leaves other plugins alone', () => {
        const { plugins, problems } = extractModelPlugins(BASE_DUMP)
        expect(problems).toEqual([])
        expect(plugins.acp).toEqual({ provider: 'deepseek-official', model: 'glm-5.3' })
        expect(plugins.defaultModel).toEqual({ provider: 'deepseek-official', model: 'glm-5.3' })
        expect((plugins.llm!.models as Array<{ id: string }>).map((entry) => entry.id)).toEqual(['glm-5.4', 'glm-5.3'])
    })

    it('reports a plugin whose config holds an expression instead of reading it', () => {
        const dump = BASE_DUMP.replace(
            "  name: '@deepseek-ai/dsh-llm-deepseek-api-key'\n  config:\n",
            "  name: '@deepseek-ai/dsh-llm-deepseek-api-key'\n  config:\n    baseURL: !!js '!process.env(\"SOMEWHERE\")'\n"
        )
        const { plugins, problems } = extractModelPlugins(dump)
        expect(plugins.llm).toBeNull()
        expect(problems).toHaveLength(1)
        expect(problems[0]).toContain('llm-deepseek.config holds an expression')
    })

    it('refuses text that is not a configuration', () => {
        expect(() => extractModelPlugins('dsh: command not found')).toThrow('entry list')
        expect(() => extractModelPlugins('{not: yaml')).toThrow('did not print a configuration')
    })
})

describe('buildDshOverlay', () => {
    const own = extractModelPlugins(BASE_DUMP).plugins

    it('repeats the machine\'s own config and changes only what the hub sets', () => {
        const built = buildDshOverlay(own, HUB_CONFIG)
        expect(built.changedKeys).toEqual(['llm-deepseek.baseURL', 'llm-deepseek.models', 'acp.model', 'agent-default-model.model'])
        expect(built.skipped).toEqual([])
        const byId = Object.fromEntries(built.entries.map((entry) => [entry.id, entry.config]))
        expect(byId.acp).toEqual({ provider: 'deepseek-official', model: 'glm-5.4' })
        expect(byId['agent-default-model']).toEqual({ provider: 'deepseek-official', model: 'glm-5.4' })
        expect(byId['llm-deepseek'].baseURL).toBe('https://llm.example.com')
        expect(byId['llm-deepseek'].models).toEqual([
            { id: 'glm-5.4', name: 'GLM-5.4', contextWindow: 1000000, maxTokens: 131072, systemPromptUpdate: 'in-history' },
            { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', contextWindow: 1000000, maxTokens: 131072, inputModalities: ['text', 'image'] },
        ])
    })

    it('keeps every other key of the plugin config, including one that only names a credential variable', () => {
        const withMore = { ...own, llm: { ...own.llm!, apiKeyEnv: 'MY_DEEPSEEK_KEY', thinking: 'enabled', streamIdleTimeoutMs: 12345, apiKey: 'sk-should-not-be-copied' } }
        const built = buildDshOverlay(withMore, { defaultModel: 'glm-5.4' })
        const llm = built.entries.find((entry) => entry.id === 'llm-deepseek')!.config
        expect(llm.apiKeyEnv).toBe('MY_DEEPSEEK_KEY')
        expect(llm.thinking).toBe('enabled')
        expect(llm.streamIdleTimeoutMs).toBe(12345)
        expect((llm.models as unknown[]).length).toBe(2)
        expect('apiKey' in llm).toBe(false)
        expect(built.skipped[0]).toContain('apiKey left to the machine')
        expect(built.changedKeys).toEqual(['acp.model', 'agent-default-model.model'])
    })

    it('reports hub settings for a plugin this profile does not have', () => {
        const bare = { llm: null, acp: null, defaultModel: own.defaultModel }
        const built = buildDshOverlay(bare, HUB_CONFIG)
        expect(built.entries.map((entry) => entry.id)).toEqual(['agent-default-model'])
        expect(built.skipped.join(' | ')).toContain('llm-deepseek is not in this DSH profile')
    })

    it('builds nothing when the hub sets nothing', () => {
        expect(buildDshOverlay(own, undefined).entries).toEqual([])
        expect(buildDshOverlay(own, {}).entries).toEqual([])
    })
})

describe('applyDshModelConfig', () => {
    const dirs: string[] = []

    function sandbox(options?: { env?: NodeJS.ProcessEnv }) {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-overlay-'))
        dirs.push(dir)
        const overlayPath = managedDshOverlayPath(join(dir, 'agent-model-config'))
        mkdirSync(join(dir, 'agent-model-config'), { recursive: true })
        return { dir, overlayPath, env: { DSH_HOME: join(dir, 'dsh-home'), ...options?.env } as NodeJS.ProcessEnv }
    }
    const written = (path: string) => parse(readFileSync(path, 'utf8')) as Entry[]

    afterEach(() => {
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    it('writes a 0600 overlay that dsh confirmed, and remembers what it was built from', async () => {
        const { dir, overlayPath, env } = sandbox()
        const dsh = fakeDsh()
        const outcome = await applyDshModelConfig({ config: HUB_CONFIG, env, runDsh: dsh, overlayPath, dryRun: false })

        expect(outcome.result.state).toBe('synced')
        expect(outcome.result.changedKeys).toEqual(['llm-deepseek.baseURL', 'llm-deepseek.models', 'acp.model', 'agent-default-model.model'])
        expect(outcome.result.files).toEqual([overlayPath])
        expect(statSync(overlayPath).mode & 0o777).toBe(0o600)

        const entries = written(overlayPath)
        expect(entries.map((entry) => entry.id)).toEqual(['llm-deepseek', 'acp', 'agent-default-model'])
        expect((entries[0].config!.models as Array<{ id: string }>).map((entry) => entry.id)).toEqual(['glm-5.4', 'glm-5.3-flash'])

        // dsh was asked twice: for the machine's own values, and for the candidate before it replaced anything
        // (there was no earlier overlay whose effect had to be read).
        expect(dsh.calls).toHaveLength(2)
        const candidateArgs = dsh.calls[1]
        const candidatePath = candidateArgs[candidateArgs.indexOf('--patch') + 1]
        expect(candidatePath).not.toBe(overlayPath)
        expect(existsSync(candidatePath)).toBe(false)
        expect(readdirSync(join(dir, 'agent-model-config'))).toEqual(['dsh-overlay.yml'])

        expect(outcome.state).toMatchObject({ overlayPath, hubBaseUrl: 'https://llm.example.com' })
        expect(outcome.state!.source.acp).toEqual({ provider: 'deepseek-official', model: 'glm-5.3' })
        expect(outcome.state!.watchFiles).toEqual(dshPatchFiles(env, resolveDshLaunch(env)))
        expect(outcome.state!.fileHash).toHaveLength(64)
    })

    it('starts no dsh for a custom server and for a hub that sets nothing', async () => {
        const { overlayPath, env } = sandbox({ env: { BERRY_DSH_ACP_COMMAND: '/opt/other-acp' } })
        const dsh = fakeDsh()
        const unsupported = await applyDshModelConfig({ config: HUB_CONFIG, env, runDsh: dsh, overlayPath, dryRun: false })
        expect(unsupported.result.state).toBe('unsupported')
        expect(unsupported.result.note).toContain('custom DSH server')
        expect(existsSync(overlayPath)).toBe(false)

        const plain = sandbox()
        const nothing = await applyDshModelConfig({ config: undefined, env: plain.env, runDsh: dsh, overlayPath: plain.overlayPath, dryRun: false })
        expect(nothing.result).toMatchObject({ state: 'synced', changedKeys: [] })
        expect(nothing.state).toBeNull()
        expect(dsh.calls).toHaveLength(1) // the custom server above never got as far as dsh
    })

    it('changes nothing on disk when nothing would change', async () => {
        const { overlayPath, env } = sandbox()
        const dsh = fakeDsh()
        const first = await applyDshModelConfig({ config: HUB_CONFIG, env, runDsh: dsh, overlayPath, dryRun: false })
        at(overlayPath, 1_000_000)

        const again = await applyDshModelConfig({ config: HUB_CONFIG, env, runDsh: dsh, overlayPath, dryRun: false, previous: first.state })

        expect(again.result.changedKeys).toEqual([])
        expect(statSync(overlayPath).mtimeMs).toBe(1_000_000_000)
        expect(again.state).toBe(first.state)
        expect(dsh.calls).toHaveLength(4) // two for the first write; for the no-op the own values and "in effect now", no candidate
    })

    it('names what a new configuration changes compared with what is in effect', async () => {
        const { overlayPath, env } = sandbox()
        const dsh = fakeDsh()
        const first = await applyDshModelConfig({ config: HUB_CONFIG, env, runDsh: dsh, overlayPath, dryRun: false })

        const second = await applyDshModelConfig({
            config: { ...HUB_CONFIG, models: [{ id: 'glm-5.9', name: 'GLM-5.9' }], defaultModel: 'glm-5.9' },
            env, runDsh: dsh, overlayPath, dryRun: false, previous: first.state,
        })

        expect(second.result.changedKeys).toEqual(['llm-deepseek.models', 'acp.model', 'agent-default-model.model'])
        expect((written(overlayPath)[0].config!.models as Array<{ id: string }>).map((entry) => entry.id)).toEqual(['glm-5.9'])
    })

    it('a dry run answers without writing', async () => {
        const { overlayPath, env } = sandbox()
        const dsh = fakeDsh()
        const dry = await applyDshModelConfig({ config: HUB_CONFIG, env, runDsh: dsh, overlayPath, dryRun: true })
        expect(dry.result.state).toBe('synced')
        expect(dry.result.changedKeys).toHaveLength(4)
        expect(dry.state).toBeNull()
        expect(existsSync(overlayPath)).toBe(false)
        expect(readdirSync(join(overlayPath, '..'))).toEqual([])
    })

    it('keeps the previous overlay when dsh would not take the new one', async () => {
        const { overlayPath, env } = sandbox()
        const first = await applyDshModelConfig({ config: HUB_CONFIG, env, runDsh: fakeDsh(), overlayPath, dryRun: false })
        const before = readFileSync(overlayPath, 'utf8')

        // dsh ignores what the overlay sets for acp: the composed tree would not carry the default model.
        const dsh = fakeDsh({ ignorePatchFor: 'acp' })
        await expect(applyDshModelConfig({
            config: { ...HUB_CONFIG, defaultModel: 'glm-5.3-flash' }, env, runDsh: dsh, overlayPath, dryRun: false, previous: first.state,
        })).rejects.toThrow('dsh would not take the overlay as intended (acp.model)')

        expect(readFileSync(overlayPath, 'utf8')).toBe(before)
        expect(readdirSync(join(overlayPath, '..'))).toEqual(['dsh-overlay.yml'])
    })

    it('keeps the previous overlay when dsh cannot be started', async () => {
        const { overlayPath, env } = sandbox()
        await applyDshModelConfig({ config: HUB_CONFIG, env, runDsh: fakeDsh(), overlayPath, dryRun: false })
        const before = readFileSync(overlayPath, 'utf8')

        await expect(applyDshModelConfig({
            config: { ...HUB_CONFIG, defaultModel: 'glm-5.3-flash' },
            env, runDsh: fakeDsh({ fail: 'dsh: command not found' }), overlayPath, dryRun: false,
        })).rejects.toThrow('dsh --dump-config failed (127): dsh: command not found')

        expect(readFileSync(overlayPath, 'utf8')).toBe(before)
    })

    it('refuses a default model that is not in the list before writing anything', async () => {
        const { overlayPath, env } = sandbox()
        const dsh = fakeDsh()
        await expect(applyDshModelConfig({
            config: { ...HUB_CONFIG, defaultModel: 'not-in-the-list' }, env, runDsh: dsh, overlayPath, dryRun: false,
        })).rejects.toThrow('not in the model list')
        expect(existsSync(overlayPath)).toBe(false)
    })

    it('takes the overlay away when the hub stops setting anything for DSH', async () => {
        const { overlayPath, env } = sandbox()
        const first = await applyDshModelConfig({ config: HUB_CONFIG, env, runDsh: fakeDsh(), overlayPath, dryRun: false })
        expect(existsSync(overlayPath)).toBe(true)

        const cleared = await applyDshModelConfig({ config: undefined, env, runDsh: fakeDsh(), overlayPath, dryRun: false, previous: first.state })
        expect(cleared.result.changedKeys).toEqual(['overlay'])
        expect(cleared.state).toBeNull()
        expect(existsSync(overlayPath)).toBe(false)
    })
})

describe('checkDshDrift', () => {
    const dirs: string[] = []

    function applied() {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-drift-'))
        dirs.push(dir)
        const env = { DSH_HOME: join(dir, 'dsh-home') } as NodeJS.ProcessEnv
        const overlayPath = managedDshOverlayPath(join(dir, 'agent-model-config'))
        mkdirSync(join(dir, 'agent-model-config'), { recursive: true })
        mkdirSync(join(dir, 'dsh-home', 'profiles', 'acp'), { recursive: true })
        const profilePatch = join(dir, 'dsh-home', 'profiles', 'acp', 'cordis.patch.yml')
        writeFileSync(profilePatch, '- id: acp\n  config:\n    model: glm-5.3\n')
        return { dir, env, overlayPath, profilePatch }
    }
    /** A dsh that must not be started: nothing changed, so nothing needs composing. */
    const never: RunDsh = async () => { throw new Error('dsh must not be started for this check') }

    afterEach(() => {
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    it('says synced without asking dsh while no file changed, across restarts', async () => {
        const { env, overlayPath } = applied()
        const { state } = await applyDshModelConfig({ config: HUB_CONFIG, env, runDsh: fakeDsh(), overlayPath, dryRun: false })

        const first = await checkDshDrift({ state: state!, env, runDsh: never }, null)
        expect(first.report.state).toBe('synced')
        // A restarted runner has no in-memory cache and starts from the stamps kept in the state file.
        const afterRestart = await checkDshDrift({ state: state!, env, runDsh: never }, null)
        expect(afterRestart.report.state).toBe('synced')
    })

    it('reports an overlay that was edited or removed, without asking dsh', async () => {
        const { env, overlayPath } = applied()
        const { state } = await applyDshModelConfig({ config: HUB_CONFIG, env, runDsh: fakeDsh(), overlayPath, dryRun: false })

        const edited = parse(readFileSync(overlayPath, 'utf8')) as Entry[]
        edited[1].config!.model = 'hand-edited'
        writeFileSync(overlayPath, stringify(edited))
        const afterEdit = await checkDshDrift({ state: state!, env, runDsh: never }, null)
        expect(afterEdit.report).toMatchObject({ state: 'drifted', driftedKeys: ['overlay'] })

        rmSync(overlayPath)
        const afterRemoval = await checkDshDrift({ state: state!, env, runDsh: never }, null)
        expect(afterRemoval.report).toMatchObject({ state: 'drifted', driftedKeys: ['overlay'] })
        expect(afterRemoval.report.note).toContain('gone')
    })

    it('asks dsh once a machine file changed, and names what changed there', async () => {
        const { env, overlayPath, profilePatch } = applied()
        const { state } = await applyDshModelConfig({ config: HUB_CONFIG, env, runDsh: fakeDsh(), overlayPath, dryRun: false })

        // Some other tool rewrote the profile patch; its content for the three plugins is the same.
        const later = Date.now() / 1000 + 5
        writeFileSync(profilePatch, '- id: acp\n  config:\n    model: glm-5.3\n# a comment added later\n')
        at(profilePatch, later)
        const untouched = fakeDsh()
        const same = await checkDshDrift({ state: state!, env, runDsh: untouched }, null)
        expect(same.report.state).toBe('synced')
        expect(untouched.calls).toHaveLength(1)
        // And not again until the next change.
        const cached = await checkDshDrift({ state: state!, env, runDsh: never }, same.cache)
        expect(cached.report.state).toBe('synced')

        // Now the machine's own model list really changed; the hub's list is still what dsh offers.
        writeFileSync(profilePatch, '- id: llm-deepseek\n  config:\n    models:\n      - id: local-model\n')
        at(profilePatch, later + 5)
        const changed = fakeDsh({
            baseDump: BASE_DUMP.replace("      - id: glm-5.3\n        name: GLM-5.3\n        contextWindow: 1000000\n        maxTokens: 131072\n", "      - id: local-model\n"),
        })
        const drifted = await checkDshDrift({ state: state!, env, runDsh: changed }, same.cache)
        expect(drifted.report).toMatchObject({ state: 'drifted', driftedKeys: ['llm-deepseek.models'] })
        expect(drifted.report.note).toContain('still the ones in effect')
    })

    it('reports a changed launch instead of guessing', async () => {
        const { env, overlayPath } = applied()
        const { state } = await applyDshModelConfig({ config: HUB_CONFIG, env, runDsh: fakeDsh(), overlayPath, dryRun: false })

        const other = await checkDshDrift({ state: state!, env: { ...env, BERRY_DSH_ACP_ARGS_JSON: '["--profile","ptc"]' }, runDsh: never }, null)
        expect(other.report).toMatchObject({ state: 'drifted', driftedKeys: ['launch'] })
        expect(other.cache).toBeNull()

        const custom = await checkDshDrift({ state: state!, env: { ...env, BERRY_DSH_ACP_COMMAND: '/opt/other-acp' }, runDsh: never }, null)
        expect(custom.report.state).toBe('drifted')
        expect(custom.report.note).toContain('custom server')
    })

    it('turns a failing dsh into an error state', async () => {
        const { env, overlayPath, profilePatch } = applied()
        const { state } = await applyDshModelConfig({ config: HUB_CONFIG, env, runDsh: fakeDsh(), overlayPath, dryRun: false })
        at(profilePatch, Date.now() / 1000 + 5)

        const failed = await checkDshDrift({ state: state!, env, runDsh: fakeDsh({ fail: 'boots no more' }) }, null)
        expect(failed.report.state).toBe('error')
        expect(failed.report.error).toContain('boots no more')
    })
})

describe('inspectDshModelConfig', () => {
    const dirs: string[] = []
    afterEach(() => {
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    it('tells the machine\'s own values apart from what is in effect', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-inspect-'))
        dirs.push(dir)
        const env = { DSH_HOME: join(dir, 'dsh-home') } as NodeJS.ProcessEnv
        const overlayPath = managedDshOverlayPath(join(dir, 'agent-model-config'))
        mkdirSync(join(dir, 'agent-model-config'), { recursive: true })
        const dsh = fakeDsh()

        const before = await inspectDshModelConfig({ env, runDsh: dsh, overlayPath })
        expect(before).toMatchObject({
            supported: true, command: 'dsh', args: ['--profile', 'acp'], profile: 'acp', overlayActive: false,
            provider: 'deepseek-official', model: 'glm-5.3', ownModel: 'glm-5.3',
        })
        expect(before.models.map((entry) => entry.id)).toEqual(['glm-5.4', 'glm-5.3'])
        expect(JSON.stringify(before)).not.toContain('apiKey')

        await applyDshModelConfig({ config: HUB_CONFIG, env, runDsh: dsh, overlayPath, dryRun: false })
        const after = await inspectDshModelConfig({ env, runDsh: dsh, overlayPath })
        expect(after.overlayActive).toBe(true)
        expect(after).toMatchObject({ model: 'glm-5.4', baseURL: 'https://llm.example.com', ownModel: 'glm-5.3', ownBaseURL: null })
        expect(after.models.map((entry) => entry.id)).toEqual(['glm-5.4', 'glm-5.3-flash'])
        expect(after.ownModels.map((entry) => entry.id)).toEqual(['glm-5.4', 'glm-5.3'])
    })

    it('says why when dsh cannot be asked', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-inspect-'))
        dirs.push(dir)
        const inspected = await inspectDshModelConfig({ env: {}, runDsh: fakeDsh({ fail: 'dsh: command not found' }), overlayPath: join(dir, 'dsh-overlay.yml') })
        expect(inspected.supported).toBe(true)
        expect(inspected.error).toContain('command not found')
        expect(inspected.models).toEqual([])

        const custom = await inspectDshModelConfig({ env: { BERRY_DSH_ACP_COMMAND: '/opt/other-acp' }, runDsh: vi.fn(), overlayPath: join(dir, 'dsh-overlay.yml') })
        expect(custom.supported).toBe(false)
        expect(custom.note).toContain('custom DSH server')
    })
})

describe('withDshManagedModelConfigEnv', () => {
    const dirs: string[] = []
    afterEach(() => {
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    it('is the same environment until an overlay exists, then appends --patch to the launch arguments', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-env-'))
        dirs.push(dir)
        const env = { DSH_HOME: join(dir, 'dsh-home'), DEEPSEEK_API_KEY: 'sk-stays-untouched', BERRY_DSH_ACP_ARGS_JSON: '["--profile","acp"]' } as NodeJS.ProcessEnv
        const overlayPath = managedDshOverlayPath(join(dir, 'agent-model-config'))
        mkdirSync(join(dir, 'agent-model-config'), { recursive: true })

        expect(withDshManagedModelConfigEnv(env, overlayPath)).toBe(env)

        await applyDshModelConfig({ config: HUB_CONFIG, env, runDsh: fakeDsh(), overlayPath, dryRun: false })
        const scoped = withDshManagedModelConfigEnv(env, overlayPath)
        expect(scoped).not.toBe(env)
        expect(scoped.DEEPSEEK_API_KEY).toBe('sk-stays-untouched')
        expect(JSON.parse(scoped.BERRY_DSH_ACP_ARGS_JSON!)).toEqual(['--profile', 'acp', '--patch', overlayPath])
        // What a session would start:
        const launch = resolveDshLaunch(scoped)
        expect(launch.args).toEqual(['--profile', 'acp', '--patch', overlayPath])
        // The runner's own environment is unchanged.
        expect(env.BERRY_DSH_ACP_ARGS_JSON).toBe('["--profile","acp"]')

        rmSync(overlayPath)
        expect(withDshManagedModelConfigEnv(env, overlayPath)).toBe(env)
    })

    it('adds nothing for a custom server', () => {
        const env = { BERRY_DSH_ACP_COMMAND: '/opt/other-acp' } as NodeJS.ProcessEnv
        expect(withDshManagedModelConfigEnv(env, __filename)).toBe(env)
    })
})

describe('applyDshModelConfig with an overlay dsh cannot read any more', () => {
    const dirs: string[] = []
    afterEach(() => {
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    it('replaces the broken overlay instead of failing on it', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-broken-'))
        dirs.push(dir)
        const env = { DSH_HOME: join(dir, 'dsh-home') } as NodeJS.ProcessEnv
        const overlayPath = managedDshOverlayPath(join(dir, 'agent-model-config'))
        mkdirSync(join(dir, 'agent-model-config'), { recursive: true })
        const first = await applyDshModelConfig({ config: HUB_CONFIG, env, runDsh: fakeDsh(), overlayPath, dryRun: false })

        // Something else wrote garbage over the overlay; dsh refuses to start with it.
        writeFileSync(overlayPath, '{ this is: not a patch list\n')
        const strict = fakeDsh()
        const refusing: RunDsh = async (command, args, env) => {
            try {
                return await strict(command, args, env)
            } catch (error) {
                return { code: 1, stdout: '', stderr: `dsh: failed to read overlay: ${error instanceof Error ? error.message : String(error)}` }
            }
        }

        const healed = await applyDshModelConfig({ config: HUB_CONFIG, env, runDsh: refusing, overlayPath, dryRun: false, previous: first.state })

        expect(healed.result.state).toBe('synced')
        // dsh could not say what the broken overlay had in effect, so the change is
        // reported against the machine's own values, as it was at the first apply.
        expect(healed.result.changedKeys).toEqual(['llm-deepseek.baseURL', 'llm-deepseek.models', 'acp.model', 'agent-default-model.model'])
        expect((parse(readFileSync(overlayPath, 'utf8')) as Entry[]).map((entry) => entry.id)).toEqual(['llm-deepseek', 'acp', 'agent-default-model'])
        expect(healed.state?.fileHash).toBe(first.state?.fileHash)
        // The question "what is in effect now" failed and was answered from the machine's own
        // values; the candidate itself was still checked before it replaced the broken file.
        expect(strict.calls.some((args) => args.includes('--dump-config') && args.includes('--patch'))).toBe(true)
    })
})

describe('applyDshModelConfig where dsh cannot be started', () => {
    const dirs: string[] = []
    afterEach(() => {
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    it('says dsh is missing rather than failing, and writes nothing', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-missing-'))
        dirs.push(dir)
        const overlayPath = managedDshOverlayPath(join(dir, 'agent-model-config'))
        mkdirSync(join(dir, 'agent-model-config'), { recursive: true })
        // What starting a program that is not installed looks like.
        const missing: RunDsh = async () => { throw Object.assign(new Error('spawn dsh ENOENT'), { code: 'ENOENT' }) }

        const outcome = await applyDshModelConfig({ config: HUB_CONFIG, env: {}, runDsh: missing, overlayPath, dryRun: false })

        expect(outcome.result.state).toBe('unsupported')
        expect(outcome.result.note).toContain('nothing was applied for DSH')
        expect(outcome.state).toBeNull()
        expect(readdirSync(join(dir, 'agent-model-config'))).toEqual([])
    })

    it('still fails when dsh starts and then exits with an error', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-dsh-crash-'))
        dirs.push(dir)
        const overlayPath = managedDshOverlayPath(join(dir, 'agent-model-config'))
        mkdirSync(join(dir, 'agent-model-config'), { recursive: true })

        await expect(applyDshModelConfig({ config: HUB_CONFIG, env: {}, runDsh: fakeDsh({ fail: 'segmentation fault' }), overlayPath, dryRun: false }))
            .rejects.toThrow('dsh --dump-config failed (127): segmentation fault')
    })
})

