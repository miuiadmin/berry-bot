import { describe, expect, it } from 'bun:test'
import { isLoopbackGatewayUrl, normalizeGatewayUrl } from './modelCatalog'

describe('normalizeGatewayUrl', () => {
    it('writes one address one way, however it was spelled', () => {
        const one = 'https://gw.example.com/v1'
        for (const spelled of ['https://gw.example.com/v1', ' https://gw.example.com/v1/ ', 'https://GW.example.com/v1', 'https://gw.example.com:443/v1', 'https://gw.example.com:443/v1/']) {
            expect(normalizeGatewayUrl(spelled)).toBe(one)
        }
        // The default port of each scheme goes; another port stays.
        expect(normalizeGatewayUrl('http://gw.example.com:80/v1')).toBe('http://gw.example.com/v1')
        expect(normalizeGatewayUrl('http://gw.example.com:8080/v1')).toBe('http://gw.example.com:8080/v1')
        // `localhost` is `127.0.0.1`.
        expect(normalizeGatewayUrl('http://localhost:8787/v1')).toBe('http://127.0.0.1:8787/v1')
        expect(normalizeGatewayUrl('http://LOCALHOST:8787')).toBe('http://127.0.0.1:8787')
    })

    it('keeps the path, and keeps http apart from https', () => {
        expect(normalizeGatewayUrl('https://gw.example.com/a/b/')).toBe('https://gw.example.com/a/b')
        expect(normalizeGatewayUrl('http://gw.example.com/v1')).not.toBe(normalizeGatewayUrl('https://gw.example.com/v1'))
        // Not a URL at all: trimmed, without a trailing slash, and nothing else done to it.
        expect(normalizeGatewayUrl(' not a url/ ')).toBe('not a url')
        expect(normalizeGatewayUrl('ftp://gw.example.com/')).toBe('ftp://gw.example.com')
    })
})

describe('isLoopbackGatewayUrl', () => {
    it('says of an address whether it is the machine\'s own', () => {
        for (const own of ['http://127.0.0.1:3000', 'https://localhost:8443/v1', 'http://[::1]:8080', 'http://127.9.9.9']) expect(isLoopbackGatewayUrl(own)).toBe(true)
        for (const elsewhere of ['https://gw.example.com', 'http://192.168.1.2:3000', 'http://0.0.0.0:3000', 'not a url']) expect(isLoopbackGatewayUrl(elsewhere)).toBe(false)
    })
})
