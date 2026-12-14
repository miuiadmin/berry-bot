import { afterEach, describe, expect, it } from 'vitest'
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { utimesSync } from 'node:fs'
import { parse } from 'yaml'
import { fakeDsh, type FakeDshEntry } from '../test/fakeDsh'
import { atomicUpdateFile } from './atomicFile'
import { applyClaudeModelConfig } from './claudeWriter'
import { AgentModelConfigService } from './service'

describe('cli agentModelConfig', () => {
    const dirs: string[] = []

    function createTempDir(): string {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-cli-model-cfg-'))
        dirs.push(dir)
        return dir
    }

    afterEach(() => {
        while (dirs.length > 0) {
            rmSync(dirs.pop()!, { recursive: true, force: true })
        }
    })

    it('stays completely inert before first apply and never touches disk', async () => {
        const dir = createTempDir()
        const settingsPath = join(dir, 'claude-settings.json')
        const service = new AgentModelConfigService({
            baseDir: join(dir, 'agent-model-config'),
            claudeSettingsPath: settingsPath,
            runnerEnv: {},
        })

        expect(await service.getHeartbeatReport()).toBeUndefined()
        expect(existsSync(settingsPath)).toBe(false)
        expect(existsSync(join(dir, 'agent-model-config'))).toBe(false)
    })

    it('writes only managed keys, preserves token/permissions/hooks/modelSettings, deletes unset keys without null, creates 0600 backup, and invalidates model cache', async () => {
        const dir = createTempDir()
        const settingsPath = join(dir, 'settings.json')
        const fakeSecret = 'sk-test-secret-never-touch-123456'
        const original = {
            enabledPlugins: { myPlugin: true },
            env: {
                ANTHROPIC_AUTH_TOKEN: fakeSecret,
                ANTHROPIC_BASE_URL: 'https://old.example.com',
                ANTHROPIC_MODEL: 'old-model',
                CLAUDE_CODE_SUBAGENT_MODEL: 'old-subagent',
                CLAUDE_CODE_EFFORT_LEVEL: 'max',
                CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1',
            },
            model: 'sonnet',
            permissions: { allow: ['Bash(ls)'], deny: [] },
            hooks: { PreToolUse: [{ matcher: 'Bash' }] },
            modelSettings: {
                'glm-5.4': { autoCompactWindow: 900000 },
            },
        }
        writeFileSync(settingsPath, JSON.stringify(original, null, 2) + '\n', { mode: 0o600 })
        chmodSync(settingsPath, 0o600)

        let cacheInvalidations = 0
        const service = new AgentModelConfigService({
            baseDir: join(dir, 'agent-model-config'),
            claudeSettingsPath: settingsPath,
            runnerEnv: {},
            now: () => 1700000000000,
            onCacheInvalidate: () => { cacheInvalidations += 1 },
        })

        const response = await service.apply({
            revision: 1,
            profile: {
                claude: {
                    baseUrl: 'https://new.example.com',
                    model: 'glm-5.4[1m]',
                    // subagentModel intentionally omitted -> must be deleted, NOT set to null
                    aliases: {
                        opus: { model: 'glm-5.4[1m]', name: 'glm-5.4' },
                        haiku: { model: 'glm-5.3-flash[1m]', name: 'glm-5.3-flash' },
                    },
                },
            },
        })

        expect(response.ok).toBe(true)
        expect(response.flavors.claude?.state).toBe('synced')
        expect(cacheInvalidations).toBe(1)

        // Response and state must NEVER leak the secret token
        const stateText = readFileSync(join(dir, 'agent-model-config', 'state.json'), 'utf8')
        expect(stateText).not.toContain(fakeSecret)
        expect(JSON.stringify(response)).not.toContain(fakeSecret)

        const written = JSON.parse(readFileSync(settingsPath, 'utf8'))
        expect(written.env.ANTHROPIC_AUTH_TOKEN).toBe(fakeSecret)
        expect(written.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('max')
        expect(written.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS).toBe('1')
        expect(written.env.ANTHROPIC_BASE_URL).toBe('https://new.example.com')
        expect(written.env.ANTHROPIC_MODEL).toBe('glm-5.4[1m]')
        expect('CLAUDE_CODE_SUBAGENT_MODEL' in written.env).toBe(false)
        expect(written.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('glm-5.4[1m]')
        expect(written.env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME).toBe('glm-5.4')
        expect(written.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('glm-5.3-flash[1m]')
        expect(written.env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME).toBe('glm-5.3-flash')
        expect(written.permissions).toEqual(original.permissions)
        expect(written.hooks).toEqual(original.hooks)
        expect(written.modelSettings).toEqual(original.modelSettings)
        expect(written.model).toBe('sonnet')
        expect(Object.keys(written)).toEqual(Object.keys(original))

        // Backup created with 0o600
        const backupPath = response.flavors.claude?.backupPath
        expect(backupPath).toBeTruthy()
        expect(statSync(backupPath!).mode & 0o777).toBe(0o600)
        expect(JSON.parse(readFileSync(backupPath!, 'utf8'))).toEqual(original)

        // Heartbeat reports synced at revision 1
        expect(await service.getHeartbeatReport()).toEqual({
            revision: 1,
            appliedAt: 1700000000000,
            flavors: { claude: { state: 'synced' } },
        })
    })

    it('creates settings.json (0600) with only the managed keys when the machine has none, with no backup', async () => {
        const dir = createTempDir()
        const settingsPath = join(dir, 'fresh-home', '.claude', 'settings.json')
        const service = new AgentModelConfigService({
            baseDir: join(dir, 'agent-model-config'),
            claudeSettingsPath: settingsPath,
            runnerEnv: {},
        })

        const res = await service.apply({
            revision: 1,
            profile: { claude: { baseUrl: 'https://llm.example.com', model: 'glm-5.4[1m]' } },
        })

        expect(res.ok).toBe(true)
        expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual({
            env: { ANTHROPIC_BASE_URL: 'https://llm.example.com', ANTHROPIC_MODEL: 'glm-5.4[1m]' },
        })
        expect(statSync(settingsPath).mode & 0o777).toBe(0o600)
        expect(res.flavors.claude?.backupPath).toBeUndefined()
        expect(res.flavors.claude?.changedKeys).toEqual(['ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL'])

        // Applying nothing for Claude afterwards hands the keys back: the keys
        // are removed and the (now empty) env block stays.
        const cleared = await service.apply({ revision: 2, profile: {} })
        expect(cleared.ok).toBe(true)
        expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual({ env: {} })
        expect(cleared.flavors.claude?.changedKeys).toEqual(['ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL'])
    })

    it('does not write, back up, or bump the file when nothing would change', async () => {
        const dir = createTempDir()
        const settingsPath = join(dir, 'settings.json')
        const service = new AgentModelConfigService({
            baseDir: join(dir, 'agent-model-config'),
            claudeSettingsPath: settingsPath,
            runnerEnv: {},
        })
        await service.apply({ revision: 1, profile: { claude: { baseUrl: 'https://llm.example.com' } } })
        const before = statSync(settingsPath)
        const beforeText = readFileSync(settingsPath, 'utf8')

        const again = await service.apply({ revision: 2, profile: { claude: { baseUrl: 'https://llm.example.com' } } })

        expect(again.ok).toBe(true)
        expect(again.flavors.claude?.changedKeys).toEqual([])
        expect(readFileSync(settingsPath, 'utf8')).toBe(beforeText)
        expect(statSync(settingsPath).mtimeMs).toBe(before.mtimeMs)
        // The file was created by the first apply, so nothing was ever backed up; the no-op adds none.
        const backupDir = join(dir, 'agent-model-config', 'backups')
        expect(existsSync(backupDir) ? readdirSync(backupDir) : []).toEqual([])
    })

    it('keeps the very first bytes of the user\'s settings.json forever, across many later saves', async () => {
        const dir = createTempDir()
        const settingsPath = join(dir, 'settings.json')
        const original = JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'sk-user-original' }, permissions: { allow: ['Bash(ls:*)'] } }, null, 2) + '\n'
        writeFileSync(settingsPath, original)
        const service = new AgentModelConfigService({
            baseDir: join(dir, 'agent-model-config'),
            claudeSettingsPath: settingsPath,
            runnerEnv: {},
        })

        // Eight saves: more than the five rotating backups, so the oldest rotating copy of the original is gone.
        for (let revision = 1; revision <= 8; revision += 1) {
            const res = await service.apply({ revision, profile: { claude: { baseUrl: `https://gw-${revision}.example.com`, model: `model-${revision}` } } })
            expect(res.ok).toBe(true)
        }

        const backups = join(dir, 'agent-model-config', 'backups', 'claude')
        const rotating = readdirSync(backups).filter((name) => name.endsWith('.bak'))
        expect(rotating.length).toBeLessThanOrEqual(5)
        const firstDir = join(backups, 'first-write')
        const firstCopies = readdirSync(firstDir).filter((name) => name.endsWith('.orig'))
        expect(firstCopies).toHaveLength(1)
        const firstPath = join(firstDir, firstCopies[0]!)
        expect(readFileSync(firstPath, 'utf8')).toBe(original)
        expect(statSync(firstPath).mode & 0o777).toBe(0o600)
        // The original file still holds what the user wrote there themselves.
        expect(JSON.parse(readFileSync(firstPath, 'utf8')).permissions).toEqual({ allow: ['Bash(ls:*)'] })
    })

    it('refuses to resolve the real Claude settings path inside a test runner', async () => {
        const dir = createTempDir()
        const service = new AgentModelConfigService({ baseDir: join(dir, 'agent-model-config'), runnerEnv: {} })
        const res = await service.apply({ revision: 1, profile: { claude: { baseUrl: 'https://llm.example.com' } } })
        // Reported as a failed apply for that flavor; nothing was written anywhere.
        expect(res.ok).toBe(false)
        expect(res.flavors.claude?.state).toBe('error')
        expect(res.flavors.claude?.error).toContain('explicit claudeSettingsPath')
        expect(res.flavors.claude?.files).toEqual([])
    })

    it('detects semantic drift on managed keys, ignores unmanaged edits, and flags credential swaps', async () => {
        const dir = createTempDir()
        const settingsPath = join(dir, 'settings.json')
        writeFileSync(settingsPath, JSON.stringify({
            env: { ANTHROPIC_AUTH_TOKEN: 'sk-first-token' },
            permissions: { allow: [] },
        }, null, 2))

        const service = new AgentModelConfigService({
            baseDir: join(dir, 'agent-model-config'),
            claudeSettingsPath: settingsPath,
            runnerEnv: {},
        })

        await service.apply({
            revision: 1,
            profile: { claude: { baseUrl: 'https://llm.example.com', model: 'glm-5.4[1m]' } },
        })

        // Edit an unmanaged field (like Claude Code updating permissions) -> still synced!
        const after = JSON.parse(readFileSync(settingsPath, 'utf8'))
        after.permissions.allow.push('Read')
        writeFileSync(settingsPath, JSON.stringify(after, null, 2))
        expect((await service.getHeartbeatReport())?.flavors.claude?.state).toBe('synced')

        // Edit a managed key + swap token (like cc-switch switching presets) -> drifted + credentialChanged!
        after.env.ANTHROPIC_BASE_URL = 'https://other-provider.example.com'
        after.env.ANTHROPIC_AUTH_TOKEN = 'sk-second-token'
        writeFileSync(settingsPath, JSON.stringify(after, null, 2))
        const driftReport = await service.getHeartbeatReport()
        expect(driftReport?.flavors.claude).toEqual({
            state: 'drifted',
            driftedKeys: ['ANTHROPIC_BASE_URL'],
            credentialChanged: true,
        })
    })

    it('reports envConflicts when runner process.env has a different value for a managed key', async () => {
        const dir = createTempDir()
        const settingsPath = join(dir, 'settings.json')
        const service = new AgentModelConfigService({
            baseDir: join(dir, 'agent-model-config'),
            claudeSettingsPath: settingsPath,
            runnerEnv: { ANTHROPIC_BASE_URL: 'https://legacy-env.example.com' },
        })

        const res = await service.apply({
            revision: 1,
            profile: { claude: { baseUrl: 'https://hub.example.com' } },
        })
        expect(res.ok).toBe(true)
        expect(res.flavors.claude?.state).toBe('conflict')
        expect(res.flavors.claude?.envConflicts).toEqual(['ANTHROPIC_BASE_URL'])
    })

    it('supports dryRun without creating backups or writing to disk', async () => {
        const dir = createTempDir()
        const settingsPath = join(dir, 'settings.json')
        writeFileSync(settingsPath, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://old.example.com' } }, null, 2))
        const beforeRaw = readFileSync(settingsPath, 'utf8')

        const service = new AgentModelConfigService({
            baseDir: join(dir, 'agent-model-config'),
            claudeSettingsPath: settingsPath,
            runnerEnv: {},
        })

        const res = await service.apply({
            revision: 1,
            dryRun: true,
            profile: { claude: { baseUrl: 'https://new.example.com' } },
        })
        expect(res.ok).toBe(true)
        expect(res.dryRun).toBe(true)
        expect(res.flavors.claude?.changedKeys).toEqual(['ANTHROPIC_BASE_URL'])
        expect(readFileSync(settingsPath, 'utf8')).toBe(beforeRaw)
        expect(await service.getHeartbeatReport()).toBeUndefined()
    })

    it('fails closed on invalid JSON, non-object env, dangling symlinks, and TOCTOU races', async () => {
        const dir = createTempDir()

        // Invalid JSON
        const badJsonPath = join(dir, 'bad.json')
        writeFileSync(badJsonPath, '{ not json')
        await expect(applyClaudeModelConfig({
            config: { baseUrl: 'https://llm.example.com' },
            backupBaseDir: join(dir, 'backups'),
            settingsPath: badJsonPath,
            runnerEnv: {},
        })).rejects.toThrow('Cannot parse Claude settings.json')

        // Non-object env
        const badEnvPath = join(dir, 'bad-env.json')
        writeFileSync(badEnvPath, JSON.stringify({ env: ['nope'] }))
        await expect(applyClaudeModelConfig({
            config: { baseUrl: 'https://llm.example.com' },
            backupBaseDir: join(dir, 'backups'),
            settingsPath: badEnvPath,
            runnerEnv: {},
        })).rejects.toThrow('"env" field must be an object')

        // Dangling symlink
        const danglingLink = join(dir, 'dangling.json')
        symlinkSync(join(dir, 'does-not-exist.json'), danglingLink)
        await expect(applyClaudeModelConfig({
            config: { baseUrl: 'https://llm.example.com' },
            backupBaseDir: join(dir, 'backups'),
            settingsPath: danglingLink,
            runnerEnv: {},
        })).rejects.toThrow('dangling symlink')

        // Regular symlink -> writes through to target regular file
        const realTarget = join(dir, 'real-settings.json')
        const linkPath = join(dir, 'link-settings.json')
        writeFileSync(realTarget, JSON.stringify({ env: {} }, null, 2))
        symlinkSync(realTarget, linkPath)
        const symlinkOutcome = await applyClaudeModelConfig({
            config: { baseUrl: 'https://symlink.example.com' },
            backupBaseDir: join(dir, 'backups'),
            settingsPath: linkPath,
            runnerEnv: {},
            onCacheInvalidate: () => {},
        })
        expect(symlinkOutcome.result.state).toBe('synced')
        expect(JSON.parse(readFileSync(realTarget, 'utf8')).env.ANTHROPIC_BASE_URL).toBe('https://symlink.example.com')

        // TOCTOU race -> aborts without overwriting concurrent writer
        const toctouPath = join(dir, 'toctou.json')
        writeFileSync(toctouPath, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://v1.example.com' } }))
        await expect(applyClaudeModelConfig({
            config: { baseUrl: 'https://v2.example.com' },
            backupBaseDir: join(dir, 'backups'),
            settingsPath: toctouPath,
            runnerEnv: {},
            beforeToctouCheckForTests: () => {
                writeFileSync(toctouPath, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://concurrent.example.com' } }))
            },
        })).rejects.toThrow('TOCTOU')
        expect(JSON.parse(readFileSync(toctouPath, 'utf8')).env.ANTHROPIC_BASE_URL).toBe('https://concurrent.example.com')
    })

    it('restores original file when post-write verification fails and caps backups at 5', async () => {
        const dir = createTempDir()
        const filePath = join(dir, 'target.json')
        const backupDir = join(dir, 'backups')
        writeFileSync(filePath, '{"keep":true}\n')

        await expect(atomicUpdateFile({
            filePath,
            backupDir,
            transform: () => ({
                nextText: '{"corrupted":true}\n',
                changed: true,
                verify: () => { throw new Error('verify boom') },
                meta: null,
            }),
        })).rejects.toThrow('verify boom')
        expect(readFileSync(filePath, 'utf8')).toBe('{"keep":true}\n')

        // 7 writes -> at most 5 backups retained
        for (let i = 0; i < 7; i++) {
            await atomicUpdateFile({
                filePath,
                backupDir,
                maxBackups: 5,
                transform: () => ({
                    nextText: JSON.stringify({ n: i }) + '\n',
                    changed: true,
                    verify: () => {},
                    meta: null,
                }),
            })
        }
        const baks = readdirSync(backupDir).filter((name) => name.endsWith('.bak'))
        expect(baks.length).toBeLessThanOrEqual(5)
    })
})

describe('AgentModelConfigService with Claude and DSH', () => {
    const dirs: string[] = []
    const FAKE_TOKEN = 'sk-service-test-token'
    const HUB_DSH = {
        baseUrl: 'https://llm.example.com',
        defaultModel: 'glm-5.4',
        models: [{ id: 'glm-5.4', name: 'GLM-5.4' }, { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' }],
    }
    /** A dsh that must not be started. */
    const never = async (): Promise<never> => { throw new Error('dsh must not be started here') }
    const at = (path: string, seconds: number) => utimesSync(path, seconds, seconds)

    function sandbox(extraEnv: NodeJS.ProcessEnv = {}) {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-cli-model-both-'))
        dirs.push(dir)
        const settingsPath = join(dir, '.claude', 'settings.json')
        mkdirSync(join(dir, '.claude'), { recursive: true })
        writeFileSync(settingsPath, JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: FAKE_TOKEN }, permissions: { allow: [] } }, null, 2) + '\n')
        return { dir, settingsPath, env: { DSH_HOME: join(dir, 'dsh-home'), ...extraEnv } as NodeJS.ProcessEnv }
    }
    const overlayOf = (dir: string) => join(dir, 'agent-model-config', 'dsh-overlay.yml')

    afterEach(() => {
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    it('applies both flavors and reports both on the heartbeat', async () => {
        const { dir, settingsPath, env } = sandbox()
        const service = new AgentModelConfigService({ baseDir: join(dir, 'agent-model-config'), claudeSettingsPath: settingsPath, runnerEnv: env, runDsh: fakeDsh() })

        const res = await service.apply({ revision: 1, profile: { claude: { baseUrl: 'https://llm.example.com', model: 'glm-5.4[1m]' }, dsh: HUB_DSH } })

        expect(res.ok).toBe(true)
        expect(res.flavors.claude).toMatchObject({ state: 'synced', changedKeys: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL'] })
        expect(res.flavors.dsh).toMatchObject({ state: 'synced', changedKeys: ['llm-deepseek.baseURL', 'llm-deepseek.models', 'acp.model', 'agent-default-model.model'] })
        expect(existsSync(overlayOf(dir))).toBe(true)
        expect(JSON.parse(readFileSync(settingsPath, 'utf8')).env.ANTHROPIC_AUTH_TOKEN).toBe(FAKE_TOKEN)

        const report = await service.getHeartbeatReport()
        expect(report).toMatchObject({ revision: 1, flavors: { claude: { state: 'synced' }, dsh: { state: 'synced' } } })
        const stateText = readFileSync(join(dir, 'agent-model-config', 'state.json'), 'utf8')
        expect(stateText).not.toContain(FAKE_TOKEN)
        expect(JSON.parse(stateText).dsh.hubBaseUrl).toBe('https://llm.example.com')
    })

    it('never starts dsh for a configuration that has nothing for DSH', async () => {
        const { dir, settingsPath, env } = sandbox()
        const service = new AgentModelConfigService({ baseDir: join(dir, 'agent-model-config'), claudeSettingsPath: settingsPath, runnerEnv: env, runDsh: never })

        const res = await service.apply({ revision: 1, profile: { claude: { model: 'glm-5.4[1m]' } } })

        expect(res.ok).toBe(true)
        expect(res.flavors.dsh).toBeUndefined()
        expect((await service.getHeartbeatReport())?.flavors.dsh).toBeUndefined()
    })

    it('a dry run of both flavors writes nothing and is not remembered', async () => {
        const { dir, settingsPath, env } = sandbox()
        const service = new AgentModelConfigService({ baseDir: join(dir, 'agent-model-config'), claudeSettingsPath: settingsPath, runnerEnv: env, runDsh: fakeDsh() })

        const res = await service.apply({ revision: 7, dryRun: true, profile: { claude: { baseUrl: 'https://llm.example.com' }, dsh: HUB_DSH } })

        expect(res).toMatchObject({ ok: true, revision: 7, dryRun: true })
        expect(res.flavors.claude?.changedKeys).toEqual(['ANTHROPIC_BASE_URL'])
        expect(res.flavors.dsh?.changedKeys).toHaveLength(4)
        expect(existsSync(join(dir, 'agent-model-config'))).toBe(false)
        expect(JSON.parse(readFileSync(settingsPath, 'utf8')).env.ANTHROPIC_BASE_URL).toBeUndefined()
        expect(await service.getHeartbeatReport()).toBeUndefined()
    })

    it('when one flavor fails nothing is remembered; the heartbeat says so and a retry heals it', async () => {
        const { dir, settingsPath, env } = sandbox()
        const base = { baseDir: join(dir, 'agent-model-config'), claudeSettingsPath: settingsPath, runnerEnv: env }
        await new AgentModelConfigService({ ...base, runDsh: fakeDsh() }).apply({ revision: 1, profile: { claude: { model: 'v1-model' }, dsh: HUB_DSH } })

        const failing = new AgentModelConfigService({ ...base, runDsh: fakeDsh({ fail: 'dsh: command not found' }) })
        const res = await failing.apply({ revision: 2, profile: { claude: { model: 'v2-model' }, dsh: { ...HUB_DSH, defaultModel: 'glm-5.3-flash' } } })

        expect(res.ok).toBe(false)
        expect(res.flavors.claude?.state).toBe('synced')
        expect(res.flavors.dsh).toMatchObject({ state: 'error', changedKeys: [] })
        expect(res.error).toContain('command not found')
        // Claude's file already holds v2; the remembered revision is still v1.
        expect(JSON.parse(readFileSync(settingsPath, 'utf8')).env.ANTHROPIC_MODEL).toBe('v2-model')
        expect(JSON.parse(readFileSync(join(dir, 'agent-model-config', 'state.json'), 'utf8')).revision).toBe(1)
        const between = await failing.getHeartbeatReport()
        expect(between?.revision).toBe(1)
        expect(between?.flavors.claude).toMatchObject({ state: 'drifted', driftedKeys: ['ANTHROPIC_MODEL'] })
        expect(between?.flavors.dsh).toMatchObject({ state: 'synced' })
        // The DSH overlay from v1 is untouched by the failed v2.
        expect((parse(readFileSync(overlayOf(dir), 'utf8')) as FakeDshEntry[]).find((entry) => entry.id === 'acp')?.config?.model).toBe('glm-5.4')

        const healed = await new AgentModelConfigService({ ...base, runDsh: fakeDsh() }).apply({ revision: 2, profile: { claude: { model: 'v2-model' }, dsh: { ...HUB_DSH, defaultModel: 'glm-5.3-flash' } } })
        expect(healed.ok).toBe(true)
        expect(healed.flavors.dsh?.changedKeys).toEqual(['acp.model', 'agent-default-model.model'])
        expect(await new AgentModelConfigService({ ...base, runDsh: never }).getHeartbeatReport()).toMatchObject({ revision: 2, flavors: { claude: { state: 'synced' }, dsh: { state: 'synced' } } })
    })

    it('a machine where dsh is a custom server reports that without failing', async () => {
        const { dir, settingsPath, env } = sandbox({ BERRY_DSH_ACP_COMMAND: '/opt/other-acp' })
        const service = new AgentModelConfigService({ baseDir: join(dir, 'agent-model-config'), claudeSettingsPath: settingsPath, runnerEnv: env, runDsh: never })

        const res = await service.apply({ revision: 1, profile: { claude: { model: 'glm-5.4[1m]' }, dsh: HUB_DSH } })

        expect(res.ok).toBe(true)
        expect(res.flavors.dsh).toMatchObject({ state: 'unsupported' })
        expect(res.flavors.dsh?.note).toContain('custom DSH server')
        expect(existsSync(overlayOf(dir))).toBe(false)
        expect((await service.getHeartbeatReport())?.flavors.dsh).toBeUndefined()
    })

    it('keeps Claude working on a machine where dsh cannot be started', async () => {
        const { dir, settingsPath, env } = sandbox()
        const noDsh = async () => { throw Object.assign(new Error('spawn dsh ENOENT'), { code: 'ENOENT' }) }
        const service = new AgentModelConfigService({ baseDir: join(dir, 'agent-model-config'), claudeSettingsPath: settingsPath, runnerEnv: env, runDsh: noDsh })

        const res = await service.apply({ revision: 1, profile: { claude: { model: 'glm-5.4[1m]' }, dsh: HUB_DSH } })

        // Not a failed push: the hub will not retry it, and Claude's result is remembered.
        expect(res.ok).toBe(true)
        expect(res.flavors.claude).toMatchObject({ state: 'synced' })
        expect(res.flavors.dsh).toMatchObject({ state: 'unsupported' })
        expect(JSON.parse(readFileSync(join(dir, 'agent-model-config', 'state.json'), 'utf8'))).toMatchObject({ revision: 1, claude: { managedEnv: { ANTHROPIC_MODEL: 'glm-5.4[1m]' } } })
        expect(JSON.parse(readFileSync(join(dir, 'agent-model-config', 'state.json'), 'utf8')).dsh).toBeUndefined()
        expect(await service.getHeartbeatReport()).toMatchObject({ revision: 1, flavors: { claude: { state: 'synced' } } })
    })

    it('names a DEEPSEEK_BASE_URL in the runner environment that differs from the hub endpoint', async () => {
        const { dir, settingsPath, env } = sandbox({ DEEPSEEK_BASE_URL: 'https://env-endpoint.example.com', DEEPSEEK_API_KEY: 'sk-must-not-be-copied' })
        const service = new AgentModelConfigService({ baseDir: join(dir, 'agent-model-config'), claudeSettingsPath: settingsPath, runnerEnv: env, runDsh: fakeDsh() })

        const res = await service.apply({ revision: 1, profile: { dsh: HUB_DSH } })

        expect(res.flavors.dsh).toMatchObject({ state: 'synced', envConflicts: ['DEEPSEEK_BASE_URL'] })
        expect((await service.getHeartbeatReport())?.flavors.dsh).toMatchObject({ state: 'synced', envConflicts: ['DEEPSEEK_BASE_URL'] })
        const stateText = readFileSync(join(dir, 'agent-model-config', 'state.json'), 'utf8')
        expect(stateText).not.toContain('sk-must-not-be-copied')
        expect(readFileSync(overlayOf(dir), 'utf8')).not.toContain('sk-must-not-be-copied')
    })

    it('reports an edited overlay as drift without starting dsh, and reapply fixes it', async () => {
        const { dir, settingsPath, env } = sandbox()
        const options = { baseDir: join(dir, 'agent-model-config'), claudeSettingsPath: settingsPath, runnerEnv: env }
        const applied = new AgentModelConfigService({ ...options, runDsh: fakeDsh() })
        await applied.apply({ revision: 1, profile: { dsh: HUB_DSH } })

        const edited = parse(readFileSync(overlayOf(dir), 'utf8')) as FakeDshEntry[]
        edited.find((entry) => entry.id === 'acp')!.config!.model = 'hand-edited'
        writeFileSync(overlayOf(dir), JSON.stringify(edited))
        const checker = new AgentModelConfigService({ ...options, runDsh: never })
        expect((await checker.getHeartbeatReport())?.flavors.dsh).toMatchObject({ state: 'drifted', driftedKeys: ['overlay'] })

        const reapplied = new AgentModelConfigService({ ...options, runDsh: fakeDsh() })
        await reapplied.apply({ revision: 1, force: true, profile: { dsh: HUB_DSH } })
        expect((await reapplied.getHeartbeatReport())?.flavors.dsh).toMatchObject({ state: 'synced' })
    })

    it('inspect tells both flavors without a credential value', async () => {
        const { dir, settingsPath, env } = sandbox()
        const service = new AgentModelConfigService({ baseDir: join(dir, 'agent-model-config'), claudeSettingsPath: settingsPath, runnerEnv: env, runDsh: fakeDsh() })
        await service.apply({ revision: 1, profile: { claude: { baseUrl: 'https://llm.example.com' }, dsh: HUB_DSH } })

        const inspected = await service.inspect()

        expect(inspected.claude).toMatchObject({
            exists: true,
            filePath: settingsPath,
            managedEnv: { ANTHROPIC_BASE_URL: 'https://llm.example.com' },
            credentialPresent: true,
        })
        expect(inspected.dsh).toMatchObject({
            supported: true,
            overlayActive: true,
            model: 'glm-5.4',
            baseURL: 'https://llm.example.com',
            ownModel: 'glm-5.3',
            ownBaseURL: null,
        })
        expect(inspected.dsh?.models.map((entry) => entry.id)).toEqual(['glm-5.4', 'glm-5.3-flash'])
        expect(inspected.dsh?.ownModels.map((entry) => entry.id)).toEqual(['glm-5.4', 'glm-5.3'])
        expect(JSON.stringify(inspected)).not.toContain(FAKE_TOKEN)
    })
})
