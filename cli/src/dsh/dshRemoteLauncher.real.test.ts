import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import { DshRemoteLauncher } from './dshRemoteLauncher'
import type { DshMode } from './types'

// Only the hub-facing edge and MCP bridge are faked. The launcher, queue,
// permission handler, AcpSdkBackend and DSH processes are the real ones.
vi.mock('@/codex/utils/buildBerryMcpBridge', () => ({
    buildBerryMcpBridge: async () => ({ server: { stop: () => {} }, mcpServers: {} }),
}))
vi.mock('@/ui/ink/RemoteModeDisplay', () => ({ RemoteModeDisplay: () => null }))

const entry = process.env.BERRY_TEST_DSH_JS
const previousEntry = process.env.BERRY_TEST_DSH_PREVIOUS_JS ?? entry
const node = process.env.BERRY_TEST_DSH_NODE ?? process.execPath
const sandbox = '/usr/bin/sandbox-exec'

function quote(value: string): string {
    return `'${value.replaceAll("'", "'\\''")}'`
}

describe.skipIf(process.platform !== 'darwin' || !entry || !existsSync(sandbox))('real DSH hot update', () => {
    it('keeps the launcher and native session while changing the profile and executable between turns', async () => {
        const root = mkdtempSync('/tmp/berry-bot-real-dsh-')
        const dshHome = join(root, 'dsh')
        const workspace = join(root, 'workspace')
        const userHome = join(root, 'home')
        const tmp = join(root, 'tmp')
        const executable = join(root, 'dsh-entry')
        const patch = join(dshHome, 'cordis.patch.yml')
        const model = readFileSync(new URL('./__fixtures__/handoff-fake-model.mjs', import.meta.url), 'utf8')
        const modelOne = join(root, 'one.mjs')
        const modelTwo = join(root, 'two.mjs')
        for (const dir of [dshHome, workspace, userHome, tmp]) mkdirSync(dir)
        // Exercise an existing installation: first boot of an empty DSH home
        // writes the default profile manifest, itself a detected change.
        const profileDir = join(dshHome, 'profiles', 'acp')
        mkdirSync(profileDir, { recursive: true })
        writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
            name: 'dsh-profile-acp', private: true,
            dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'] } },
        }))
        writeFileSync(modelOne, model)
        writeFileSync(modelTwo, model.replace('fake:${options.model}:${suffix}', 'fake:${options.model}:${suffix}:plugin-v2:${process.env.TEST_DSH_RUNTIME}'))
        function writePatch(plugin: string): void {
            writeFileSync(`${patch}.new`, `- insert:\n    - id: handoff-offline-fake\n      name: ${JSON.stringify(plugin)}\n- id: acp\n  config:\n    provider: offline-fake\n    model: v1\n`)
            renameSync(`${patch}.new`, patch)
        }
        function writeLauncher(runtime: string, dshEntry: string): void {
            const args = ['-i', 'PATH=/usr/bin:/bin', `HOME=${userHome}`, `DSH_HOME=${dshHome}`,
                `TMPDIR=${tmp}`, `TEST_DSH_RUNTIME=${runtime}`, 'DSH_TELEMETRY_DISABLED=1',
                sandbox, '-p', '(version 1)(allow default)(deny network*)', node, dshEntry, '--profile', 'acp']
            writeFileSync(`${executable}.new`, `#!/bin/sh\nexec /usr/bin/env ${args.map(quote).join(' ')}\n`, { mode: 0o755 })
            renameSync(`${executable}.new`, executable)
        }
        writePatch(modelOne)
        writeLauncher('runtime-v1', previousEntry!)
        vi.stubEnv('DSH_HOME', dshHome)
        vi.stubEnv('BERRY_DSH_PROFILE_DIR', join(dshHome, 'profiles', 'acp'))
        vi.stubEnv('BERRY_DSH_ACP_COMMAND', executable)
        vi.stubEnv('BERRY_DSH_ACP_ARGS_JSON', '[]')
        vi.stubEnv('BERRY_DSH_ACP_CONFIG', undefined)

        const queue = new MessageQueue2<DshMode>(mode => JSON.stringify(mode))
        const session = {
            path: workspace, logPath: join(root, 'berry-bot.log'), sessionId: null as string | null,
            client: { rpcHandlerManager: { registerHandler: vi.fn() }, flushMetadata: async () => true, updateAgentState: vi.fn() },
            queue, getPermissionMode: () => 'default',
            onSessionFound: vi.fn((id: string) => { session.sessionId = id }),
            onThinkingChange: vi.fn(), sendAgentMessage: vi.fn(), sendSessionEvent: vi.fn(),
        }
        const wrapper = new DshRemoteLauncher(session as never)
        const launch = wrapper.launch()
        // Defer reporting a launcher rejection until the finally that owns it.
        void launch.catch(() => {})
        try {
            const answer = (message: string) => expect(session.sendAgentMessage).toHaveBeenCalledWith({ type: 'message', message })
            queue.push('turn-one-probe', {})
            await vi.waitFor(() => answer('fake:v1:first'), { timeout: 15_000 })
            const id = session.sessionId
            expect(id).toBeTruthy()
            expect(session.onSessionFound.mock.calls, JSON.stringify(session.sendSessionEvent.mock.calls)).toEqual([[id]])

            writePatch(modelTwo)
            queue.push('turn-two-probe', {})
            await vi.waitFor(() => answer('fake:v1:second:first=true:reply=true:plugin-v2:runtime-v1'), { timeout: 15_000 })

            expect(session.onSessionFound.mock.calls, JSON.stringify(session.sendSessionEvent.mock.calls)).toEqual([[id], [id]])
            writeLauncher('runtime-v2', entry!)
            queue.push('turn-two-probe', {})
            await vi.waitFor(() => answer('fake:v1:second:first=true:reply=true:plugin-v2:runtime-v2'), { timeout: 15_000 })
            expect(session.onSessionFound.mock.calls, JSON.stringify(session.sendSessionEvent.mock.calls)).toEqual([[id], [id], [id]])
            const transcript = session.sendAgentMessage.mock.calls.map(([event]) => event).filter(event => event.type === 'message')
            expect(transcript).toHaveLength(3) // no duplicate replay or dispatch
        } finally {
            queue.close()
            try {
                await launch
            } finally {
                vi.unstubAllEnvs()
                // root is this test's mkdtemp result under /tmp.
                rmSync(root, { recursive: true, force: true })
            }
        }
    }, 60_000)
})
