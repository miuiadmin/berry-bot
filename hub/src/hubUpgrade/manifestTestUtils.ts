import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto'

export function createKeyPairForTest(): { privateKey: string; publicKey: string } {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    return {
        privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    }
}

export function signManifest(version: string, privateKeyPem: string, asset: { name: string; size: number; sha256: string }): string {
    const payload = JSON.stringify({
        version,
        assets: {
            [asset.name]: { size: asset.size, sha256: asset.sha256 },
            ...Object.fromEntries(['darwin-arm64', 'darwin-x64', 'linux-x64-baseline', 'linux-arm64', 'windows-x64']
                .filter((target) => `berry-bot-${target}-${version}.tar.gz` !== asset.name)
                .map((target) => [`berry-bot-${target}-${version}.tar.gz`, { size: 1, sha256: 'a'.repeat(64) }])),
        },
    })
    const signature = sign(null, Buffer.from(payload), createPrivateKey(privateKeyPem)).toString('base64')
    return JSON.stringify({ payload, signature })
}
