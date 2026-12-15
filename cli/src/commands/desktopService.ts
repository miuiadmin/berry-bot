import { spawnSync } from 'node:child_process'
import { copyFileSync, constants, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { configuration } from '@/configuration'
import { readSettings, updateSettings, readRunnerState } from '@/persistence'
import { initializeToken } from '@/ui/tokenInit'
import { authAndSetupMachineIfNeeded } from '@/ui/auth'
import { checkIfRunnerRunningAndCleanupStaleState, stopRunner } from '@/runner/controlClient'
import { authorizeDesktopTransfer, readRunnerInstallation, withDesktopStart, rollbackInterruptedDesktopStart, runnerScope,
    transferRunnerInstallation, runnerManuallyStopped, withRunnerUpdate,
    acknowledgeDesktopUpdate } from '@/runner/installation'
import type { CommandDefinition } from './types'
import { version } from '../../package.json'

const label = 'com.berry.bot.device-agent'
const base = join(homedir(), 'Library', 'LaunchAgents')
const plist = join(base, label + '.plist')
const domain = `gui/${process.getuid?.()}`
const esc = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const registration = z.object({
    url: z.string().max(2048), token: z.string().min(1).max(2048).regex(/^\S+$/)
}).strict()

export function parseRegistration(text: string) {
    const { url, token } = registration.parse(JSON.parse(text))
    const core = new URL(url)
    if (core.username || core.password || core.search || core.hash || core.pathname !== '/' ||
        !(core.protocol === 'https:' || (core.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(core.hostname)))) {
        throw new Error('Invalid Core origin')
    }
    return { apiUrl: core.origin, cliApiToken: token }
}

const invalidPathCharacters = /[\p{Cc}\p{Cf}\p{Cs}\uFFFE\uFFFF]/u

export function serviceManifest(binary: string, root: string, home: string, activation?: string) {
    if ([binary, root, home].some(path => !isAbsolute(path) || invalidPathCharacters.test(path)) || root === '/') throw new Error('Invalid service path')
    const args = [binary, 'runner', 'start-sync', '--workspace-root', root]
    // launchd starts only the background agent. No credentials are put in the manifest or argv.
    return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${args.map(a => `<string>${esc(a)}</string>`).join('')}</array>
<key>EnvironmentVariables</key><dict>
<key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
<key>BERRY_HOME</key><string>${esc(home)}</string>
<key>BERRY_AGENT_DISTRIBUTION</key><string>desktop</string>
${activation ? `<key>BERRY_DESKTOP_ACTIVATION</key><string>${esc(activation)}</string>` : ''}
<key>BERRY_RUNNER_SUPERVISED</key><string>1</string>
<key>BERRY_DISABLE_VERSION_HANDOFF</key><string>1</string>
</dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>30</integer>
</dict></plist>`
}

function displayOrigin(raw?: string): string {
    if (!raw) return '默认地址'
    try {
        const url = new URL(raw)
        if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin
    } catch { /* never echo raw settings */ }
    return '地址无效'
}

const pollMs = 200

export function startConfirmBudgetMs(env: NodeJS.ProcessEnv = process.env): number {
    const value = env.BERRY_DESKTOP_START_TIMEOUT_MS ?? ''
    const ms = Number(value)
    return /^\d+$/.test(value) && ms >= pollMs ? Math.min(ms, 600_000) : 10_000
}

function launchctl(...args: string[]) {
    const result = spawnSync('/bin/launchctl', args, { encoding: 'utf8', timeout: 15_000 })
    if (result.error || result.status === null) throw new Error('系统服务操作结果未知，请核对后重试。')
    return result
}

type Registration = { args: string[]; activation?: string }

function serviceLoaded(expected?: Registration): boolean {
    const { status, stdout } = launchctl('print', `${domain}/${label}`)
    if (status === 113) return false // launchd: service not found; other failures are not absence.
    if (status !== 0) throw new Error('后台注册状态未知，请核对后重试。')
    // Read only top-level fields: a nested resource may also contain a path/program.
    const lines = stdout.split(/\r?\n/)
    const field = (name: string) => {
        const prefix = `\t${name} = `
        const matches = lines.filter(line => line.startsWith(prefix))
        return matches.length === 1 ? matches[0].slice(prefix.length) : undefined
    }
    const block = (name: string) => {
        const start = lines.indexOf(`\t${name} = {`)
        const end = lines.indexOf('\t}', start + 1)
        return start >= 0 && end > start && start === lines.lastIndexOf(`\t${name} = {`)
            ? lines.slice(start + 1, end).map(line => line.replace(/^\t\t/, '')) : []
    }
    const env = block('environment')
    const matches = (key: string, value: string) => {
        const entries = env.filter(line => line.startsWith(`${key} => `))
        return entries.length === 1 && entries[0] === `${key} => ${value}`
    }
    if (!expected || field('path') !== plist || field('program') !== expected.args[0]
        || JSON.stringify(block('arguments')) !== JSON.stringify(expected.args)
        || !matches('BERRY_HOME', configuration.happyHomeDir) || !matches('BERRY_AGENT_DISTRIBUTION', 'desktop')
        || (expected.activation ? !matches('BERRY_DESKTOP_ACTIVATION', expected.activation)
            : env.some(line => line.startsWith('BERRY_DESKTOP_ACTIVATION => ')))) {
        throw new Error('未知的服务注册。')
    }
    return true
}

function bundleBinary() {
    const path = realpathSync(process.execPath)
    if (!path.endsWith('.app/Contents/Helpers/berry-bot') || path.includes('/AppTranslocation/') || path.includes('/Volumes/')) {
        throw new Error('请先将 Berry Bot 安装到本机应用程序目录。')
    }
    if (spawnSync('/usr/bin/codesign', ['--verify', '--strict', path], { stdio: 'ignore' }).status !== 0) throw new Error('内置程序签名验证失败。')
    return path
}

function managedPlist(): Registration | undefined {
    const dir = lstatSync(base, { throwIfNoEntry: false })
    if (!dir) return undefined
    if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o022)) {
        throw new Error('请核对 LaunchAgents 目录及权限。')
    }
    const file = lstatSync(plist, { throwIfNoEntry: false })
    if (!file) return undefined
    if (!file.isFile() || file.uid !== dir.uid || (file.mode & 0o022)) throw new Error('未知的服务文件。')
    const parsed = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8', timeout: 5000 })
    const manifest: unknown = parsed.status === 0 ? JSON.parse(parsed.stdout) : null
    const managed = z.object({
        Label: z.literal(label),
        Program: z.never().optional(),
        ProgramArguments: z.tuple([
            z.string().endsWith('.app/Contents/Helpers/berry-bot').refine(isAbsolute),
            z.literal('runner'), z.literal('start-sync'), z.literal('--workspace-root'), z.string().refine(isAbsolute)
        ]),
        EnvironmentVariables: z.object({
            BERRY_HOME: z.literal(configuration.happyHomeDir), BERRY_AGENT_DISTRIBUTION: z.literal('desktop'),
            BERRY_DESKTOP_ACTIVATION: z.string().uuid().optional()
        })
    })
    const parsedManifest = managed.safeParse(manifest)
    if (!parsedManifest.success) throw new Error('未知的服务注册。')
    return { args: parsedManifest.data.ProgramArguments, activation: parsedManifest.data.EnvironmentVariables.BERRY_DESKTOP_ACTIVATION }
}

function unload(activation?: string) {
    const installed = managedPlist()
    if (activation && installed?.activation !== activation) throw new Error('服务已变化，请核对后重试。')
    if (serviceLoaded(installed)) {
        const result = launchctl('bootout', `${domain}/${label}`)
        if (result.status !== 0 || serviceLoaded(installed)) throw new Error('无法卸载后台注册，请复查。')
    }
    if (JSON.stringify(managedPlist()) !== JSON.stringify(installed)) throw new Error('服务已变化，请核对后重试。')
    if (installed) rmSync(plist)
}

async function run(args: string[]) {
    const [action, flag, root] = args
    if (process.platform !== 'darwin' || (action === 'start' ? args.length !== 3 || flag !== '--workspace-root' : args.length !== 1)) throw new Error('无效的服务操作。')
    if (action === 'start' && (!root || root === '/' || invalidPathCharacters.test(root) ||
        !statSync(root, { throwIfNoEntry: false })?.isDirectory() || realpathSync(root) !== root)) {
        throw new Error('请重新选择有效的工作目录。')
    }
    const state = readRunnerInstallation()
    const settings = await readSettings()
    const core = settings.apiUrl || settings.serverUrl || 'http://localhost:3006'
    if (action === 'status' || action === 'stop') {
        const running = await readRunnerState()
        // Lost credentials must not prevent a local stop, but conflicting identities must.
        if ((state && settings.machineId && settings.cliApiToken && runnerScope(settings.machineId, core, settings.cliApiToken) !== state.scope) ||
            (running?.startedWithMachineId && settings.machineId && running.startedWithMachineId !== settings.machineId) ||
            (running?.startedWithApiUrl && (settings.apiUrl || settings.serverUrl) && running.startedWithApiUrl !== core)) {
            throw new Error('本机身份与登记不符，已停止操作。')
        }
        if (action === 'status') {
            console.log(`服务归属：${state?.owner ?? (settings.machineId ? '已有设备，需确认归属' : '尚未登记')}\n设备 Core：${displayOrigin(settings.apiUrl ?? settings.serverUrl)}\n内置版本：${version}\n后台进程：${running && await checkIfRunnerRunningAndCleanupStaleState() ? `运行中 ${running.startedWithCliVersion}` : runnerManuallyStopped() ? '已手动停止' : '未运行或状态未知'}\n待处理更新：${state?.updateRequest ? state.updateRequest.version ?? '已请求检查' : '无'}`)
            return
        }
    }
    const binary = bundleBinary()
    if (action === 'register') {
        if (settings.cliApiToken || settings.machineId || state) throw new Error('已登记设备，请核对原有配置，不覆盖既有凭据。')
        try {
            const input = parseRegistration(await Bun.stdin.text())
            await updateSettings(old => {
                if (old.machineId || old.cliApiToken || old.extraHeaders || old.apiUrl || old.serverUrl) throw new Error('Existing profile')
                return { ...old, ...input, machineId: randomUUID() }
            })
        } catch { throw new Error('登记失败：请检查地址、设备令牌或已有配置。') }
        console.log('本机凭据已保存，尚未启动。请选择工作目录并确认是否允许远程操作。')
        return
    }
    if (action === 'review-update') {
        if (!state?.updateRequest) throw new Error('没有待受理的更新请求。')
        await withRunnerUpdate('desktop', async () => {
            const path = join(configuration.happyHomeDir, 'desktop-update-review.json')
            writeFileSync(path, JSON.stringify({ ...state.updateRequest, reviewedAt: Date.now() }), { mode: 0o600, flush: true })
            await acknowledgeDesktopUpdate(state.updateRequest!.id)
        })
        console.log('已受理更新检查。请核对发布页与当前构建，尚未安装或验证新版本。')
        return
    }
    if (action === 'stop') {
        if (state?.owner !== 'desktop') throw new Error('该设备不由桌面版管理。')
        await withRunnerUpdate('desktop', async () => {
            if (readRunnerInstallation()?.generation !== state.generation) throw new Error('服务已变化，请核对后重试。')
            serviceLoaded(managedPlist())
            await stopRunner()
            if (await checkIfRunnerRunningAndCleanupStaleState()) throw new Error('停止尚未确认。')
            unload()
            await rollbackInterruptedDesktopStart()
        })
        console.log('已停止桌面版的后台服务。')
        return
    }
    if (!settings.cliApiToken) throw new Error('请先登记本机设备凭据。')
    if (state && !settings.machineId) throw new Error('已登记的设备标识缺失，请核对原有配置。')
    await initializeToken()
    if (configuration.apiUrl !== core || configuration.cliApiToken !== settings.cliApiToken) {
        throw new Error('环境配置与已保存的设备凭据冲突。')
    }
    const machineId = settings.machineId || (await authAndSetupMachineIfNeeded()).machineId
    const scope = runnerScope(machineId)
    if (state && state.scope !== scope) throw new Error('本机身份与登记不符，已停止操作。')
    if (await checkIfRunnerRunningAndCleanupStaleState()) throw new Error('已有后台进程，保留现有服务和目录权限。交接前请在原管理器安全停机。')
    if (action === 'transfer') {
        if (state?.owner !== 'headless') throw new Error('未找到可接管的无头版登记。')
        await authorizeDesktopTransfer(scope, state.generation)
        console.log('已确认交接意图。请选目录启动，核验新服务后才完成交接。')
        return
    }
    if (action === 'detach') {
        if (!state || state.owner !== 'desktop' || !runnerManuallyStopped() || managedPlist() || serviceLoaded()) throw new Error('请先停止桌面后台服务。')
        const targetDir = join(configuration.happyHomeDir, 'headless', randomUUID())
        const target = join(targetDir, 'berry-bot')
        mkdirSync(targetDir, { recursive: true, mode: 0o700 })
        try {
            copyFileSync(binary, target, constants.COPYFILE_EXCL)
            await transferRunnerInstallation({ scope, to: 'headless', expectedGeneration: state.generation,
                confirmed: true, rollbackPath: binary, verify: async () => {
                    const check = spawnSync('/usr/bin/codesign', ['--verify', '--strict', target], { timeout: 10000 })
                    const probe = spawnSync(target, ['--version'], { encoding: 'utf8', timeout: 10000 })
                    return check.status === 0 && probe.status === 0 && probe.stdout.includes(`version: ${version} (`)
                } })
        } catch (error) {
            // A lock release can fail after ownership has already committed.
            if (readRunnerInstallation()?.owner === 'desktop') rmSync(targetDir, { recursive: true, force: true })
            throw error
        }
        console.log(`已移交独立无头版，设备身份保留。服务仍按要求停止。独立程序：${target}`)
        return
    }
    if (action !== 'start' || !root) throw new Error('请重新选择有效的工作目录。')
    const activation = randomUUID()
    let published = false
    const manifest = serviceManifest(binary, root, configuration.happyHomeDir, activation)
    if (state?.owner === 'headless' && !state.desktopConsent) throw new Error('已有独立安装，请先确认交接。')
    process.env.BERRY_AGENT_DISTRIBUTION = 'desktop'
    await withDesktopStart({ scope, generation: state?.generation ?? 0, root }, async generation => {
        unload()
        mkdirSync(base, { recursive: true, mode: 0o700 })
        const tmp = `${plist}.${randomUUID()}`
        try {
            writeFileSync(tmp, manifest, { mode: 0o600, flag: 'wx', flush: true })
            renameSync(tmp, plist)
            published = true
        } finally {
            rmSync(tmp, { force: true })
        }
        // A failed bootstrap may have taken effect. Leave the plist for the transaction's undo.
        if (launchctl('bootstrap', domain, plist).status !== 0) {
            throw new Error('后台服务注册失败。请检查系统登录项设置。')
        }
        const rounds = Math.floor(startConfirmBudgetMs() / pollMs)
        for (let i = 0; i < rounds; i++) {
            await Bun.sleep(pollMs)
            const current = await readRunnerState()
            if (current?.startedWithMachineId === machineId && current.startedWithCliVersion === version
                && current.startedWithApiUrl === core && current.startedWithVersionHandoffDisabled === true
                && 'installationGeneration' in current && current.installationGeneration === generation
                && JSON.stringify(current.startedWithArgv) === JSON.stringify(['runner', 'start-sync', '--workspace-root', root])
                && await checkIfRunnerRunningAndCleanupStaleState()) {
                const installed = managedPlist()
                if (installed?.activation !== activation || !serviceLoaded(installed)) {
                    throw new Error('服务已变化，请核对后重试。')
                }
                if (state?.updateRequest?.version === version) await acknowledgeDesktopUpdate(state.updateRequest.id)
                return
            }
        }
        throw new Error('后台启动未确认，已停止本次交接，请核对设备状态。')
    }, async () => { if (published) unload(activation) })
    console.log('后台进程已启动，请在设备列表核实与 Core 的连接。')
}

export const desktopServiceCommand: CommandDefinition = {
    name: 'desktop-service', requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        try { await run(commandArgs) } catch (error) {
            console.error(error instanceof Error ? error.message : '本机服务状态未知。')
            process.exitCode = 1
        }
    }
}
