import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { SessionModelProxy } from './sessionProxy'

/**
 * Not a test: the session proxy started on Bun, for `sessionProxy.bun.test.ts`.
 *
 * The CLI's other tests run on Node; the proxy runs on Bun for real. Started
 * here with a gateway that begins answers and never finishes them, it makes
 * two requests and says — in one line of JSON on stdout — what became of the
 * proxy's own requests to the gateway. The facts are read off the signals the
 * proxy hands those requests, so they do not depend on how a stand-in gateway
 * is told of anything.
 *
 *  1. A client gives up on its answer. Is the proxy's request stopped by
 *     itself? Bun 1.3.14 on macOS (where berry-bot's runners run) does not tell a
 *     `node:http` server that its client gave up once the request's body has
 *     been read; other builds of Bun do. Either way, `abortInFlight()` — what
 *     the wrapper calls when the hub says the turn is aborted — must then
 *     have stopped it.
 *  2. A client that keeps waiting. `abortInFlight()` must stop the proxy's
 *     request and cut the client's connection, whatever Bun reports.
 */
async function main(): Promise<void> {
    const gateway = createServer((req, res) => {
        req.on('data', () => undefined)
        req.on('end', () => {
            res.writeHead(200, { 'content-type': 'text/event-stream' })
            res.write('event: message_start\ndata: {"type":"message_start"}\n\n')
            // The answer never finishes: the model "is still thinking".
        })
    })
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve))
    const gatewayUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`

    // The signal the proxy hands its request to the gateway, kept where TypeScript can see it change.
    const upstream: { signal: AbortSignal | null } = { signal: null }
    const proxy = await SessionModelProxy.start({
        claude: { baseUrl: gatewayUrl, authEnvName: 'ANTHROPIC_AUTH_TOKEN', apiKey: 'sk-made-up-for-this-run' },
        fetch: ((input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => {
            upstream.signal = init?.signal ?? null
            return fetch(input, init)
        }) as typeof globalThis.fetch,
    })
    const bun = (globalThis as { Bun?: { version: string } }).Bun
    const report = {
        runtime: bun ? `Bun ${bun.version}` : `Node ${process.versions.node}`,
        firstPieceArrived: false,
        /** Request 1: whether the proxy's request to the gateway was stopped after its client gave up, with nothing else done. */
        stoppedByItself: null as boolean | null,
        /** Request 1: how many requests `abortInFlight()` then stopped (0 when the proxy had stopped it already). */
        stoppedByTheWrapper: null as number | null,
        /** Request 1: whether the proxy's request was stopped in the end. */
        stoppedInTotal: null as boolean | null,
        /** Request 2 (its client still waiting): what `abortInFlight()` did to it. */
        waiting: { stopped: null as number | null, upstreamAborted: null as boolean | null, clientCut: null as boolean | null },
    }
    /** A request through the proxy that is not given up on; resolves with its reader once the gateway's first piece came through. */
    const ask = async () => {
        const response = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'a-model', stream: true }),
        })
        const reader = response.body!.getReader()
        await reader.read()
        return reader
    }
    try {
        // 1. The client gives up: the user cancelled, or the agent process went away.
        const client = new AbortController()
        const first = await fetch(`${proxy.claudeBaseUrl}/v1/messages`, {
            method: 'POST',
            headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'a-model', stream: true }),
            signal: client.signal,
        })
        const reader = first.body!.getReader()
        // The proxy has read the request's body, and the gateway's first piece came through.
        report.firstPieceArrived = new TextDecoder().decode((await reader.read()).value).includes('message_start')
        const signal: AbortSignal | null = upstream.signal
        client.abort()
        await reader.cancel().catch(() => undefined)
        await new Promise((resolve) => setTimeout(resolve, 1500))
        report.stoppedByItself = signal?.aborted === true
        // What the wrapper does when the hub says the turn is aborted.
        report.stoppedByTheWrapper = proxy.abortInFlight()
        await new Promise((resolve) => setTimeout(resolve, 500))
        report.stoppedInTotal = signal?.aborted === true

        // 2. A client that keeps waiting: stopped by the wrapper's abort alone.
        const second = await ask()
        const secondSignal: AbortSignal | null = upstream.signal
        report.waiting.stopped = proxy.abortInFlight()
        await new Promise((resolve) => setTimeout(resolve, 500))
        report.waiting.upstreamAborted = secondSignal?.aborted === true
        // The client's side ends within moments (whatever was already on its way to the client may still arrive):
        // as an error, or as a stream that closes without ever reaching its end event.
        report.waiting.clientCut = await Promise.race([
            (async () => { for (;;) { if ((await second.read()).done) return true } })().then(() => true, () => true),
            new Promise<false>((resolve) => setTimeout(() => resolve(false), 2000)),
        ])
    } finally {
        console.log(JSON.stringify(report))
        await proxy.close()
        gateway.closeAllConnections()
        gateway.close()
    }
}

void main().then(
    () => process.exit(0),
    (error: unknown) => {
        console.log(JSON.stringify({ failure: String((error as Error | null)?.stack ?? error) }))
        process.exit(1)
    },
)
