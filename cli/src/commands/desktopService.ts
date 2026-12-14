import { spawnSync } from 'node:child_process'
import { copyFileSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
    transferRunnerInstallation, runnerManuallyStopped, markRunnerStopped, withRunnerUpdate,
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

export function serviceManifest(binary: string, root: string, home: string) {
    if ([binary, root, home].some(path => !isAbsolute(path) || /[\x00-\x1f]/.test(path)) || root === '/') throw new Error('Invalid service path')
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
<key>BERRY_RUNNER_SUPERVISED</key><string>1</string>
<key>BERRY_DISABLE_VERSION_HANDOFF</key><string>1</string>
</dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>30</integer>
</dict></plist>`
}

function launchctl(...args: string[]) {
    return spawnSync('/bin/launchctl', args, { stdio: 'ignore', timeout: 15_000 }).status === 0
}

function bundleBinary() {
    const path = realpathSync(process.execPath)
    if (!path.endsWith('.app/Contents/Helpers/berry-bot') || path.includes('/AppTranslocation/') || path.includes('/Volumes/')) {
        throw new Error('请先将 Berry Bot 安装到本机应用程序目录。')
    }
    if (spawnSync('/usr/bin/codesign', ['--verify', '--strict', path], { stdio: 'ignore' }).status !== 0) throw new Error('内置程序签名验证失败。')
    return path
}

function unload() {
    if (!existsSync(plist)) return
    if (!readFileSync(plist, 'utf8').includes(`<string>${label}</string>`)) throw new Error('未知的服务注册。')
    if (launchctl('print', `${domain}/${label}`) && !launchctl('bootout', `${domain}/${label}`)) throw new Error('无法卸载后台注册，请复查。')
    rmSync(plist)
}

async function run(args: string[]) {
    const [action, flag, root] = args
    if (process.platform !== 'darwin' || (action === 'start' ? args.length !== 3 || flag !== '--workspace-root' : args.length !== 1)) throw new Error('无效的服务操作。')
    const state = readRunnerInstallation()
    const settings = await readSettings()
    if (action === 'status') {
        const running = await readRunnerState()
        console.log(`服务归属：${state?.owner ?? (settings.machineId ? '已有设备，需确认归属' : '尚未登记')}\n设备 Core：${settings.apiUrl ?? settings.serverUrl ?? '默认地址'}\n内置版本：${version}\n后台进程：${running && await checkIfRunnerRunningAndCleanupStaleState() ? `运行中 ${running.startedWithCliVersion}` : runnerManuallyStopped() ? '已手动停止' : '未运行或状态未知'}\n待处理更新：${state?.updateRequest ? state.updateRequest.version ?? '已请求检查' : '无'}`)
        return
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
            await stopRunner()
            if (await checkIfRunnerRunningAndCleanupStaleState()) throw new Error('停止尚未确认。')
            unload()
            await rollbackInterruptedDesktopStart()
        })
        console.log('已停止桌面版的后台服务。')
        return
    }
    if (!settings.cliApiToken) throw new Error('请先登记本机设备凭据。')
    await initializeToken()
    const { machineId } = await authAndSetupMachineIfNeeded()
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
        if (!state || state.owner !== 'desktop' || !runnerManuallyStopped() || existsSync(plist)) throw new Error('请先停止桌面后台服务。')
        const targetDir = join(configuration.happyHomeDir, 'headless', randomUUID())
        const target = join(targetDir, 'berry-bot')
        mkdirSync(targetDir, { recursive: true, mode: 0o700 })
        copyFileSync(binary, target, constants.COPYFILE_EXCL)
        await transferRunnerInstallation({ scope, to: 'headless', expectedGeneration: state.generation,
            confirmed: true, rollbackPath: binary, verify: async () => {
                const check = spawnSync('/usr/bin/codesign', ['--verify', '--strict', target], { timeout: 10000 })
                const probe = spawnSync(target, ['--version'], { encoding: 'utf8', timeout: 10000 })
                return check.status === 0 && probe.status === 0 && probe.stdout.includes(`version: ${version} (`)
            } })
        console.log(`已移交独立无头版，设备身份保留。服务仍按要求停止。独立程序：${target}`)
        return
    }
    if (action !== 'start' || !root || !statSync(root).isDirectory() || realpathSync(root) !== root) throw new Error('请重新选择有效的工作目录。')
    const manifest = serviceManifest(binary, root, configuration.happyHomeDir)
    if (state?.owner === 'headless' && !state.desktopConsent) throw new Error('已有独立安装，请先确认交接。')
    process.env.BERRY_AGENT_DISTRIBUTION = 'desktop'
    await withDesktopStart({ scope, generation: state?.generation ?? 0, root }, async generation => {
        unload()
        mkdirSync(base, { recursive: true, mode: 0o700 })
        const tmp = `${plist}.${randomUUID()}`
        writeFileSync(tmp, manifest, { mode: 0o600, flag: 'wx' })
        renameSync(tmp, plist)
        if (!launchctl('bootstrap', domain, plist)) {
            markRunnerStopped()
            rmSync(plist, { force: true })
            throw new Error('后台服务注册失败。请检查系统登录项设置。')
        }
        for (let i = 0; i < 50; i++) {
            await Bun.sleep(200)
            const current = await readRunnerState()
            if (current?.startedWithMachineId === machineId && current.startedWithCliVersion === version
                && 'installationGeneration' in current && current.installationGeneration === generation
                && JSON.stringify(current.startedWithArgv) === JSON.stringify(['runner', 'start-sync', '--workspace-root', root])
                && await checkIfRunnerRunningAndCleanupStaleState()) {
                if (state?.updateRequest?.version === version) await acknowledgeDesktopUpdate(state.updateRequest.id)
                console.log('后台进程已启动，请在设备列表核实与 Core 的连接。')
                return
            }
        }
        throw new Error('后台启动未确认，已停止本次交接，请核对设备状态。')
    }, async () => { unload() })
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
