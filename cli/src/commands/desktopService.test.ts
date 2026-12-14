import { describe, expect, it } from 'vitest'
import { parseRegistration, serviceManifest } from './desktopService'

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
