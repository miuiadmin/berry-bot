import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DSH_BASE_DUMP, fakeDsh, type FakeDsh } from '@/test/fakeDsh'
import { DshUnavailableError } from '@/agentModelConfig/dshConfig'
import type { ClaudeSetup, DshSetup, MachineSetup, OwnRoute } from '@/agentModelConfig/collect'
import { normalizeGatewayUrl } from '@berry/protocol/modelCatalog'
import { MachineKeyStore, heldKeysOf, keyFor, setupFilesStamp } from './machineKeys'

const managedClaude = (over: Partial<ClaudeSetup> = {}): ClaudeSetup => ({
    status: 'managed',
    baseUrl: 'https://gw-a.example.com',
    authEnvName: 'ANTHROPIC_AUTH_TOKEN',
    key: 'sk-claude-for-gw-a',
    seats: {},
    ...over,
})
const managedDsh = (over: Partial<DshSetup> = {}): DshSetup => ({
    status: 'managed',
    baseUrl: 'https://api.deepseek.com/anthropic',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    key: 'sk-dsh-fixed-route',
    defaultModelId: null,
    models: [],
    routes: [],
    ...over,
})
const ownRoute = (over: Partial<OwnRoute> = {}): OwnRoute => ({
    routeId: 'gwA',
    displayName: 'Gateway A, gpt models',
    api: 'openai-responses',
    baseUrl: 'https://gw-a.example.com/v1',
    models: [{ id: 'gpt-x' }],
    apiKeyEnv: 'GW_A_DSH_KEY',
    key: 'key-a',
    machineLocal: false,
    ...over,
})

describe('heldKeysOf', () => {
    it('holds Claude Code\'s key for its gateway, and dsh\'s for its fixed route, each under the Anthropic protocol', () => {
        expect(heldKeysOf({ claude: managedClaude(), dsh: managedDsh() })).toEqual([
            { agent: 'claude', protocol: 'anthropic-messages', baseUrl: 'https://gw-a.example.com', value: 'sk-claude-for-gw-a' },
            { agent: 'dsh', protocol: 'anthropic-messages', baseUrl: 'https://api.deepseek.com/anthropic', value: 'sk-dsh-fixed-route' },
        ])
    })

    it('holds the fixed route\'s key under the protocol the machine\'s own route speaks as well, so a call to it finds it', () => {
        const setup: MachineSetup = {
            dsh: managedDsh({ ownLlmConfig: { api: 'openai-completions', baseURL: 'https://api.deepseek.com/anthropic' } }),
        }
        expect(heldKeysOf(setup)).toEqual([
            { agent: 'dsh', protocol: 'anthropic-messages', baseUrl: 'https://api.deepseek.com/anthropic', value: 'sk-dsh-fixed-route' },
            { agent: 'dsh', protocol: 'openai-completions', baseUrl: 'https://api.deepseek.com/anthropic', value: 'sk-dsh-fixed-route' },
        ])
        // Either protocol finds it: the address is the one written, whichever is asked.
        const held = heldKeysOf(setup)
        expect(keyFor(held, 'dsh', 'openai-completions', 'https://api.deepseek.com/anthropic')?.value).toBe('sk-dsh-fixed-route')
        expect(keyFor(held, 'dsh', 'anthropic-messages', 'https://api.deepseek.com/anthropic')?.value).toBe('sk-dsh-fixed-route')
        // An own route that speaks the Anthropic protocol says nothing new: one entry, not two.
        expect(heldKeysOf({ dsh: managedDsh({ ownLlmConfig: { api: 'anthropic-messages' } }) })).toHaveLength(1)
    })

    it('holds nothing for an agent the catalog leaves alone, or for a key without an address', () => {
        // Set up in a way the catalog cannot hand out (a key was read, but the setup is not one to repeat): not a key holder.
        expect(heldKeysOf({ claude: managedClaude({ status: 'legacy' }) })).toEqual([])
        expect(heldKeysOf({ dsh: managedDsh({ status: 'legacy' }) })).toEqual([])
        expect(heldKeysOf({ claude: managedClaude({ status: 'unconfigured' }) })).toEqual([])
        // A key with no gateway to use it on.
        expect(heldKeysOf({ claude: managedClaude({ baseUrl: undefined }) })).toEqual([])
        expect(heldKeysOf({ dsh: managedDsh({ baseUrl: null }) })).toEqual([])
        // Address without a key the runner could read.
        expect(heldKeysOf({ claude: managedClaude({ key: null }) })).toEqual([])
        expect(heldKeysOf({ dsh: managedDsh({ key: null }) })).toEqual([])
        expect(heldKeysOf({})).toEqual([])
    })

    it('holds a key for each dsh route with a known protocol, an address and a key; anything less is skipped', () => {
        const setup: MachineSetup = {
            dsh: managedDsh({
                status: 'routes',
                key: null,
                routes: [
                    ownRoute(),
                    ownRoute({ routeId: 'gwB', displayName: 'Gateway B', api: 'anthropic-messages', baseUrl: 'https://gw-b.example.com', apiKeyEnv: 'GW_B_API_KEY', key: 'key-b' }),
                    ownRoute({ routeId: 'gwAGemini', displayName: 'Gateway A, gemini protocol', api: 'google-generative-ai', baseUrl: 'https://gw-a.example.com/v1beta', key: 'key-a' }),
                    ownRoute({ routeId: 'vendor-c', displayName: 'Vendor C', api: 'openai-completions', baseUrl: 'https://api.vendor-c.example.net/v1', apiKeyEnv: 'VENDOR_C_DSH_KEY', key: 'key-c' }),
                    ownRoute({ routeId: 'local-proxy', displayName: 'A proxy on this machine', api: 'anthropic-messages', baseUrl: 'http://127.0.0.1:18789', key: 'key-local', machineLocal: true }),
                ],
            }),
        }
        expect(heldKeysOf(setup)).toEqual([
            { agent: 'dsh', protocol: 'openai-responses', baseUrl: 'https://gw-a.example.com/v1', value: 'key-a' },
            { agent: 'dsh', protocol: 'anthropic-messages', baseUrl: 'https://gw-b.example.com', value: 'key-b' },
            { agent: 'dsh', protocol: 'google-generative-ai', baseUrl: 'https://gw-a.example.com/v1beta', value: 'key-a' },
            { agent: 'dsh', protocol: 'openai-completions', baseUrl: 'https://api.vendor-c.example.net/v1', value: 'key-c' },
            { agent: 'dsh', protocol: 'anthropic-messages', baseUrl: 'http://127.0.0.1:18789', value: 'key-local' },
        ])

        // A protocol the catalog does not know, no address, no key: nothing to answer with. (The fixed route has no key here either.)
        expect(heldKeysOf({
            dsh: managedDsh({
                key: null,
                routes: [
                    ownRoute({ routeId: 'odd', api: 'unknown' }),
                    ownRoute({ routeId: 'no-address', baseUrl: undefined }),
                    ownRoute({ routeId: 'no-key', key: null }),
                ],
            }),
        })).toEqual([])
    })

    it('keeps the first key read for a gateway, per agent and protocol', () => {
        const setup: MachineSetup = {
            claude: managedClaude(),
            dsh: managedDsh({
                baseUrl: 'https://gw-b.example.com',
                key: 'key-fixed-route',
                routes: [
                    ownRoute(),
                    // The same gateway and protocol as the fixed route, written with a trailing slash: the fixed route's key stays.
                    ownRoute({ routeId: 'gwB', api: 'anthropic-messages', baseUrl: 'https://gw-b.example.com/', key: 'key-b' }),
                    // The same gateway and protocol as another route: the first route's key stays.
                    ownRoute({ routeId: 'gwASecondKey', displayName: 'Gateway A, second key', apiKeyEnv: 'GW_A_DSH_KEY_SECOND', key: 'key-a-second' }),
                    // The same gateway as `gateway`, another protocol: its own key.
                    ownRoute({ routeId: 'gwAGemini', api: 'google-generative-ai', baseUrl: 'https://gw-a.example.com/v1beta', key: 'key-a-gemini' }),
                ],
            }),
        }
        expect(heldKeysOf(setup)).toEqual([
            // Claude Code's key for a gateway is another agent's than dsh's, same address or not.
            { agent: 'claude', protocol: 'anthropic-messages', baseUrl: 'https://gw-a.example.com', value: 'sk-claude-for-gw-a' },
            { agent: 'dsh', protocol: 'anthropic-messages', baseUrl: 'https://gw-b.example.com', value: 'key-fixed-route' },
            { agent: 'dsh', protocol: 'openai-responses', baseUrl: 'https://gw-a.example.com/v1', value: 'key-a' },
            { agent: 'dsh', protocol: 'google-generative-ai', baseUrl: 'https://gw-a.example.com/v1beta', value: 'key-a-gemini' },
        ])
    })

    it('names addresses the way the catalog does, without a trailing slash', () => {
        expect(normalizeGatewayUrl(' https://gw-a.example.com/v1/ ')).toBe('https://gw-a.example.com/v1')
        expect(heldKeysOf({ claude: managedClaude({ baseUrl: 'https://gw-a.example.com/' }) })[0]?.baseUrl).toBe('https://gw-a.example.com')
    })
})

describe('keyFor', () => {
    const held = heldKeysOf({
        claude: managedClaude(),
        dsh: managedDsh({
            routes: [ownRoute()],
        }),
    })

    it('finds the key by agent, protocol and address, the address without regard to a trailing slash', () => {
        expect(keyFor(held, 'claude', 'anthropic-messages', 'https://gw-a.example.com')?.value).toBe('sk-claude-for-gw-a')
        expect(keyFor(held, 'claude', 'anthropic-messages', 'https://gw-a.example.com///')?.value).toBe('sk-claude-for-gw-a')
        expect(keyFor(held, 'dsh', 'openai-responses', ' https://gw-a.example.com/v1/ ')?.value).toBe('key-a')
        expect(keyFor(held, 'dsh', 'anthropic-messages', 'https://api.deepseek.com/anthropic')?.value).toBe('sk-dsh-fixed-route')
    })

    it('finds the key whatever way the hub wrote the gateway\'s address — case, default port, localhost, trailing slashes — as the hub merges gateways by their normalized form', () => {
        // The machine's own tools wrote the address one way; the hub, merging what machines reported, keeps another.
        const machine = heldKeysOf({ claude: managedClaude({ baseUrl: 'https://GW-A.example.com:443/v1/' }), dsh: managedDsh({ baseUrl: 'http://localhost:8080/anthropic/' }) })
        expect(machine.map((key) => key.baseUrl)).toEqual(['https://gw-a.example.com/v1', 'http://127.0.0.1:8080/anthropic'])
        expect(keyFor(machine, 'claude', 'anthropic-messages', 'https://gw-a.example.com/v1')?.value).toBe('sk-claude-for-gw-a')
        expect(keyFor(machine, 'claude', 'anthropic-messages', 'https://gw-a.example.com:443/v1///')?.value).toBe('sk-claude-for-gw-a')
        expect(keyFor(machine, 'dsh', 'anthropic-messages', 'http://127.0.0.1:8080/anthropic')?.value).toBe('sk-dsh-fixed-route')
        expect(keyFor(machine, 'dsh', 'anthropic-messages', 'http://LOCALHOST:8080/anthropic/')?.value).toBe('sk-dsh-fixed-route')
        // http and https stay two gateways; so do two paths.
        expect(keyFor(machine, 'claude', 'anthropic-messages', 'http://gw-a.example.com/v1')).toBeUndefined()
        expect(keyFor(machine, 'claude', 'anthropic-messages', 'https://gw-a.example.com/v2')).toBeUndefined()
        // What is not an http(s) address is only trimmed.
        expect(normalizeGatewayUrl('  not a url///  ')).toBe('not a url')
    })

    it('finds the key of an Anthropic-compatible route written `…/v1` under the address without that end too — the one its calls are sent to — and keeps every other protocol\'s as written', () => {
        const written = 'https://gw.example.com/v1/'
        const held = heldKeysOf({ dsh: managedDsh({ routes: [ownRoute({ routeId: 'anthropic-at-v1', api: 'anthropic-messages', baseUrl: written, key: 'a-key' })] }) })
            .filter((entry) => entry.baseUrl.includes('gw.example.com'))
        // Held as the machine wrote it.
        expect(held).toEqual([{ agent: 'dsh', protocol: 'anthropic-messages', baseUrl: 'https://gw.example.com/v1', value: 'a-key' }])
        expect(keyFor(held, 'dsh', 'anthropic-messages', written)?.value).toBe('a-key')
        expect(keyFor(held, 'dsh', 'anthropic-messages', 'https://gw.example.com')?.value).toBe('a-key')
        // A route of another protocol is found by its address as written, and by nothing else.
        const responses = heldKeysOf({ dsh: managedDsh({ routes: [ownRoute({ routeId: 'responses-at-v1', baseUrl: written, key: 'a-key' })] }) })
            .filter((entry) => entry.baseUrl.includes('gw.example.com'))
        expect(responses).toEqual([{ agent: 'dsh', protocol: 'openai-responses', baseUrl: 'https://gw.example.com/v1', value: 'a-key' }])
        expect(keyFor(responses, 'dsh', 'openai-responses', 'https://gw.example.com')).toBeUndefined()
    })

    it('finds nothing for another protocol, another agent or another gateway', () => {
        // Claude Code's key is not dsh's, even for the same gateway.
        expect(keyFor(held, 'dsh', 'anthropic-messages', 'https://gw-a.example.com')).toBeUndefined()
        expect(keyFor(held, 'claude', 'openai-responses', 'https://gw-a.example.com/v1')).toBeUndefined()
        expect(keyFor(held, 'dsh', 'openai-responses', 'https://gw-a.example.com/v1beta')).toBeUndefined()
        expect(keyFor(held, 'claude', 'anthropic-messages', 'https://elsewhere.example.com')).toBeUndefined()
        expect(keyFor([], 'claude', 'anthropic-messages', 'https://gw-a.example.com')).toBeUndefined()
    })
})

describe('setupFilesStamp', () => {
    const dirs: string[] = []
    const createTempDir = (): string => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-machine-keys-'))
        dirs.push(dir)
        return dir
    }
    afterEach(() => {
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    it('says how the files that hold the keys stand: absent, then size and modification time, and it moves when one of them does', async () => {
        const dir = createTempDir()
        const claudeSettingsPath = join(dir, 'settings.json')
        const dshHome = join(dir, 'dsh')
        const deps = { claudeSettingsPath, dshHome, env: {} }

        // Claude's settings, then dsh's credentials, its two patch files, the profile's patch, and the hub's older overlay.
        expect(await setupFilesStamp(deps)).toBe('absent|absent|absent|absent|absent|absent')

        writeFileSync(claudeSettingsPath, JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'sk-1' } }), { mode: 0o600 })
        const settings = await setupFilesStamp(deps)
        expect(settings).toMatch(/^\d+:\d+\|absent\|absent\|absent\|absent\|absent$/)

        // Same content, another modification time: it moved.
        utimesSync(claudeSettingsPath, 1_700_000_000, 1_700_000_000)
        const backdated = await setupFilesStamp(deps)
        expect(backdated).not.toBe(settings)
        expect(backdated).toMatch(/^\d+:1700000000000\|/)

        // dsh's profile patch appears, with a configuration of its models.
        mkdirSync(join(dshHome, 'profiles', 'acp'), { recursive: true })
        writeFileSync(join(dshHome, 'profiles', 'acp', 'cordis.patch.yml'), '- id: llm-deepseek\n  config:\n    models:\n      - id: m1\n')
        const patched = await setupFilesStamp(deps)
        expect(patched).toMatch(/^\d+:1700000000000\|absent\|absent\|absent\|\d+:\d+\|absent$/)

        // A key file rewritten with another length: it moved again.
        writeFileSync(claudeSettingsPath, JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'sk-longer-key' } }), { mode: 0o600 })
        utimesSync(claudeSettingsPath, 1_700_000_000, 1_700_000_000)
        expect(await setupFilesStamp(deps)).not.toBe(patched)
    })

    it('says nothing of a home it is not told of', async () => {
        // Neither a settings path nor a dsh home resolves: an empty stamp, and no error.
        const stamp = await setupFilesStamp({ claudeSettingsPath: '/nonexistent/berry-bot-machine-keys/settings.json', dshHome: '/nonexistent/berry-bot-machine-keys/dsh', env: {} })
        expect(stamp).toBe('absent|absent|absent|absent|absent|absent')
    })
})

describe('MachineKeyStore', () => {
    const dirs: string[] = []
    afterEach(() => {
        while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
    })

    /** A machine whose Claude Code and dsh each read a key, and whose dsh has a route of its own over another protocol. */
    function machine() {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-machine-keys-store-'))
        dirs.push(dir)
        const claudeSettingsPath = join(dir, 'settings.json')
        writeFileSync(claudeSettingsPath, JSON.stringify({
            env: { ANTHROPIC_BASE_URL: 'https://gw-a.example.com', ANTHROPIC_AUTH_TOKEN: 'sk-claude-for-gw-a', ANTHROPIC_MODEL: 'glm-5.4[1m]' },
        }), { mode: 0o600 })
        const dshHome = join(dir, 'dsh')
        mkdirSync(join(dshHome, 'profiles', 'acp'), { recursive: true })
        writeFileSync(join(dshHome, '.credentials.yaml'), 'version: 1\nrefs:\n  GW_B_API_KEY: key-b-from-the-file\n', { mode: 0o600 })
        const listClaudeModels = vi.fn(async () => ({ success: true, availableModels: [{ value: 'glm-5.4[1m]' }] }))
        return {
            claudeSettingsPath,
            dshHome,
            listClaudeModels,
            deps: {
                claudeSettingsPath,
                dshHome,
                env: { DEEPSEEK_API_KEY: 'sk-dsh-fixed-route', HOME: dir },
                listClaudeModels,
            },
        }
    }

    it('reads the machine once and answers its keys from memory: keys, the whole setup, and the stamp', async () => {
        const { deps } = machine()
        const runDsh = fakeDsh()
        const stampOf = vi.fn(async () => 'stamp-1')
        const store = new MachineKeyStore({ ...deps, runDsh }, stampOf)

        const held = await store.held()
        expect(held).toEqual([
            { agent: 'claude', protocol: 'anthropic-messages', baseUrl: 'https://gw-a.example.com', value: 'sk-claude-for-gw-a' },
            { agent: 'dsh', protocol: 'anthropic-messages', baseUrl: 'https://api.deepseek.com/anthropic', value: 'sk-dsh-fixed-route' },
        ])
        // The whole setup, keys in it, for this machine's own use.
        const setup = await store.setup()
        expect(setup.claude).toMatchObject({ status: 'managed', key: 'sk-claude-for-gw-a', seats: { ANTHROPIC_MODEL: 'glm-5.4[1m]' } })
        expect(setup.dsh).toMatchObject({ status: 'managed', key: 'sk-dsh-fixed-route', routes: [] })
        expect(await store.stamp()).toBe('stamp-1')

        // dsh was asked once for all of that, and the stamp on every question (the explicit one included).
        expect(runDsh.calls).toHaveLength(1)
        await store.held()
        await store.held()
        expect(runDsh.calls).toHaveLength(1)
        expect(stampOf).toHaveBeenCalledTimes(5)
    })

    it('lists no models: a key question is answered without asking any gateway', async () => {
        const { deps, listClaudeModels } = machine()
        const store = new MachineKeyStore({ ...deps, runDsh: fakeDsh() }, async () => 'stamp-1')
        const setup = await store.setup()
        expect(listClaudeModels).not.toHaveBeenCalled()
        expect(setup.claude?.models).toBeUndefined()
    })

    it('reads the machine again only when the files that hold the keys change', async () => {
        const { deps, claudeSettingsPath } = machine()
        const runDsh = fakeDsh()
        const stampOf = vi.fn(async () => current)
        let current = 'before'
        const store = new MachineKeyStore({ ...deps, runDsh }, stampOf)

        expect((await store.held()).map((key) => key.value)).toEqual(['sk-claude-for-gw-a', 'sk-dsh-fixed-route'])
        // Same files: no reading.
        current = 'before'
        await store.held()
        expect(runDsh.calls).toHaveLength(1)

        // Claude's key changed on the machine: read again, and the new key is what is held.
        writeFileSync(claudeSettingsPath, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gw-a.example.com', ANTHROPIC_API_KEY: 'sk-claude-rotated' } }), { mode: 0o600 })
        current = 'after'
        expect((await store.held()).map((key) => key.value)).toEqual(['sk-claude-rotated', 'sk-dsh-fixed-route'])
        expect(runDsh.calls).toHaveLength(2)
    })

    it('forgets what was read when told to, so the next question reads the machine again', async () => {
        const { deps } = machine()
        const runDsh = fakeDsh()
        const store = new MachineKeyStore({ ...deps, runDsh }, async () => 'same')
        await store.held()
        store.forget()
        await store.held()
        expect(runDsh.calls).toHaveLength(2)
    })

    it('reads once for callers that ask at the same time', async () => {
        const { deps } = machine()
        let release!: () => void
        const gate = new Promise<void>((resolve) => { release = resolve })
        const base = fakeDsh()
        const runDsh: FakeDsh = Object.assign(async (...args: Parameters<typeof base>) => {
            await gate
            return await base(...args)
        }, base)
        const store = new MachineKeyStore({ ...deps, runDsh }, async () => 'stamp-1')

        const asked = Promise.all([store.held(), store.held(), store.setup()])
        release()
        const [first, second, setup] = await asked
        expect(first).toEqual(second)
        expect(first).toHaveLength(2)
        expect(setup.claude?.key).toBe('sk-claude-for-gw-a')
        expect(runDsh.calls).toHaveLength(1)
    })

    it('reads the machine\'s own dsh routes too, each key from where the route says it lives', async () => {
        const { deps } = machine()
        const piAiRow = [
            '- id: llm-pi-ai',
            '  config:',
            '    providers:',
            '      gwB:',
            '        displayName: Gateway B',
            '        apiKeyEnv: GW_B_API_KEY',
            '        api: anthropic-messages',
            '        baseURL: https://gw-b.example.com',
            '        models:',
            '          - id: sonnet-x',
            '      vendor:',
            '        displayName: Vendor',
            '        apiKeyEnv: VENDOR_DSH_KEY',
            '        api: openai-completions',
            '        baseURL: https://api.vendor-c.example.net/v1',
            '        models:',
            '          - id: vendor-pro',
            '',
        ].join('\n')
        const runDsh: FakeDsh = Object.assign(async () => ({ code: 0, stdout: `${DSH_BASE_DUMP}\n${piAiRow}`, stderr: '' }), { calls: [] as string[][] })
        const store = new MachineKeyStore({ ...deps, runDsh, env: { ...deps.env, VENDOR_DSH_KEY: 'key-vendor-from-env' } }, async () => 'stamp-1')

        expect(await store.held()).toEqual([
            { agent: 'claude', protocol: 'anthropic-messages', baseUrl: 'https://gw-a.example.com', value: 'sk-claude-for-gw-a' },
            { agent: 'dsh', protocol: 'anthropic-messages', baseUrl: 'https://api.deepseek.com/anthropic', value: 'sk-dsh-fixed-route' },
            // From the credentials file, read because the route names it.
            { agent: 'dsh', protocol: 'anthropic-messages', baseUrl: 'https://gw-b.example.com', value: 'key-b-from-the-file' },
            { agent: 'dsh', protocol: 'openai-completions', baseUrl: 'https://api.vendor-c.example.net/v1', value: 'key-vendor-from-env' },
        ])
    })

    it('reads the machine with the default stamp: the files themselves, so that a key rewritten on disk is read again without being told', async () => {
        const { deps, claudeSettingsPath } = machine()
        const store = new MachineKeyStore({ ...deps, runDsh: fakeDsh() })
        expect((await store.held()).map((key) => key.value)).toEqual(['sk-claude-for-gw-a', 'sk-dsh-fixed-route'])

        // Another length of Claude's settings file, well after the first reading (the stamp has the second).
        const later = new Date(Date.now() + 5000)
        writeFileSync(claudeSettingsPath, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gw-a.example.com', ANTHROPIC_API_KEY: 'sk-claude-rotated-longer' } }), { mode: 0o600 })
        utimesSync(claudeSettingsPath, later, later)
        expect((await store.held()).map((key) => key.value)).toEqual(['sk-claude-rotated-longer', 'sk-dsh-fixed-route'])
    })

    it('a machine where dsh cannot be asked still holds Claude Code\'s key: dsh missing is a status, not a failure', async () => {
        const { deps } = machine()
        const runDsh = vi.fn(async () => {
            throw new DshUnavailableError('Could not start dsh: ENOENT')
        })
        const store = new MachineKeyStore({ ...deps, runDsh }, async () => 'stamp-1')
        const setup = await store.setup()
        expect(setup.dsh?.status).toBe('unsupported')
        expect(await store.held()).toEqual([
            { agent: 'claude', protocol: 'anthropic-messages', baseUrl: 'https://gw-a.example.com', value: 'sk-claude-for-gw-a' },
        ])
    })
})
