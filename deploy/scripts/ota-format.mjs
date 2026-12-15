// Shared format for the release signer and the static mirror (Node.js 18+).
import { createHash, verify } from 'node:crypto'
import { createReadStream, lstatSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'

const platforms = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64-baseline', 'windows-x64']

export function archives(version) {
    if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
        throw new Error('Expected a stable X.Y.Z version')
    }
    return platforms.map(platform => `berry-bot-${platform}-${version}.tar.gz`)
}

// Hash the compressed bytes, never the extracted program. Limit downloads as they stream.
export async function digest(source, output, limit = Infinity) {
    const hash = createHash('sha256')
    let size = 0
    await pipeline(source, async function* (chunks) {
        for await (const chunk of chunks) {
            size += chunk.length
            if (size > limit) throw new Error('Oversized archive')
            hash.update(chunk)
            yield chunk
        }
    }, output ?? (async chunks => { for await (const _ of chunks) { /* hash only */ } }))
    if (!Number.isSafeInteger(size) || !size) throw new Error('Invalid archive size')
    return { size, sha256: hash.digest('hex') }
}

export function localDigest(file) {
    if (!lstatSync(file).isFile()) throw new Error('Expected a regular archive')
    return digest(createReadStream(file))
}

export function authenticate(text, key) {
    const { payload, signature } = JSON.parse(text)
    if (key.asymmetricKeyType !== 'ed25519' || typeof payload !== 'string' || typeof signature !== 'string' ||
        !/^[A-Za-z0-9+/]{86}==$/.test(signature) ||
        !verify(null, Buffer.from(payload, 'utf8'), key, Buffer.from(signature, 'base64'))) {
        throw new Error('Invalid OTA signature')
    }
    const { version, assets } = JSON.parse(payload)
    const names = archives(version)
    if (!assets || Object.keys(assets).length !== names.length) throw new Error('Invalid OTA archive set')
    for (const name of names) {
        const entry = assets[name]
        if (!Number.isSafeInteger(entry?.size) || entry.size <= 0 || typeof entry.sha256 !== 'string' ||
            !/^[0-9a-f]{64}$/.test(entry.sha256)) throw new Error(`Invalid OTA entry: ${name}`)
    }
    return { version, assets, payload }
}
