// node deploy/scripts/ota-sign.mjs VERSION STAGE [PUBLIC_KEY.pem]
import { createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { archives, authenticate, localDigest } from './ota-format.mjs'

const [version, stage, publicFile = new URL('../../cli/src/runner/ota-public.pem', import.meta.url)] = process.argv.slice(2)
try {
    const key = createPrivateKey(process.env.BERRY_OTA_SIGNING_KEY ?? '')
    delete process.env.BERRY_OTA_SIGNING_KEY
    if (key.asymmetricKeyType !== 'ed25519') throw new Error()
    const trusted = createPublicKey(readFileSync(publicFile))
    const assets = {}
    for (const name of archives(version)) assets[name] = await localDigest(join(stage, name))
    const payload = JSON.stringify({ version, assets })
    const signature = sign(null, Buffer.from(payload, 'utf8'), key).toString('base64')
    const envelope = JSON.stringify({ payload, signature })
    authenticate(envelope, trusted)
    writeFileSync(join(stage, 'ota.json'), envelope, { flag: 'wx' })
} catch {
    // Never print key material, even when the PEM parser fails.
    console.error('OTA signing failed: check the Ed25519 key pair, stable version and staged archives')
    process.exitCode = 1
}
