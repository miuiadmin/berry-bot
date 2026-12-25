import { describe, expect, it } from 'vitest'
import { AcpSdkBackend } from '@/agent/backends/acp'
import { createDshBackend, dshPermissionModeEnvOverlay, resolveDshAcpCommand } from './dshBackend'

describe('resolveDshAcpCommand', () => {
    it('defaults to the official dsh CLI with the ACP profile', () => {
        expect(resolveDshAcpCommand({})).toEqual({
            command: 'dsh',
            args: ['--profile', 'acp']
        })
    })

    it('supports a config path override', () => {
        expect(resolveDshAcpCommand({
            BERRY_DSH_ACP_COMMAND: 'dsh-acp-demo',
            BERRY_DSH_ACP_CONFIG: '/tmp/cordis.yml'
        })).toEqual({
            command: 'dsh-acp-demo',
            args: ['--config', '/tmp/cordis.yml']
        })
    })

    it('maps a config-only override onto the official CLI profile and patch overlay', () => {
        // The official CLI has no `--config` flag: config overlays go through
        // `--patch` on top of a profile, and the ACP server still needs
        // `--profile acp` to boot. `--config` stays a legacy-server escape
        // hatch behind BERRY_DSH_ACP_COMMAND.
        expect(resolveDshAcpCommand({
            BERRY_DSH_ACP_CONFIG: '/tmp/cordis.yml'
        })).toEqual({
            command: 'dsh',
            args: ['--profile', 'acp', '--patch', '/tmp/cordis.yml']
        })
    })

    it('keeps bare arguments for an explicitly configured server', () => {
        // Custom wrappers must not silently receive the official CLI's
        // `--profile acp` flags; they opt into args via ARGS_JSON or CONFIG.
        expect(resolveDshAcpCommand({ BERRY_DSH_ACP_COMMAND: 'dsh-acp-demo' })).toEqual({
            command: 'dsh-acp-demo',
            args: []
        })
    })

    it('supports source checkouts and community servers through JSON args', () => {
        expect(resolveDshAcpCommand({
            BERRY_DSH_ACP_COMMAND: 'pnpm',
            BERRY_DSH_ACP_ARGS_JSON: '["--dir", "/opt/dsh", "run", "demo:acp"]'
        })).toEqual({
            command: 'pnpm',
            args: ['--dir', '/opt/dsh', 'run', 'demo:acp']
        })
    })

    it('rejects shell-like or malformed argument values', () => {
        expect(() => resolveDshAcpCommand({ BERRY_DSH_ACP_ARGS_JSON: 'pnpm --dir /opt/dsh' }))
            .toThrow('BERRY_DSH_ACP_ARGS_JSON must be a JSON array of strings')
        expect(() => resolveDshAcpCommand({ BERRY_DSH_ACP_ARGS_JSON: '["pnpm", 1]' }))
            .toThrow('BERRY_DSH_ACP_ARGS_JSON must be a JSON array of strings')
    })
})

describe('dshPermissionModeEnvOverlay', () => {
    it('maps read-only onto the DSH read-only sandbox preset', () => {
        expect(dshPermissionModeEnvOverlay('read-only', {})).toEqual({ DSH_PERMISSION_MODE: 'read-only' })
    })

    it('maps yolo onto danger-full-access', () => {
        expect(dshPermissionModeEnvOverlay('yolo', {})).toEqual({ DSH_PERMISSION_MODE: 'danger-full-access' })
    })

    it('pins danger-full-access when no permission mode was specified', () => {
        // Product default for DSH sessions (user decision 2026-11-17): the
        // unspecified case rides yolo so plugin installs and other model-side
        // setup run without permission cards.
        expect(dshPermissionModeEnvOverlay(undefined, {})).toEqual({ DSH_PERMISSION_MODE: 'danger-full-access' })
    })

    it('leaves the variable unset for default and safe-yolo (server default workspace-write)', () => {
        expect(dshPermissionModeEnvOverlay('default', {})).toEqual({})
        expect(dshPermissionModeEnvOverlay('safe-yolo', {})).toEqual({})
    })

    it('keeps a machine-level DSH_PERMISSION_MODE authoritative', () => {
        expect(dshPermissionModeEnvOverlay('yolo', { DSH_PERMISSION_MODE: 'read-only' })).toEqual({})
    })
})

describe('createDshBackend spawn configuration', () => {
    it('pins the sandbox preset from the spawn-time permission mode and uses the standard cancel mode', () => {
        // dsh 0.2.2-rc.1: session/cancel is a notification that keeps the
        // process AND session alive; the old close-fallback (session/close
        // per Stop) destroyed the session on every abort.
        const backend = createDshBackend({ PATH: '/usr/bin' }, { permissionMode: 'read-only' })
        const options = (backend as unknown as {
            options: { env: Record<string, string | undefined>; cancelMode?: string; flavor?: string }
        }).options

        expect(backend).toBeInstanceOf(AcpSdkBackend)
        expect(options.env.DSH_PERMISSION_MODE).toBe('read-only')
        expect(options.env.PATH).toBe('/usr/bin')
        expect(options.cancelMode).toBe('standard')
        expect(options.flavor).toBe('dsh')
    })

    it('does not set DSH_PERMISSION_MODE for default and safe-yolo', () => {
        for (const permissionMode of ['default', 'safe-yolo']) {
            const backend = createDshBackend({ PATH: '/usr/bin' }, { permissionMode })
            const options = (backend as unknown as { options: { env: Record<string, string | undefined> } }).options
            expect(options.env.DSH_PERMISSION_MODE).toBeUndefined()
        }
    })

    it('maps an unspecified permission mode onto danger-full-access in the child env', () => {
        const backend = createDshBackend({ PATH: '/usr/bin' }, {})
        const options = (backend as unknown as { options: { env: Record<string, string | undefined> } }).options
        expect(options.env.DSH_PERMISSION_MODE).toBe('danger-full-access')
    })

    it('maps yolo onto danger-full-access in the child env', () => {
        const backend = createDshBackend({}, { permissionMode: 'yolo' })
        const options = (backend as unknown as { options: { env: Record<string, string | undefined> } }).options
        expect(options.env.DSH_PERMISSION_MODE).toBe('danger-full-access')
    })

    it('appends the sidecar overlay patches and passes their one-run credentials', () => {
        const backend = createDshBackend(
            { PATH: '/usr/bin', BERRY_DSH_STREAM_TOKEN: undefined, BERRY_DSH_QUESTIONS_TOKEN: undefined },
            {
                questionBridge: { patchPath: '/state/dsh-question/patch.yml', url: 'http://127.0.0.1:4100/question', token: 'q-token' },
                assistantStream: { patchPath: '/state/dsh-stream/patch.yml', url: 'http://127.0.0.1:4101/stream', token: 's-token' },
            }
        )
        const options = (backend as unknown as {
            options: { args: string[]; env: Record<string, string | undefined> }
        }).options
        expect(options.args).toEqual([
            '--profile', 'acp',
            '--patch', '/state/dsh-question/patch.yml',
            '--patch', '/state/dsh-stream/patch.yml',
        ])
        expect(options.env.BERRY_DSH_QUESTIONS_URL).toBe('http://127.0.0.1:4100/question')
        expect(options.env.BERRY_DSH_QUESTIONS_TOKEN).toBe('q-token')
        expect(options.env.BERRY_DSH_STREAM_URL).toBe('http://127.0.0.1:4101/stream')
        expect(options.env.BERRY_DSH_STREAM_TOKEN).toBe('s-token')
    })

    it('adds only the assistant-stream overlay when the question bridge is off', () => {
        const backend = createDshBackend({ PATH: '/usr/bin' }, {
            assistantStream: { patchPath: '/state/dsh-stream/patch.yml', url: 'http://127.0.0.1:4101/stream', token: 's-token' }
        })
        const options = (backend as unknown as {
            options: { args: string[]; env: Record<string, string | undefined> }
        }).options
        expect(options.args).toEqual(['--profile', 'acp', '--patch', '/state/dsh-stream/patch.yml'])
        expect(options.env.BERRY_DSH_STREAM_URL).toBe('http://127.0.0.1:4101/stream')
        expect(options.env.BERRY_DSH_STREAM_TOKEN).toBe('s-token')
        expect(options.env.BERRY_DSH_QUESTIONS_URL).toBeUndefined()
    })
})
