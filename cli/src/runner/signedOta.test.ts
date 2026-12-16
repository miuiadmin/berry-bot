import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { DownloadVerifiedOtaOptions, OtaSourceInput } from './otaDownload'
import { acquireOta, discoverOta, OTA_KEY, parseOta } from './signedOta'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const key = publicKey.export({ type: 'spki', format: 'pem' }).toString()
const target = 'berry-bot-darwin-arm64-0.2.2.tar.gz'
const good = Buffer.from('archive')
function envelope(version = '0.2.2', bin = good) {
    const entry = { size: bin.length, sha256: createHash('sha256').update(bin).digest('hex') }
    const payload = JSON.stringify({ version, assets: Object.fromEntries(
        ['darwin-arm64', 'darwin-x64', 'linux-x64-baseline', 'linux-arm64', 'windows-x64']
            .map(t => [`berry-bot-${t}-${version}.tar.gz`, entry])) })
    return JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64') })
}

describe('official OTA', () => {
    it('uses the public key pinned by CI, never a server-supplied key', () => {
        expect(readFileSync(new URL('./ota-public.pem', import.meta.url), 'utf8')).toBe(OTA_KEY)
        expect(() => parseOta(envelope())).toThrow(/signature/)
        expect(() => parseOta(envelope().replace('0.2.2', '0.2.3'), undefined, key)).toThrow(/signature/)
        expect(() => parseOta(envelope(), '0.2.3', key)).toThrow(/version/)
        expect(() => parseOta(envelope('../3'), undefined, key)).toThrow(/version/)
    })
    it('discovers a signed release through the hub proxy even when GitHub TLS is unavailable', async () => {
        const read = vi.fn(async (url: string) => {
            if (url.startsWith('https://github.com/')) throw new Error('TLS')
            return Buffer.from(envelope())
        })
        expect((await discoverOta('v0.2.2', read, key, 'https://hub.example')).version).toBe('0.2.2')
        expect(read).toHaveBeenCalledWith('https://hub.example/gh/miuiadmin/berry-bot/releases/download/v0.2.2/ota.json', expect.any(Number), expect.any(Number))
        await expect(discoverOta('0.2.3', read, key, 'https://hub.example')).rejects.toThrow(/verified/)
    })
    it('refuses a conflicting release and chooses the newer valid release over stale cache', async () => {
        const read = async (url: string) => Buffer.from(envelope(url.startsWith('https://github.com/') ? '0.2.10' : '0.2.9'))
        expect((await discoverOta(undefined, read, key, 'https://hub.example')).version).toBe('0.2.10')
        await expect(discoverOta(undefined, async url => Buffer.from(envelope('0.2.2', Buffer.from(url))), key, 'https://hub.example')).rejects.toThrow(/Conflicting/)
    })
    it('switches sources while enforcing one immutable hash', async () => {
        const manifest = parseOta(envelope(), undefined, key)
        const wrong = async () => Buffer.from('archivE')
        const fallback = vi.fn(async () => good)
        expect(await acquireOta(manifest, target, wrong, fallback)).toEqual(good)
        expect(fallback).toHaveBeenCalledTimes(1)
        await expect(acquireOta(manifest, target, wrong, wrong)).rejects.toThrow(/digest/)
        await expect(acquireOta(manifest, '../'+target, wrong, fallback)).rejects.toThrow(/asset/)
    })

    it('races the hub proxy first with GitHub in the same ranged download', async () => {
        const manifest = parseOta(envelope(), undefined, key)
        const proxy = 'https://hub.example/gh/miuiadmin/berry-bot/releases/download/v0.2.2/berry-bot-darwin-arm64-0.2.2.tar.gz'
        const github = 'https://github.com/miuiadmin/berry-bot/releases/download/v0.2.2/berry-bot-darwin-arm64-0.2.2.tar.gz'
        const resume = vi.fn(async (urls: string | readonly OtaSourceInput[],
            expectedArg: { size: number, sha256: string }, options?: DownloadVerifiedOtaOptions) => good)
        const read = vi.fn(async () => { throw new Error('fallback transports stay idle when the race succeeds') })
        expect(await acquireOta(manifest, target, resume, read, 'https://hub.example')).toEqual(good)
        expect(read).not.toHaveBeenCalled()
        // The hub's GitHub proxy leads (a machine with no GitHub reach still
        // updates); GitHub joins the race under HTTPS redirect following, and
        // both answer to the one signed digest.
        const raced = resume.mock.calls[0]![0]
        const list = Array.isArray(raced) ? raced : [raced]
        expect(list[0]).toBe(proxy)
        expect(list[1]).toEqual({ url: github, httpsRedirects: true })
        expect(resume.mock.calls[0]![2]).toMatchObject({ concurrency: 2, minBytesPerSecond: expect.any(Number) })
    })

    it('races GitHub alone when no hub entry is known', async () => {
        const manifest = parseOta(envelope(), undefined, key)
        const github = 'https://github.com/miuiadmin/berry-bot/releases/download/v0.2.2/berry-bot-darwin-arm64-0.2.2.tar.gz'
        const resume = vi.fn(async (urls: string | readonly OtaSourceInput[]) => good)
        expect(await acquireOta(manifest, target, resume, vi.fn(async () => { throw new Error('idle') }))).toEqual(good)
        const raced = resume.mock.calls[0]![0]
        expect(raced).toEqual([{ url: github, httpsRedirects: true }])
    })

    it('falls back to the bounded GitHub transport when the raced download fails', async () => {
        const manifest = parseOta(envelope(), undefined, key)
        const github = 'https://github.com/miuiadmin/berry-bot/releases/download/v0.2.2/berry-bot-darwin-arm64-0.2.2.tar.gz'
        const resume = async () => { throw new Error('raced download failed') }
        const read = vi.fn(async () => good)
        expect(await acquireOta(manifest, target, resume, read, 'https://hub.example')).toEqual(good)
        expect(read).toHaveBeenCalledWith(github, good.length, 20)
    })
})
