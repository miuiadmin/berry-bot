import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { parse as parseYaml } from 'yaml'
import type { ModelLaunchPlan, SessionLaunchPlan } from '@berry/protocol/modelCatalog'
import { configuration } from '@/configuration'
import { withCatalogDshOverlayEnv } from './dshEnv'
import {
    BERRY_HUB_ENTRY_ENV,
    BERRY_MODEL_LAUNCH_ENV,
    BERRY_MODEL_LAUNCH_VIA_STDIN_ENV,
    CATALOG_FIXED_ROUTE_KEY_ENV,
    SESSION_LAUNCH_MAX_BYTES,
    applyCatalogRouteKeysToEnv,
    applyFixedRouteKeyToEnv,
    buildCatalogDshOverlayYaml,
    catalogDshOverlayPath,
    filterClaudeLaunchEnv,
    fixedRouteRecordPath,
    readPlanFromInput,
    readSessionLaunch,
    recordFixedRoute,
    writeCatalogDshOverlay,
} from './sessionLaunch'

const log = vi.hoisted(() => ({ warn: vi.fn(), debug: vi.fn(), info: vi.fn() }))
/** What is written synchronously to the standard error descriptor (how the wrapper tells the runner). */
const stderrWrites = vi.hoisted(() => [] as string[])

vi.mock('node:fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs')>()
    return {
        ...actual,
        writeSync: (fd: number, data: string | Uint8Array) => {
            if (fd === 2) {
                stderrWrites.push(String(data))
                return String(data).length
            }
            return (actual.writeSync as (fd: number, data: string) => number)(fd, String(data))
        },
    }
})

vi.mock('@/ui/logger', () => ({
    logger: log,
}))

describe('sessionLaunch', () => {
    const dirs: string[] = []

    function createTempDir(): string {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-session-launch-'))
        dirs.push(dir)
        return dir
    }

    beforeEach(() => {
        log.warn.mockClear()
    })

    afterEach(() => {
        while (dirs.length > 0) {
            rmSync(dirs.pop()!, { recursive: true, force: true })
        }
    })

    /** What a hub of the previous build sends: the wrapper's own shape, keys in it. */
    const samplePlan: SessionLaunchPlan = {
        catalogRevision: 3,
        claude: {
            sourceId: 'src_aaaaaaaa',
            env: {
                ANTHROPIC_BASE_URL: 'https://gw.example.com',
                ANTHROPIC_AUTH_TOKEN: 'sk-claude-secret',
                ANTHROPIC_MODEL: 'glm-5.4[1m]',
            },
        },
        dsh: {
            routes: [{
                route: 'berry-bbbbbbbb',
                displayName: 'Other Gateway',
                baseUrl: 'https://other.example.com',
                apiKeyEnv: 'BERRY_DSH_KEY_bbbbbbbb',
                apiKey: 'sk-dsh-secret-never-on-disk',
                models: [{ id: 'm1', name: 'Model 1', contextWindow: 1000000 }],
            }],
        },
    }

    /** A session token the hub put into a plan of this build. */
    const TOKEN = 'sess-token-0123456789abcdef'

    /** A machine whose Claude Code reads its key from `CLAUDE_CONFIG_DIR/settings.json`. */
    function machineWithClaudeKey(key: string | null, baseUrl = 'https://gw.example.com'): string {
        const configDir = createTempDir()
        writeFileSync(join(configDir, 'settings.json'), JSON.stringify({
            env: key === null ? {} : { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: key },
        }), { mode: 0o600 })
        return configDir
    }

    /** What the runner hands a wrapper it started: its standard input, with the plan written into it and then ended. */
    const runnerInput = (chunks: string[]): Readable => Readable.from(chunks)
    const planText = (plan: unknown): string => JSON.stringify(plan)
    /** The runner's mark: the plan is on standard input. */
    const marked = (): Record<string, string> => ({ [BERRY_MODEL_LAUNCH_VIA_STDIN_ENV]: '1' })
    /** A wrapper the runner marked reading its standard input; the environment holds only what is said. */
    const fromRunner = (plan: unknown, env: NodeJS.ProcessEnv = {}, chunks?: string[]) => {
        env[BERRY_MODEL_LAUNCH_VIA_STDIN_ENV] = '1'
        return readSessionLaunch({ input: runnerInput(chunks ?? [planText(plan)]), env })
    }
    /** A wrapper an old runner started: no mark, nothing on its standard input. */
    const fromOldRunner = (env: NodeJS.ProcessEnv) => readSessionLaunch({ input: runnerInput([]), env })

    it('reads the plan the runner wrote into the wrapper\'s standard input, to its end; nothing of it is in the environment', async () => {
        const env: NodeJS.ProcessEnv = { OTHER: 'keep' }
        const text = planText(samplePlan)
        // The pipe delivers the plan in pieces that cut through a token: only the end of it means it is whole.
        const plan = await fromRunner(samplePlan, env, [text.slice(0, 20), text.slice(20, 29), text.slice(29, 400), text.slice(400)])
        expect(plan).toEqual(samplePlan)
        expect(BERRY_MODEL_LAUNCH_ENV in env).toBe(false)
        expect(env.OTHER).toBe('keep')
        expect(log.warn).not.toHaveBeenCalled()
        // The mark has done its job: a child of this wrapper must not take it for its own and read a standard input nobody ends.
        expect(BERRY_MODEL_LAUNCH_VIA_STDIN_ENV in env).toBe(false)
    })

    it('tells the runner, on its standard error, that the plan is read and how many bytes came: the one who can know whether it arrived is this process', async () => {
        // (The runner cannot tell from its side: on Bun a write into a pipe whose reader went away may be reported as finished.)
        const said: Array<number | null> = []
        stderrWrites.length = 0
        const text = planText(samplePlan)
        const plan = await readSessionLaunch({ input: runnerInput([text]), env: marked(), planRead: (bytes) => { said.push(bytes) } })
        expect(plan).toEqual(samplePlan)
        expect(said).toEqual([Buffer.byteLength(text)])

        // Over a keyboard nothing is read, so nothing is said; without the mark nothing is read either.
        await readSessionLaunch({ input: Object.assign(new PassThrough(), { isTTY: true }), env: marked(), planRead: (bytes) => { said.push(bytes) } })
        await readSessionLaunch({ input: runnerInput([text]), env: { OTHER: 'keep' }, planRead: (bytes) => { said.push(bytes) } })
        expect(said).toEqual([Buffer.byteLength(text)])

        // Nothing came: said too, as nought bytes. Could not be read: said as that.
        await readSessionLaunch({ input: runnerInput([]), env: marked(), planRead: (bytes) => { said.push(bytes) } })
        const broken = new Readable({ read() { this.destroy(Object.assign(new Error('gone'), { code: 'EIO' })) } })
        await readSessionLaunch({ input: broken, env: marked(), planRead: (bytes) => { said.push(bytes) } })
        expect(said).toEqual([Buffer.byteLength(text), 0, null])

        // Said with no one listening in: one line written straight to the standard error descriptor — the runner may
        // have gone by now, and a write to a broken pipe through the stream would come back as an uncaught error —
        // naming the bytes and nothing of the plan.
        expect(stderrWrites).toEqual([])
        await readSessionLaunch({ input: runnerInput([text]), env: marked() })
        expect(stderrWrites).toEqual([`[model-launch] launch plan read from standard input: ${Buffer.byteLength(text)} bytes\n`])
    })

    it('swallows the standard error stream\'s errors, once, so that a broken pipe reported through the stream cannot take the session down', async () => {
        // A fresh copy of the module, as a wrapper that has just started has it.
        const before = process.stderr.listenerCount('error')
        vi.resetModules()
        const fresh = await import('./sessionLaunch')
        stderrWrites.length = 0
        await fresh.readSessionLaunch({ input: runnerInput([planText(samplePlan)]), env: { [BERRY_MODEL_LAUNCH_VIA_STDIN_ENV]: '1' } })
        await fresh.readSessionLaunch({ input: runnerInput([planText(samplePlan)]), env: { [BERRY_MODEL_LAUNCH_VIA_STDIN_ENV]: '1' } })
        expect(stderrWrites).toHaveLength(2)
        expect(process.stderr.listenerCount('error')).toBe(before + 1)
        // What the stream would have raised after the runner went: swallowed, and swallowed again.
        expect(() => process.stderr.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow()
        expect(() => process.stderr.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow()
    })

    it('the mark is dropped from the environment once read, on every path: with a plan, with nothing coming, over a keyboard', async () => {
        const withPlan: NodeJS.ProcessEnv = { OTHER: 'keep' }
        await fromRunner(samplePlan, withPlan)
        const nothingCame: NodeJS.ProcessEnv = { OTHER: 'keep' }
        await fromRunner(undefined, nothingCame, [])
        const overKeyboard: NodeJS.ProcessEnv = { [BERRY_MODEL_LAUNCH_VIA_STDIN_ENV]: '1', OTHER: 'keep' }
        await readSessionLaunch({ input: Object.assign(new PassThrough(), { isTTY: true }), env: overKeyboard })
        for (const env of [withPlan, nothingCame, overKeyboard]) {
            expect(BERRY_MODEL_LAUNCH_VIA_STDIN_ENV in env).toBe(false)
            expect(env.OTHER).toBe('keep')
        }
    })

    it('finds the plan in the environment only during the upgrade window (a runner of the previous build started the wrapper), and deletes it from there', async () => {
        const env: NodeJS.ProcessEnv = {
            [BERRY_MODEL_LAUNCH_ENV]: planText(samplePlan),
            OTHER: 'keep',
        }
        expect(await fromOldRunner(env)).toEqual(samplePlan)
        expect(BERRY_MODEL_LAUNCH_ENV in env).toBe(false)
        expect(env.OTHER).toBe('keep')
        expect(log.warn).not.toHaveBeenCalled()
    })

    it('once the pipe brought a plan, the environment is not looked at', async () => {
        const env: NodeJS.ProcessEnv = { [BERRY_MODEL_LAUNCH_ENV]: planText({ ...samplePlan, catalogRevision: 99 }) }
        expect(await fromRunner(samplePlan, env)).toEqual(samplePlan)
        expect(BERRY_MODEL_LAUNCH_ENV in env).toBe(false)
        expect(log.warn).not.toHaveBeenCalled()
    })

    it('the mark is taken only as the runner writes it; anything else is no mark', async () => {
        for (const value of ['true', '0', '', ' 1']) {
            const neverEnding = new PassThrough()
            const env: NodeJS.ProcessEnv = { [BERRY_MODEL_LAUNCH_VIA_STDIN_ENV]: value }
            const outcome = await Promise.race([
                readSessionLaunch({ input: neverEnding, env }).then(() => 'returned', () => 'threw'),
                new Promise<string>((resolve) => setTimeout(() => resolve('still waiting'), 500)),
            ])
            expect(outcome, JSON.stringify(value)).toBe('returned')
            expect(neverEnding.listenerCount('data')).toBe(0)
        }
    })

    it('no plan: without the mark an empty pipe (a runner of the previous build) is no plan and nothing is said; with the mark and nothing coming, one line says so', async () => {
        expect(await fromOldRunner({})).toBeNull()
        expect(log.warn).not.toHaveBeenCalled()
        // The runner said the plan would be on standard input — and nothing came (it went before the write, or the write broke): not silently "no plan".
        const env: NodeJS.ProcessEnv = { OTHER: 'keep' }
        expect(await fromRunner(undefined, env, [])).toBeNull()
        expect(log.warn).toHaveBeenCalledOnce()
        expect(String(log.warn.mock.calls[0]![0])).toMatch(/^\[model-launch\] Starting without the hub's launch plan: the runner said it would be on standard input, but nothing came$/)
        expect(BERRY_MODEL_LAUNCH_VIA_STDIN_ENV in env).toBe(false)
    })

    it('without the runner\'s mark, standard input is not read: a pipe that never ends does not hold the wrapper up', async () => {
        const neverEnding = new PassThrough()
        neverEnding.write('{"catalogRevision": 3,')
        const outcome = await Promise.race([
            readSessionLaunch({ input: neverEnding, env: {} }).then(() => 'returned', () => 'threw'),
            new Promise<string>((resolve) => setTimeout(() => resolve('still waiting on standard input'), 1_000)),
        ])
        expect(outcome).toBe('returned')
        // Nothing was attached to the pipe and nothing consumed.
        expect(neverEnding.listenerCount('data')).toBe(0)
        expect(neverEnding.listenerCount('readable')).toBe(0)
        expect(neverEnding.destroyed).toBe(false)
        expect(neverEnding.read()?.toString()).toBe('{"catalogRevision": 3,')
        expect(log.warn).not.toHaveBeenCalled()
    })

    it('a terminal\'s standard input is the user\'s keyboard: not one byte of it is read, whatever the environment says', async () => {
        const keyboard = new PassThrough()
        keyboard.write('ls\n')
        // No mark: not read. The mark but a keyboard: not read either.
        expect(await readSessionLaunch({ input: keyboard, env: {} })).toBeNull()
        expect(await readSessionLaunch({ input: Object.assign(keyboard, { isTTY: true }), env: marked() })).toBeNull()
        // Nothing was attached and nothing consumed: the keystroke is still there.
        expect(keyboard.listenerCount('data')).toBe(0)
        expect(keyboard.listenerCount('readable')).toBe(0)
        expect(keyboard.listenerCount('close')).toBe(0)
        expect(keyboard.destroyed).toBe(false)
        expect(keyboard.read().toString()).toBe('ls\n')
        expect(log.warn).not.toHaveBeenCalled()
    })

    it('what the pipe brought that is not a plan means no plan: a warning says so without quoting it', async () => {
        const secret = 'sk-in-a-plan-that-is-no-plan'
        expect(await fromRunner(undefined, {}, [`{bad ${secret}`])).toBeNull()
        expect(String(log.warn.mock.calls[0]![0])).toMatch(/^\[model-launch\] Starting without the hub's launch plan: it could not be read$/)
        expect(await fromRunner({ catalogRevision: 0, claude: { env: { ANTHROPIC_AUTH_TOKEN: secret } } })).toBeNull()
        expect(log.warn).toHaveBeenCalledTimes(2)
        for (const call of log.warn.mock.calls) {
            expect(String(call[0])).toMatch(/^\[model-launch\] Starting without the hub's launch plan: /)
            expect(String(call[0])).not.toContain(secret)
        }
        expect(String(log.warn.mock.calls[1]![0])).toMatch(/Invalid session launch plan$/)
    })

    it('a pipe that cannot be read, or brings more than is taken, means no plan: said in one line that quotes nothing', async () => {
        expect(SESSION_LAUNCH_MAX_BYTES).toBe(64 * 1024 * 1024)
        const broken = new Readable({ read() { this.destroy(Object.assign(new Error('gone'), { code: 'EIO' })) } })
        expect(await readPlanFromInput(broken, 1024)).toBeNull()
        expect(String(log.warn.mock.calls[0]![0])).toMatch(/^\[model-launch\] Starting without the hub's launch plan: it could not be read \(EIO\)$/)
        expect(await readPlanFromInput(runnerInput(['sk-'.repeat(200)]), 512)).toBeNull()
        expect(String(log.warn.mock.calls[1]![0])).toMatch(/^\[model-launch\] Starting without the hub's launch plan: it is larger than 512 bytes$/)
        for (const call of log.warn.mock.calls) expect(String(call[0])).not.toContain('sk-')
        // Reading stops at the limit: the rest of the pipe is not pulled.
        let pulled = 0
        const endless = new Readable({ read() { pulled += 1; this.push('x'.repeat(256)) } })
        expect(await readPlanFromInput(endless, 1024)).toBeNull()
        expect(pulled).toBeLessThan(64)
    })

    it('resolves the hub\'s plan for a Claude gateway this machine holds the key for: the key comes from Claude Code\'s own settings here', async () => {
        const configDir = machineWithClaudeKey('sk-read-on-this-machine', 'https://gw.example.com/')
        const env: NodeJS.ProcessEnv = {
            CLAUDE_CONFIG_DIR: configDir,
            [BERRY_HUB_ENTRY_ENV]: 'https://hub.example.com',
        }

        const plan = await fromRunner({
            catalogRevision: 5,
            claude: {
                sourceId: 'src_aaaaaaaa',
                baseUrl: 'https://gw.example.com',
                env: { ANTHROPIC_API_KEY: '', ANTHROPIC_MODEL: 'glm-5.4[1m]', CLAUDE_CODE_USE_BEDROCK: '' },
                keyHere: true,
            },
        } satisfies ModelLaunchPlan, env)
        expect(plan).toEqual({
            catalogRevision: 5,
            claude: {
                sourceId: 'src_aaaaaaaa',
                // The gateway's own address, the key where this machine's Claude Code reads it; nothing is framed.
                env: {
                    ANTHROPIC_API_KEY: '',
                    ANTHROPIC_MODEL: 'glm-5.4[1m]',
                    CLAUDE_CODE_USE_BEDROCK: '',
                    ANTHROPIC_BASE_URL: 'https://gw.example.com',
                    ANTHROPIC_AUTH_TOKEN: 'sk-read-on-this-machine',
                },
            },
        })
        expect(BERRY_MODEL_LAUNCH_ENV in env).toBe(false)
        // The entry is not a secret: children may read it.
        expect(env[BERRY_HUB_ENTRY_ENV]).toBe('https://hub.example.com')
        expect(log.warn).not.toHaveBeenCalled()
    })

    it('resolves the hub\'s plan for a gateway whose key is elsewhere: the hub\'s entry from BERRY_HUB_ENTRY, the session token as the key, framed', async () => {
        const env: NodeJS.ProcessEnv = { [BERRY_HUB_ENTRY_ENV]: 'https://hub.example.com/' }

        const plan = await fromRunner({
            catalogRevision: 5,
            claude: {
                sourceId: 'src_aaaaaaaa',
                baseUrl: 'https://gw.example.com',
                env: { ANTHROPIC_API_KEY: '', ANTHROPIC_MODEL: 'glm-5.4[1m]' },
                keyHere: false,
            },
            relay: { token: TOKEN, sources: ['src_aaaaaaaa'] },
        } satisfies ModelLaunchPlan, env)
        expect(plan).toEqual({
            catalogRevision: 5,
            claude: {
                sourceId: 'src_aaaaaaaa',
                framed: true,
                env: {
                    ANTHROPIC_API_KEY: '',
                    ANTHROPIC_MODEL: 'glm-5.4[1m]',
                    ANTHROPIC_BASE_URL: 'https://hub.example.com/cli/model-call/claude/src_aaaaaaaa',
                    ANTHROPIC_AUTH_TOKEN: TOKEN,
                },
            },
        })
        // Nothing of the machine was read for a key: there is none to find (no settings dir is named, which would otherwise be refused under vitest).
        expect(log.warn).not.toHaveBeenCalled()
    })

    it('without BERRY_HUB_ENTRY the entry is the hub the CLI is configured with', async () => {
        const plan = await fromRunner({
            catalogRevision: 5,
            claude: { sourceId: 'src_aaaaaaaa', baseUrl: 'https://gw.example.com', env: { ANTHROPIC_MODEL: 'm' }, keyHere: false },
            relay: { token: TOKEN, sources: ['src_aaaaaaaa'] },
        } satisfies ModelLaunchPlan)
        expect(plan?.claude?.env.ANTHROPIC_BASE_URL).toBe(`${configuration.apiUrl.replace(/\/+$/, '')}/cli/model-call/claude/src_aaaaaaaa`)
        expect(plan?.claude?.framed).toBe(true)
    })

    it('resolves the hub\'s dsh routes: the hub\'s entry for dsh, the session token as each key, framed; the own route as it was', async () => {
        const env: NodeJS.ProcessEnv = { [BERRY_HUB_ENTRY_ENV]: 'https://hub.example.com' }
        const plan = await fromRunner({
            catalogRevision: 7,
            dsh: {
                own: { config: { baseURL: 'https://home.example.com', maxTokens: 256000 }, models: [{ id: 'own-1' }] },
                routes: [{
                    route: 'berry-bbbbbbbb',
                    displayName: 'Other Gateway',
                    sourceId: 'src_bbbbbbbb',
                    baseUrl: 'https://other.example.com/v1',
                    apiKeyEnv: 'BERRY_DSH_KEY_bbbbbbbb',
                    api: 'openai-responses',
                    models: [{ id: 'm1' }],
                    keyHere: false,
                }],
            },
            relay: { token: TOKEN, sources: ['src_bbbbbbbb'] },
        } satisfies ModelLaunchPlan, env)
        expect(plan).toEqual({
            catalogRevision: 7,
            dsh: {
                own: { config: { baseURL: 'https://home.example.com', maxTokens: 256000 }, models: [{ id: 'own-1' }] },
                routes: [{
                    route: 'berry-bbbbbbbb',
                    displayName: 'Other Gateway',
                    baseUrl: 'https://hub.example.com/cli/model-call/dsh/src_bbbbbbbb',
                    apiKeyEnv: 'BERRY_DSH_KEY_bbbbbbbb',
                    apiKey: TOKEN,
                    api: 'openai-responses',
                    models: [{ id: 'm1' }],
                    framed: true,
                }],
            },
        })

        // What is written for dsh names the entry and the variable, never the token.
        const yaml = buildCatalogDshOverlayYaml(plan!.dsh!.routes, plan!.dsh!.own)
        expect(yaml).toContain('baseURL: https://hub.example.com/cli/model-call/dsh/src_bbbbbbbb')
        expect(yaml).toContain('apiKeyEnv: BERRY_DSH_KEY_bbbbbbbb')
        expect(yaml).not.toContain(TOKEN)
        const childEnv: NodeJS.ProcessEnv = {}
        applyCatalogRouteKeysToEnv(plan!.dsh!.routes, childEnv)
        expect(childEnv).toEqual({
            BERRY_DSH_KEY_bbbbbbbb: TOKEN,
        })
    })

    it('a plan this machine cannot start as asked means no plan: a warning says why, naming no key or token', async () => {
        // What Claude Code's settings on this machine hold, the plan, and what the warning says.
        const cases: Array<[string, string | null, ModelLaunchPlan, RegExp]> = [
            // Claude Code's gateway is said to be on this machine, but this machine holds no key.
            ['no key on this machine', null, {
                catalogRevision: 5,
                claude: { sourceId: 'src_aaaaaaaa', baseUrl: 'https://gw.example.com', env: { ANTHROPIC_MODEL: 'm' }, keyHere: true },
            }, /holds no key for the gateway Claude Code is to use/],
            // The key on this machine is for another gateway.
            ['a key for another gateway', 'sk-read-on-this-machine', {
                catalogRevision: 5,
                claude: { sourceId: 'src_aaaaaaaa', baseUrl: 'https://elsewhere.example.com', env: { ANTHROPIC_MODEL: 'm' }, keyHere: true },
            }, /holds no key for the gateway Claude Code is to use/],
            // A gateway neither here nor covered by the relay.
            ['no way to the gateway', 'sk-read-on-this-machine', {
                catalogRevision: 5,
                claude: { sourceId: 'src_aaaaaaaa', baseUrl: 'https://gw.example.com', env: { ANTHROPIC_MODEL: 'm' }, keyHere: false },
            }, /named no way to the gateway Claude Code is to use/],
            // A dsh route to a gateway this machine holds the key for.
            ['an own dsh gateway as a catalog route', 'sk-read-on-this-machine', {
                catalogRevision: 7,
                dsh: { routes: [{ route: 'berry-bbbbbbbb', displayName: 'Other Gateway', sourceId: 'src_bbbbbbbb', baseUrl: 'https://gw.example.com', apiKeyEnv: 'BERRY_DSH_KEY_bbbbbbbb', models: [{ id: 'm1' }], keyHere: true }] },
                relay: { token: TOKEN, sources: ['src_bbbbbbbb'] },
            }, /"Other Gateway" is one of this machine's own dsh gateways/],
        ]

        for (const [what, machineKey, hubPlan, why] of cases) {
            log.warn.mockClear()
            const env: NodeJS.ProcessEnv = {
                CLAUDE_CONFIG_DIR: machineWithClaudeKey(machineKey),
                [BERRY_HUB_ENTRY_ENV]: 'https://hub.example.com',
            }
            expect(await fromRunner(hubPlan, env), what).toBeNull()
            expect(BERRY_MODEL_LAUNCH_ENV in env, what).toBe(false)
            expect(log.warn, what).toHaveBeenCalledOnce()
            const warning = String(log.warn.mock.calls[0]![0])
            expect(warning, what).toMatch(/^\[model-launch\] Starting without the hub's launch plan: /)
            expect(warning, what).toMatch(why)
            expect(warning, what).not.toContain(TOKEN)
            expect(warning, what).not.toContain('sk-read-on-this-machine')
        }
    })

    it('filters Claude launch env to whitelisted keys only', () => {
        expect(filterClaudeLaunchEnv({
            ANTHROPIC_BASE_URL: 'https://gw.example.com',
            ANTHROPIC_AUTH_TOKEN: 'sk-tok',
            PATH: '/evil',
            LD_PRELOAD: '/evil.so',
        })).toEqual({
            ANTHROPIC_BASE_URL: 'https://gw.example.com',
            ANTHROPIC_AUTH_TOKEN: 'sk-tok',
        })
    })

    it('writes a non-secret 0600 catalog DSH overlay and skips unchanged rewrites', async () => {
        const dir = createTempDir()
        const overlayPath = catalogDshOverlayPath(dir)
        const routes = samplePlan.dsh!.routes

        const first = await writeCatalogDshOverlay(routes, { overlayPath })
        expect(first).toEqual({ path: overlayPath, changed: true })
        if (process.platform !== 'win32') {
            expect(statSync(overlayPath).mode & 0o777).toBe(0o600)
        }

        const raw = readFileSync(overlayPath, 'utf8')
        expect(raw).not.toContain('sk-dsh-secret-never-on-disk')
        const parsed = parseYaml(raw) as Array<{ id: string; config: { providers: Record<string, unknown> } }>
        expect(parsed).toEqual([{
            id: 'llm-pi-ai',
            config: {
                providers: {
                    'berry-bbbbbbbb': {
                        displayName: 'Other Gateway',
                        api: 'anthropic-messages',
                        baseURL: 'https://other.example.com',
                        apiKeyEnv: 'BERRY_DSH_KEY_bbbbbbbb',
                        models: [{ id: 'm1', name: 'Model 1', contextWindow: 1000000, maxTokens: 131072 }],
                    },
                },
            },
        }])

        // Backdate mtime to prove an unchanged call does not rewrite the file.
        utimesSync(overlayPath, 1_700_000_000, 1_700_000_000)
        const mtimeBefore = statSync(overlayPath).mtimeMs
        const second = await writeCatalogDshOverlay(routes, { overlayPath })
        expect(second).toEqual({ path: overlayPath, changed: false })
        expect(statSync(overlayPath).mtimeMs).toBe(mtimeBefore)

        // Changing routes rewrites the file.
        const third = await writeCatalogDshOverlay(
            [{ ...routes[0], models: [{ id: 'm1', inputModalities: ['text', 'image', 'pdf'] }, { id: 'm2' }] }],
            { overlayPath }
        )
        expect(third).toEqual({ path: overlayPath, changed: true })
        const parsedThird = parseYaml(readFileSync(overlayPath, 'utf8')) as Array<{ id: string; config: { providers: Record<string, { models: Array<Record<string, unknown>> }> } }>
        // llm-pi-ai only accepts text/image under `input`; pdf is stripped so the block stays valid.
        expect(parsedThird[0].config.providers['berry-bbbbbbbb'].models[0]).toEqual({ id: 'm1', input: ['text', 'image'], maxTokens: 131072 })
    })

    it('applies route keys to env and wires withCatalogDshOverlayEnv (machine overlay first, then the catalog one)', async () => {
        const dir = createTempDir()
        const overlayPath = catalogDshOverlayPath(dir)
        const machineOverlayPath = join(dir, 'dsh-overlay.yml')
        const routes = samplePlan.dsh!.routes
        await writeCatalogDshOverlay(routes, { overlayPath })
        writeFileSync(machineOverlayPath, '- id: llm-deepseek\n  config: {}\n', { mode: 0o600 })

        const env: NodeJS.ProcessEnv = {}
        applyCatalogRouteKeysToEnv(routes, env)
        expect(env.BERRY_DSH_KEY_bbbbbbbb).toBe('sk-dsh-secret-never-on-disk')

        // Both overlays present: the machine's own first, the catalog's after it.
        const withBoth = withCatalogDshOverlayEnv(env, overlayPath, machineOverlayPath)
        expect(JSON.parse(withBoth.BERRY_DSH_ACP_ARGS_JSON!)).toEqual([
            '--profile', 'acp',
            '--patch', machineOverlayPath,
            '--patch', overlayPath,
        ])

        // Catalog overlay only (no machine overlay given, or missing on disk).
        const catalogOnly = withCatalogDshOverlayEnv(env, overlayPath)
        expect(JSON.parse(catalogOnly.BERRY_DSH_ACP_ARGS_JSON!)).toEqual(['--profile', 'acp', '--patch', overlayPath])
        const missingMachine = withCatalogDshOverlayEnv(env, overlayPath, join(dir, 'no-machine-overlay.yml'))
        expect(JSON.parse(missingMachine.BERRY_DSH_ACP_ARGS_JSON!)).toEqual(['--profile', 'acp', '--patch', overlayPath])

        // Machine overlay only: the catalog file is gone, the machine's own values are kept.
        const machineOnly = withCatalogDshOverlayEnv(env, join(dir, 'nope.yml'), machineOverlayPath)
        expect(JSON.parse(machineOnly.BERRY_DSH_ACP_ARGS_JSON!)).toEqual(['--profile', 'acp', '--patch', machineOverlayPath])

        // Neither exists: the environment is returned untouched.
        const missingOverlay = withCatalogDshOverlayEnv(env, join(dir, 'nope.yml'))
        expect(missingOverlay).toBe(env)
    })
})

describe('catalog DSH overlay: the machine\'s own route', () => {
    const route = {
        route: 'berry-bbbbbbbb',
        displayName: 'Company',
        baseUrl: 'https://work.example.com',
        apiKeyEnv: 'BERRY_DSH_KEY_bbbbbbbb',
        apiKey: 'sk-route-key-never-on-disk',
        models: [{ id: 'b-m1' }],
    }
    const own = {
        config: { baseURL: 'https://home.example.com', maxTokens: 256000, apiKeyEnv: 'DEEPSEEK_API_KEY', models: [{ id: 'old-only' }] },
        models: [{ id: 'old-only', name: 'Old', contextWindow: 1000000 }, { id: 'newly-ticked' }],
    }

    const dirs: string[] = []
    afterEach(() => {
        while (dirs.length > 0) {
            rmSync(dirs.pop()!, { recursive: true, force: true })
        }
    })

    it('repeats the own configuration whole with the catalog\'s models in place of the list, before the extra routes', () => {
        const entries = parseYaml(buildCatalogDshOverlayYaml([route], own)) as Array<{ id: string; config: Record<string, unknown> }>
        expect(entries.map((entry) => entry.id)).toEqual(['llm-deepseek', 'llm-pi-ai'])
        expect(entries[0]?.config).toEqual({
            baseURL: 'https://home.example.com',
            maxTokens: 256000,
            apiKeyEnv: 'DEEPSEEK_API_KEY',
            models: [{ id: 'old-only', name: 'Old', contextWindow: 1000000, maxTokens: 131072 }, { id: 'newly-ticked', maxTokens: 131072 }],
        })
        // The extra routes are unchanged by it.
        expect(Object.keys((entries[1]?.config.providers as Record<string, unknown>) ?? {})).toEqual(['berry-bbbbbbbb'])
    })

    it('without an own route the file holds the extra routes only', () => {
        const entries = parseYaml(buildCatalogDshOverlayYaml([route])) as Array<{ id: string }>
        expect(entries.map((entry) => entry.id)).toEqual(['llm-pi-ai'])
    })

    it('a route table that carries a credential is refused before anything is written, and the refusal names the place, never the value', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-session-launch-refused-'))
        dirs.push(dir)
        const path = join(dir, 'catalog-dsh-overlay.yml')
        const secret = 'sk-written-into-the-plan'
        const defined = { id: 'b-m1', name: 'B M1', maxTokens: 128000 }
        await expect(writeCatalogDshOverlay([{ ...route, provider: { apiKey: secret } }], { overlayPath: path })).rejects.toThrow(/^A dsh route of the launch plan carries a credential \(provider\.apiKey\); the plan is not used$/)
        await expect(writeCatalogDshOverlay([{ ...route, rawModels: { 'b-m1': { ...defined, headers: { Authorization: `Bearer ${secret}` } } } }], { overlayPath: path })).rejects.toThrow(/credential \(models\.headers\.Authorization\)/)
        await expect(writeCatalogDshOverlay([{ ...route, provider: { apiKey: secret } }], { overlayPath: path, own })).rejects.toThrow(/credential \(provider\.apiKey\)/)
        expect(existsSync(path)).toBe(false)
    })

    it('writes it (no key on disk) and rewrites when the hub adds a model', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-session-launch-own-'))
        dirs.push(dir)
        const path = join(dir, 'catalog-dsh-overlay.yml')
        const first = await writeCatalogDshOverlay([route], { overlayPath: path, own })
        expect(first.changed).toBe(true)
        expect(statSync(path).mode & 0o777).toBe(0o600)
        expect(readFileSync(path, 'utf8')).not.toContain('sk-route-key-never-on-disk')
        expect(readFileSync(path, 'utf8')).toContain('newly-ticked')

        const again = await writeCatalogDshOverlay([route], { overlayPath: path, own })
        expect(again.changed).toBe(false)
        const grown = await writeCatalogDshOverlay([route], { overlayPath: path, own: { ...own, models: [...own.models, { id: 'later' }] } })
        expect(grown.changed).toBe(true)
        expect(readFileSync(path, 'utf8')).toContain('id: later')
    })
})

describe('catalog DSH overlay: every model row carries an output cap', () => {
    const TOKEN = 'sk-route-key-never-on-disk'

    it('gives the machine\'s own bare rows the fallback cap, keeps a row\'s own, and never exceeds a smaller contextWindow', () => {
        const own = {
            config: { baseURL: 'https://home.example.com' },
            models: [
                { id: 'bare' },
                { id: 'capped', maxTokens: 8192 },
                { id: 'narrow', contextWindow: 60000 },
                { id: 'explicit', maxTokens: 200000 },
            ],
        }
        const entries = parseYaml(buildCatalogDshOverlayYaml([], own)) as Array<{ id: string; config: { models: Array<Record<string, unknown>> } }>
        expect(entries[0]?.id).toBe('llm-deepseek')
        expect(entries[0]?.config.models.map((row) => [row.id, row.maxTokens])).toEqual([
            ['bare', 131072],
            ['capped', 8192],
            ['narrow', 60000],
            ['explicit', 200000],
        ])
    })

    it('caps a route\'s rows too, whether the route defined them or they were read from a gateway\'s list', () => {
        const route = {
            route: 'berry-bbbbbbbb',
            displayName: 'Company',
            baseUrl: 'https://work.example.com',
            apiKeyEnv: 'BERRY_DSH_KEY_bbbbbbbb',
            apiKey: TOKEN,
            models: [{ id: 'listed' }, { id: 'defined' }, { id: 'defined-capped' }],
            rawModels: {
                defined: { id: 'defined', name: 'Defined' },
                'defined-capped': { id: 'defined-capped', maxTokens: 4096 },
            },
        }
        const entries = parseYaml(buildCatalogDshOverlayYaml([route])) as Array<{ id: string; config: { providers: Record<string, { models: Array<Record<string, unknown>> }> } }>
        const rows = entries[0]?.config.providers['berry-bbbbbbbb']?.models
        expect(rows?.map((row) => [row.id, row.maxTokens])).toEqual([
            ['listed', 131072],
            ['defined', 131072],
            ['defined-capped', 4096],
        ])
    })
})

describe('catalog DSH overlay: a provider the session was last run on, under a name the table does not have', () => {
    const TOKEN = 'sk-route-key-never-on-disk'
    /** A gateway's route as the hub sends it: its own default effort, and one model it defines (the efforts dsh offers). */
    const route = {
        route: 'berry-c12b178c',
        displayName: 'Gateway',
        baseUrl: 'https://gateway.example.com',
        apiKeyEnv: 'BERRY_DSH_KEY_c12b178c',
        apiKey: TOKEN,
        provider: { reasoning: 'high' },
        models: [{ id: 'gpt-6.3-astra' }, { id: 'other' }],
        rawModels: {
            'gpt-6.3-astra': { id: 'gpt-6.3-astra', name: 'Astra', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] } },
        },
    }
    const providersOf = (yaml: string) => (parseYaml(yaml) as Array<{ id: string; config: { providers?: Record<string, Record<string, unknown>> } }>)
        .find((entry) => entry.id === 'llm-pi-ai')?.config.providers!

    it('is the route that has the model, under that name and for that one model: its own settings and the model\'s definition as given', () => {
        const providers = providersOf(buildCatalogDshOverlayYaml([route], undefined, undefined, undefined,
            [{ provider: 'hapi-c12b178c', modelId: 'gpt-6.3-astra' }]))
        // Written from the list's entry alone, this row had no `reasoning`: a session saved on that name with an
        // effort was refused on open ("does not support reasoning effort"), and no process could open it again
        // (2026-12-25).
        expect(providers['hapi-c12b178c']).toEqual({
            reasoning: 'high',
            displayName: 'Gateway',
            api: 'anthropic-messages',
            baseURL: 'https://gateway.example.com',
            apiKeyEnv: 'BERRY_DSH_KEY_c12b178c',
            models: [{ id: 'gpt-6.3-astra', name: 'Astra', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] }, maxTokens: 131072 }],
        })
        // The route itself is as it was, both models on it.
        expect((providers['berry-c12b178c']?.models as Array<{ id: string }>).map((row) => row.id)).toEqual(['gpt-6.3-astra', 'other'])
    })

    it('is not written over a name the table already has', () => {
        const providers = providersOf(buildCatalogDshOverlayYaml([route], undefined, undefined, undefined,
            [{ provider: 'berry-c12b178c', modelId: 'gpt-6.3-astra' }]))
        expect((providers['berry-c12b178c']?.models as Array<{ id: string }>).map((row) => row.id)).toEqual(['gpt-6.3-astra', 'other'])
    })

    it('is defined on the first route\'s address for a model no route has, as before', () => {
        const providers = providersOf(buildCatalogDshOverlayYaml([route], undefined, undefined, undefined,
            [{ provider: 'hapi-c12b178c', modelId: 'gone-model' }]))
        expect(providers['hapi-c12b178c']).toEqual({
            api: 'anthropic-messages',
            baseURL: 'https://gateway.example.com',
            apiKeyEnv: 'BERRY_DSH_KEY_c12b178c',
            models: [{ id: 'gone-model', maxTokens: 131072 }],
        })
    })

    it('refuses a credential the way the route itself does', () => {
        const withSecret = { ...route, provider: { ...route.provider, apiKey: 'sk-in-provider' } }
        expect(() => buildCatalogDshOverlayYaml([withSecret], undefined, undefined, undefined,
            [{ provider: 'hapi-c12b178c', modelId: 'gpt-6.3-astra' }])).toThrow(/credential/)
    })
})

describe('catalog DSH overlay: the fixed route of a machine whose own routes another tool wrote', () => {
    const TOKEN = 'sess-token-0123456789abcdef'
    const PROXY = 'http://127.0.0.1:43123/fixed'
    /** The machine's own fixed route as its runner told the hub: nothing secret in it. */
    const original = { maxTokens: 128000, thinking: 'enabled', models: [{ id: 'deepseek-v4-flash' }], model: 'deepseek-v4-flash' }
    const models = [
        { sourceId: 'src_aaaaaaaa', entry: 'https://hub.example.com/cli/model-call/dsh/src_aaaaaaaa', apiKey: TOKEN, model: { id: 'glm-5.4', name: 'GLM 5.4', contextWindow: 200000 } },
        { sourceId: 'src_cccccccc', entry: 'https://hub.example.com/cli/model-call/dsh/src_cccccccc', apiKey: TOKEN, model: { id: 'claude-x' } },
    ]
    const fixed = { original, models }

    const dirs: string[] = []
    afterEach(() => {
        while (dirs.length > 0) {
            rmSync(dirs.pop()!, { recursive: true, force: true })
        }
    })

    it('holds the pointed route, and no `llm-pi-ai` row: that row is the machine\'s own, and a patch replaces a row whole', () => {
        const raw = buildCatalogDshOverlayYaml([], undefined, { original, baseURL: PROXY, models: models.map((entry) => entry.model) })
        const entries = parseYaml(raw) as Array<{ id: string; config: Record<string, unknown> }>
        expect(entries.map((entry) => entry.id)).toEqual(['llm-deepseek'])
        expect(entries[0]?.config).toEqual({
            // What the machine's own route said besides the fields pointing it elsewhere replaces.
            maxTokens: 128000,
            thinking: 'enabled',
            baseURL: PROXY,
            apiKeyEnv: 'BERRY_DSH_KEY_FIXED',
            models: [{ id: 'glm-5.4', name: 'GLM 5.4', contextWindow: 200000, maxTokens: 131072 }, { id: 'claude-x', maxTokens: 131072 }],
        })
        // The token and the hub's address are in the proxy's memory only.
        expect(raw).not.toContain(TOKEN)
        expect(raw).not.toContain('hub.example.com')
        expect(raw).not.toContain('deepseek-v4-flash')
    })

    it('defines a name the session was last run on by the protocol the pointed fixed route speaks, not one written here', () => {
        const providersOf = (yaml: string) => (parseYaml(yaml) as Array<{ id: string; config: { providers?: Record<string, Record<string, unknown>> } }>)
            .find((entry) => entry.id === 'llm-pi-ai')?.config.providers!
        // The machine's own route speaks the Anthropic protocol: the name is defined under it, at the address that protocol asks for.
        const anthropic = providersOf(buildCatalogDshOverlayYaml([], undefined,
            { original: { ...original, api: 'anthropic-messages' }, baseURL: 'https://gw.example.com/v1', models: [] },
            undefined, [{ provider: 'berry-0ldname1', modelId: 'glm-5.4' }]))!
        expect(anthropic['berry-0ldname1']).toEqual({
            api: 'anthropic-messages',
            baseURL: 'https://gw.example.com',
            apiKeyEnv: 'BERRY_DSH_KEY_FIXED',
            models: [{ id: 'glm-5.4', maxTokens: 131072 }],
        })
        // An own route that speaks another protocol: that one, and its address as written.
        const openai = providersOf(buildCatalogDshOverlayYaml([], undefined,
            { original: { ...original, api: 'openai-completions' }, baseURL: 'https://gw.example.com/v1', models: [] },
            undefined, [{ provider: 'berry-0ldname2', modelId: 'glm-5.4' }]))!
        expect(openai['berry-0ldname2']).toMatchObject({ api: 'openai-completions', baseURL: 'https://gw.example.com/v1' })
    })

    it('still writes the `llm-pi-ai` row for a machine whose dsh the hub fills, and none at all for one with a fixed route', () => {
        const ids = (yaml: string) => (parseYaml(yaml) as Array<{ id: string }>).map((entry) => entry.id)
        // A machine with no dsh setup of its own, with no route to give it yet: an empty row.
        expect(ids(buildCatalogDshOverlayYaml([]))).toEqual(['llm-pi-ai'])
        // A machine whose own fixed route is repeated: its `llm-pi-ai` row is empty to begin with, so none is written.
        expect(ids(buildCatalogDshOverlayYaml([], { config: {}, models: [] }))).toEqual(['llm-deepseek'])
        expect(ids(buildCatalogDshOverlayYaml([{ route: 'berry-bbbbbbbb', displayName: 'B', baseUrl: 'https://b.example.com', apiKeyEnv: 'BERRY_DSH_KEY_bbbbbbbb', apiKey: TOKEN, models: [] }]))).toEqual(['llm-pi-ai'])
        // With nowhere to point it at, the fixed route is left out — and the machine's own row is still not written.
        expect(ids(buildCatalogDshOverlayYaml([], undefined, { original, models: [] }))).toEqual([])
    })

    it('writes the machine\'s own routes back beside the catalog\'s, each as the machine has it with the models the plan lists — and no such row without them', () => {
        /** What the hub says of one of the machine's own routes: its definition as the machine has it (no model list), and the models the session lists on it. */
        const ownRoutes = [{
            route: 'gateway',
            config: { displayName: 'Gateway A', apiKeyEnv: 'GW_A_DSH_KEY', api: 'openai-responses', baseURL: 'https://gw-a.example.com/v1', reasoning: 'high' },
            models: [
                // Its own, as it defines them.
                { model: { id: 'gpt-6.1-sol' }, raw: { id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol', input: ['text', 'image'], reasoningEfforts: { low: 'low' } } },
                // One the catalog adds, with no definition of its own: the plan's word about it, with an output cap.
                { model: { id: 'gpt-6.2-astra', name: 'GPT 6.2 Astra' } },
            ],
        }]
        const catalogRoute = { route: 'berry-bbbbbbbb', displayName: 'B', baseUrl: 'https://b.example.com', apiKeyEnv: 'BERRY_DSH_KEY_bbbbbbbb', apiKey: TOKEN, models: [] }
        const providersOf = (yaml: string) => (parseYaml(yaml) as Array<{ id: string; config: { providers?: Record<string, Record<string, unknown>> } }>).find((entry) => entry.id === 'llm-pi-ai')?.config.providers
        // Beside a route of the catalog: the machine's own first, as it defines it (everything it said kept), then the catalog's.
        const beside = providersOf(buildCatalogDshOverlayYaml([catalogRoute], undefined, undefined, ownRoutes))!
        expect(Object.keys(beside)).toEqual(['gateway', 'berry-bbbbbbbb'])
        expect(beside.gateway).toEqual({
            displayName: 'Gateway A', apiKeyEnv: 'GW_A_DSH_KEY', api: 'openai-responses', baseURL: 'https://gw-a.example.com/v1', reasoning: 'high',
            models: [
                { id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol', input: ['text', 'image'], reasoningEfforts: { low: 'low' }, maxTokens: 131072 },
                { id: 'gpt-6.2-astra', name: 'GPT 6.2 Astra', maxTokens: 131072 },
            ],
        })
        // With no route of the catalog: the row is still written, for the machine's own routes alone.
        const alone = providersOf(buildCatalogDshOverlayYaml([], undefined, undefined, ownRoutes))!
        expect(Object.keys(alone)).toEqual(['gateway'])
        // Without them, on a machine whose fixed route is pointed, that row is not written at all: the machine's own stands.
        expect(providersOf(buildCatalogDshOverlayYaml([], undefined, { original, models: [], baseURL: PROXY }))).toBeUndefined()
        // The name of where a key lives is in the file; no key value is.
        const text = buildCatalogDshOverlayYaml([catalogRoute], undefined, undefined, ownRoutes)
        expect(text).toContain('apiKeyEnv: GW_A_DSH_KEY')
        expect(text).not.toContain(TOKEN)
        // A route of the machine's own that carries a credential: refused before anything is written.
        expect(() => buildCatalogDshOverlayYaml([], undefined, undefined, [{ ...ownRoutes[0]!, config: { ...ownRoutes[0]!.config, apiKey: 'written-into-the-route' } }])).toThrow(/carries a credential/)
        expect(() => buildCatalogDshOverlayYaml([], undefined, undefined, [{ ...ownRoutes[0]!, models: [{ model: { id: 'x' }, raw: { id: 'x', apiKey: 'a-key-in-a-model' } }] }])).toThrow(/carries a credential/)
    })

    it('writes the pointed route without the token; a machine route that carries a credential is refused before anything is written', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-session-launch-fixed-'))
        dirs.push(dir)
        const path = join(dir, 'catalog-dsh-overlay.yml')
        await expect(writeCatalogDshOverlay([], { overlayPath: path, fixed: { ...fixed, original: { ...original, apiKey: 'sk-written-into-it' } }, fixedRouteBaseUrl: PROXY })).rejects.toThrow(/^A dsh route of the launch plan carries a credential \(fixedRoute\.apiKey\); the plan is not used$/)
        expect(existsSync(path)).toBe(false)

        const written = await writeCatalogDshOverlay([], { overlayPath: path, fixed, fixedRouteBaseUrl: PROXY })
        expect(written).toEqual({ path, changed: true })
        expect(statSync(path).mode & 0o777).toBe(0o600)
        const text = readFileSync(path, 'utf8')
        expect(text).toContain(`baseURL: ${PROXY}`)
        expect(text).toContain('id: glm-5.4')
        expect(text).not.toContain(TOKEN)
        expect(text).not.toContain('hub.example.com')

        // The same again: not rewritten. The hub adds a model under the route: rewritten.
        expect(await writeCatalogDshOverlay([], { overlayPath: path, fixed, fixedRouteBaseUrl: PROXY })).toEqual({ path, changed: false })
        const grown = await writeCatalogDshOverlay([], { overlayPath: path, fixed: { ...fixed, models: [...models, { ...models[1]!, model: { id: 'later' } }] }, fixedRouteBaseUrl: PROXY })
        expect(grown.changed).toBe(true)
        expect(readFileSync(path, 'utf8')).toContain('id: later')
        // A proxy address that moved (another session): rewritten.
        expect((await writeCatalogDshOverlay([], { overlayPath: path, fixed, fixedRouteBaseUrl: 'http://127.0.0.1:43124/fixed' })).changed).toBe(true)
    })

    it('records the machine\'s own fixed route and the way back before anything is pointed: for the machine\'s owner only, and only when it changes', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'berry-bot-session-launch-record-'))
        dirs.push(dir)
        const path = join(dir, 'agent-model-config', 'fixed-route-record.json')
        expect(fixedRouteRecordPath(join(dir, 'agent-model-config'))).toBe(path)
        const under = [{ sourceId: 'src_aaaaaaaa', modelId: 'glm-5.4' }]

        const first = await recordFixedRoute({ sessionId: 'session-1', original, models: under }, { recordPath: path })
        expect(first).toEqual({ path, changed: true })
        expect(statSync(path).mode & 0o777).toBe(0o600)
        const record = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
        expect(record).toEqual({
            version: 1,
            sessionId: 'session-1',
            original,
            pointedAt: { apiKeyEnv: CATALOG_FIXED_ROUTE_KEY_ENV, models: under },
            rollback: [expect.any(String), expect.any(String), expect.any(String)],
        })
        // What it says about the way back: nothing of the machine's own was changed, a dsh outside berry-bot runs on the machine's own route, and how to look.
        const rollback = record.rollback as string[]
        expect(rollback[0]).toMatch(/does not write the machine's own dsh files/)
        expect(rollback[1]).toMatch(/switched off/)
        expect(rollback[2]).toMatch(/--dump-config/)
        // No token, no proxy address, no key.
        const text = readFileSync(path, 'utf8')
        expect(text).not.toContain(TOKEN)
        expect(text).not.toContain('127.0.0.1')

        // Another session of the same shape: not rewritten.
        expect(await recordFixedRoute({ sessionId: 'session-2', original, models: under }, { recordPath: path })).toEqual({ path, changed: false })
        expect((JSON.parse(readFileSync(path, 'utf8')) as { sessionId: string }).sessionId).toBe('session-1')
        // The hub changes what is under the route: rewritten.
        expect(await recordFixedRoute({ sessionId: 'session-3', original, models: [...under, { sourceId: 'src_cccccccc', modelId: 'claude-x' }] }, { recordPath: path })).toEqual({ path, changed: true })
        expect((JSON.parse(readFileSync(path, 'utf8')) as { sessionId: string }).sessionId).toBe('session-3')
    })

    it('the pointed route reads its key from its own variable, which holds the session proxy\'s token', () => {
        const env: NodeJS.ProcessEnv = {}
        applyFixedRouteKeyToEnv('berry-proxy-0123456789abcdef', env)
        // The name this build writes, plus the one an overlay of an earlier build still names.
        expect(env).toEqual({
            BERRY_DSH_KEY_FIXED: 'berry-proxy-0123456789abcdef',
        })
        expect(CATALOG_FIXED_ROUTE_KEY_ENV).toBe('BERRY_DSH_KEY_FIXED')
    })
})
