// A disposable REST client process. Receives a user JWT over IPC, never the device token.
import assert from 'node:assert/strict'

export async function request(path, jwt, body, origin) {
    const response = await fetch(origin + path, {
        method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(jwt && { Authorization: `Bearer ${jwt}` }) },
        body: JSON.stringify(body), signal: AbortSignal.timeout(25000), redirect: 'error'
    })
    const data = await response.json()
    assert(response.ok, `${path}: ${response.status} ${data.code ?? data.error ?? 'error'}`)
    return data
}

if (process.argv[2] === 'client' && process.send) {
    process.once('message', jwt => {
        process.on('message', async ({ path, body, origin }) => {
            try {
                process.send({ data: await request('/api' + path, jwt, body, origin) })
            } catch (error) {
                process.send({ error: error.message })
            }
        })
    })
    process.on('disconnect', () => process.exit())
}
