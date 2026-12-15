import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { desktopServiceCommand, parseRegistration, serviceManifest, startConfirmBudgetMs } from './desktopService'
import { version } from '../../package.json'
import { configuration } from '@/configuration'
import { configureRunnerInstallation, markRunnerStopped, readRunnerInstallation, runnerScope } from '@/runner/installation'

describe('startConfirmBudgetMs', () => {
    it('defaults to 50 polls', () => {
        expect(startConfirmBudgetMs({})).toBe(10_000)
    })
    it.each([
        ['600', 600], ['200', 200], ['100', 10_000], ['abc', 10_000], ['600.5', 10_000],
        ['600ms', 10_000], ['999999999', 600_000]
    ] as const)('parses %s', (value, expected) => {
        expect(startConfirmBudgetMs({ BERRY_DESKTOP_START_TIMEOUT_MS: value })).toBe(expected)
    })
})

describe('service path characters', () => {
    it.each(['\u007f', '\u0085', '\u200b', '\ufffe', '\uffff', '\ud800'])('rejects %j', character => {
        expect(() => serviceManifest('/bin/agent', `/tmp/x${character}`, '/home')).toThrow('Invalid service path')
    })
})

describe('desktop device boundary', () => {
    it('registers only the selected HTTPS or loopback Core, not an arbitrary auth endpoint', () => {
        const input = (url: string) => JSON.stringify({ url, token: 'demo:workspace' })
        expect(parseRegistration(input('https://core.example.com/')).apiUrl).toBe('https://core.example.com')
        expect(parseRegistration(input('http://127.0.0.1:3006')).apiUrl).toBe('http://127.0.0.1:3006')
        for (const url of ['http://example.com', 'http://localhost.host', 'https://user@host', 'https://host/path', 'https://host/?q=token']) {
            expect(() => parseRegistration(input(url))).toThrow()
        }
    })
    it('launches one headless kernel with a single escaped argument and no credentials', () => {
        const xml = serviceManifest('/Applications/Berry Bot.app/Contents/Helpers/berry-bot', '/tmp/a & b</string>', '/tmp/demo')
        expect(xml).toContain('<string>/tmp/a &amp; b&lt;/string&gt;</string>')
        expect(xml).toContain('<string>runner</string><string>start-sync</string>')
        expect(xml).toContain('<string>desktop</string>')
        expect(xml).not.toContain('CLI_API_TOKEN')
        expect(() => serviceManifest('/bin/agent', '/', '/home')).toThrow()
        expect(() => serviceManifest('/bin/agent', '/tmp/x\n', '/home')).toThrow()
    })
})

// Use a private HOME even when the suite is run directly on a developer's Mac.
const fixture = await vi.hoisted(async () => {
    const { mkdtempSync, realpathSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const home = realpathSync(mkdtempSync(`${tmpdir()}/desktop-service-`))
    vi.stubEnv('HOME', home)
    vi.stubEnv('BERRY_HOME', `${home}/berry`)
    vi.stubEnv('BERRY_AGENT_DISTRIBUTION', 'desktop')
    return { home, output: undefined as string | undefined, verifyDetached: false, binary: `${home}/Test.app/Contents/Helpers/berry-bot`, ctl: vi.fn<(action: string) => number>() }
})

vi.mock('node:os', async importOriginal => ({
    ...await importOriginal<typeof import('node:os')>(),
    homedir: () => fixture.home
}))

vi.mock('node:child_process', async importOriginal => {
    const actual = await importOriginal<typeof import('node:child_process')>()
    return {
        ...actual,
        spawnSync(binary: string, args: string[], options: import('node:child_process').SpawnSyncOptions) {
            if (fixture.verifyDetached && binary.startsWith(`${fixture.home}/berry/headless/`) && args[0] === '--version') {
                return { status: 0, stdout: `berry-bot version: ${version} (api v1)` }
            }
            if (binary === '/usr/bin/plutil') return actual.spawnSync(binary, args, options)
            if (binary === '/usr/bin/codesign') return { status: 0 }
            if (binary === '/bin/launchctl') {
                const status = fixture.ctl(args[0])
                if (args[0] !== 'print' || status !== 0 || !existsSync(plistPath)) return { status, stdout: '' }
                const result = actual.spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath], { encoding: 'utf8' })
                const manifest = JSON.parse(result.stdout)
                const argv = manifest.ProgramArguments.map((value: string) => `\t\t${value}`)
                const env = Object.entries(manifest.EnvironmentVariables).map(([k, v]) => `\t\t${k} => ${v}`)
                return { status, stdout: fixture.output ?? [
                    `\tpath = ${plistPath}`, `\tprogram = ${manifest.ProgramArguments[0]}`,
                    '\targuments = {', ...argv, '\t}', '\tenvironment = {', ...env, '\t}'
                ].join('\n') }
            }
            throw new Error('Unexpected executable')
        }
    }
})

vi.mock('@/runner/controlClient', () => ({
    checkIfRunnerRunningAndCleanupStaleState: async () => existsSync(configuration.runnerStateFile),
    stopRunner: async () => {
        markRunnerStopped()
        rmSync(configuration.runnerStateFile, { force: true })
    }
}))

const previousExitCode = process.exitCode
const previousExecPath = process.execPath
const plistPath = join(fixture.home, 'Library/LaunchAgents/com.berry.bot.device-agent.plist')
const invoke = (...commandArgs: string[]) => desktopServiceCommand.run({ args: [], commandArgs })

afterAll(() => {
    vi.unstubAllEnvs()
    rmSync(fixture.home, { recursive: true, force: true })
})

describe.runIf(process.platform === 'darwin')('desktop service transactions', () => {
    beforeEach(async () => {
        expect(configuration.happyHomeDir).toBe(join(fixture.home, 'berry'))
        mkdirSync(dirname(fixture.binary), { recursive: true })
        writeFileSync(fixture.binary, '')
        process.execPath = fixture.binary
        vi.spyOn(console, 'error').mockImplementation(() => {})
        vi.spyOn(console, 'log').mockImplementation(() => {})
        fixture.output = undefined
        fixture.ctl.mockReset().mockReturnValue(113)
        const machineId = 'test-machine'
        writeFileSync(configuration.settingsFile, JSON.stringify({ machineId, apiUrl: configuration.apiUrl, cliApiToken: configuration.cliApiToken }))
        await configureRunnerInstallation({ owner: 'desktop', scope: runnerScope(machineId), enabled: true, remoteAccess: true, expectedGeneration: 0 })
    })

    afterEach(() => {
        process.execPath = previousExecPath
        process.exitCode = previousExitCode
        vi.restoreAllMocks()
        rmSync(join(fixture.home, 'Library'), { recursive: true, force: true })
        rmSync(join(fixture.home, 'berry'), { recursive: true, force: true })
        mkdirSync(join(fixture.home, 'berry/logs'), { recursive: true })
    })

    it('retains the same registration from Headless to Desktop and back with no implicit restart', async () => {
        const scope = runnerScope('test-machine')
        const journal = `${configuration.runnerStateFile}.installation.json`
        rmSync(journal)
        await configureRunnerInstallation({ owner: 'headless', scope, enabled: true, remoteAccess: true, expectedGeneration: 0 })
        markRunnerStopped()
        await invoke('transfer')
        expect(readRunnerInstallation()).toMatchObject({ scope, owner: 'headless', desktopConsent: true })
        let loaded = false
        const startedWithArgv = ['runner', 'start-sync', '--workspace-root', fixture.home]
        fixture.ctl.mockImplementation(action => {
            if (action === 'print') return loaded ? 0 : 113
            if (action === 'bootstrap') {
                expect(loaded).toBe(false)
                expect(existsSync(plistPath)).toBe(true)
                loaded = true
                writeFileSync(configuration.runnerStateFile, JSON.stringify({
                    startedWithMachineId: 'test-machine', startedWithCliVersion: version, startedWithArgv,
                    startedWithApiUrl: configuration.apiUrl, startedWithVersionHandoffDisabled: true,
                    installationGeneration: readRunnerInstallation()!.generation
                }))
                return 0
            }
            if (action === 'bootout') { loaded = false; return 0 }
            throw new Error('Unexpected service operation')
        })
        vi.stubGlobal('Bun', { sleep: async () => {} })
        try {
            await invoke('start', '--workspace-root', fixture.home)
            expect(console.error).not.toHaveBeenCalled()
            expect(loaded).toBe(true)
            expect(readRunnerInstallation()).toMatchObject({ scope, owner: 'desktop', workspaceRoot: fixture.home })
            expect(existsSync(`${journal}.start-rollback`)).toBe(false)
            await invoke('stop')
            expect(loaded).toBe(false)
            expect(existsSync(plistPath)).toBe(false)
            fixture.verifyDetached = true
            await invoke('detach')
            expect(console.error).not.toHaveBeenCalled()
            expect(readRunnerInstallation()).toMatchObject({ scope, owner: 'headless' })
            expect(readRunnerInstallation()?.workspaceRoot).toBeUndefined()
            expect(existsSync(`${configuration.runnerStateFile}.stopped`)).toBe(true)
            expect(fixture.ctl.mock.calls.filter(([name]) => name === 'bootstrap')).toHaveLength(1)
        } finally { vi.unstubAllGlobals(); fixture.verifyDetached = false }
    })

    it('rejects / before starting the installation transaction', async () => {
        await invoke('start', '--workspace-root', '/')
        expect(console.error).toHaveBeenCalledWith('请重新选择有效的工作目录。')
        expect(fixture.ctl).not.toHaveBeenCalled()
    })

    it('leaves a foreign loaded service alone if its matching plist is missing', async () => {
        fixture.ctl.mockReturnValueOnce(0)
        await invoke('stop')
        expect(fixture.ctl.mock.calls.flat()).toEqual(['print'])
        expect(console.error).toHaveBeenCalledWith('未知的服务注册。')
    })

    it('redacts credentials and query parameters from legacy site settings', async () => {
        writeFileSync(configuration.settingsFile, JSON.stringify({ apiUrl: 'https://name:password@example.test/?token=secret' }))
        await invoke('status')
        expect(console.log).toHaveBeenCalledWith(expect.stringContaining('https://example.test'))
        expect(console.log).not.toHaveBeenCalledWith(expect.stringMatching(/password|secret/))
    })

    it('unloads only the managed service and verifies removal', async () => {
        mkdirSync(dirname(plistPath), { recursive: true })
        writeFileSync(plistPath, serviceManifest(fixture.binary, fixture.home, configuration.happyHomeDir), { mode: 0o600 })
        fixture.ctl.mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValueOnce(0)
        await invoke('stop')
        expect(fixture.ctl.mock.calls.flat()).toEqual(['print', 'print', 'bootout', 'print'])
        expect(console.error).not.toHaveBeenCalled()
    })

    it.each(['path', 'program', 'arguments', 'home', 'generation', 'ambiguous'])('refuses a loaded service with mismatched %s before stopping', async mismatch => {
        mkdirSync(dirname(plistPath), { recursive: true })
        const activation = '14040111-1111-4111-8111-111111111111'
        writeFileSync(plistPath, serviceManifest(fixture.binary, fixture.home, configuration.happyHomeDir, activation), { mode: 0o600 })
        fixture.output = [
            mismatch === 'path' ? `\t\tpath = ${plistPath}` : `\tpath = ${plistPath}`,
            mismatch === 'ambiguous' ? `\tpath = ${plistPath}` : '',
            `\tprogram = ${mismatch === 'program' ? '/other' : fixture.binary}`,
            '\targuments = {', `\t\t${fixture.binary}`, '\t\trunner', '\t\tstart-sync', '\t\t--workspace-root',
            `\t\t${mismatch === 'arguments' ? '/other' : fixture.home}`, '\t}', '\tenvironment = {',
            `\t\tBERRY_HOME => ${mismatch === 'home' ? '/other' : configuration.happyHomeDir}`,
            '\t\tBERRY_AGENT_DISTRIBUTION => desktop',
            `\t\tBERRY_DESKTOP_ACTIVATION => ${mismatch === 'generation' ? 'older' : activation}`, '\t}'
        ].join('\n')
        fixture.ctl.mockReturnValue(0)
        await invoke('stop')
        expect(fixture.ctl.mock.calls.flat()).toEqual(['print'])
        expect(console.error).toHaveBeenCalledWith('未知的服务注册。')
        expect(existsSync(plistPath)).toBe(true)
        expect(existsSync(`${configuration.runnerStateFile}.stopped`)).toBe(false)
    })

    it('never unloads a replacement plist during bootstrap rollback', async () => {
        fixture.ctl.mockImplementation(action => {
            if (action === 'print') return 113
            if (action === 'bootstrap') {
                writeFileSync(plistPath, serviceManifest(fixture.binary, fixture.home, configuration.happyHomeDir))
                return 5
            }
            throw new Error('Unexpected service operation')
        })
        await invoke('start', '--workspace-root', fixture.home)
        expect(fixture.ctl.mock.calls.flat()).toEqual(['print', 'bootstrap'])
        expect(existsSync(plistPath)).toBe(true)
        expect(existsSync(`${configuration.runnerStateFile}.installation.json.start-rollback`)).toBe(true)
        expect(console.log).not.toHaveBeenCalled()
    })

    it('preserves the plist and recovery journal when bootstrap and its verification fail', async () => {
        fixture.ctl.mockReturnValueOnce(113).mockReturnValueOnce(5).mockReturnValueOnce(1)
        await invoke('start', '--workspace-root', realpathSync(fixture.home))
        expect(fixture.ctl.mock.calls.flat()).toEqual(['print', 'bootstrap', 'print'])
        expect(existsSync(plistPath)).toBe(true)
        expect(existsSync(`${configuration.runnerStateFile}.installation.json.start-rollback`)).toBe(true)
        expect(console.log).not.toHaveBeenCalled()
        await invoke('stop')
        expect(existsSync(plistPath)).toBe(false)
        expect(readRunnerInstallation()?.generation).toBe(3)
    })

    it.each([['600', 3], ['invalid', 50]] as const)('polls every 200 ms for budget %s', async (budget, rounds) => {
        const sleep = vi.fn(async (_ms: number) => {})
        vi.stubGlobal('Bun', { sleep })
        vi.stubEnv('BERRY_DESKTOP_START_TIMEOUT_MS', budget)
        fixture.ctl.mockReturnValueOnce(113).mockReturnValueOnce(0)
        try {
            await invoke('start', '--workspace-root', fixture.home)
            expect(sleep).toHaveBeenCalledTimes(rounds)
            expect(sleep.mock.calls.every(([delay]) => delay === 200)).toBe(true)
            expect(console.error).toHaveBeenCalledWith('后台启动未确认，已停止本次交接，请核对设备状态。')
            expect(existsSync(plistPath)).toBe(false)
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('rejects a foreign label even when the expected string appears elsewhere', async () => {
        mkdirSync(dirname(plistPath), { recursive: true })
        writeFileSync(plistPath, serviceManifest(fixture.binary, '/com.berry.bot.device-agent', configuration.happyHomeDir)
            .replace('<string>com.berry.bot.device-agent</string>', '<string>other</string><key>Other</key><string>com.berry.bot.device-agent</string>'))
        await invoke('stop')
        expect(console.error).toHaveBeenCalledWith('未知的服务注册。')
        expect(existsSync(plistPath)).toBe(true)
        expect(fixture.ctl).not.toHaveBeenCalled()
    })

    it('checks the saved scope before stopping and does not regenerate a missing identity', async () => {
        writeFileSync(configuration.settingsFile, JSON.stringify({ machineId: 'different', cliApiToken: 'demo' }))
        await invoke('stop')
        expect(console.error).toHaveBeenCalledWith('本机身份与登记不符，已停止操作。')
        writeFileSync(configuration.settingsFile, JSON.stringify({ cliApiToken: 'demo' }))
        await invoke('start', '--workspace-root', fixture.home)
        expect(console.error).toHaveBeenCalledWith('已登记的设备标识缺失，请核对原有配置。')
        expect(fixture.ctl).not.toHaveBeenCalled()
    })

    it('removes a failed detach staging copy', async () => {
        markRunnerStopped()
        await invoke('detach')
        expect(readRunnerInstallation()?.owner).toBe('desktop')
        expect(readdirSync(join(configuration.happyHomeDir, 'headless'))).toEqual([])
    })
})
