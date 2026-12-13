import { spawn } from 'node:child_process'

/**
 * Not a test: a runner that hands a 3 MB plan to a wrapper which starts
 * reading 1.5 s later, then exits — at once, or after waiting for the write
 * to be flushed (`waitForLaunchHandovers`) — for `launchHandover.bun.test.ts`.
 * The wrapper itself writes what it got to the file named by OUT.
 *
 * argv[2]: 'at-once' | 'wait'   argv[3]: OUT file
 */
const [mode, outFile] = process.argv.slice(2)
const { handLaunchPlanToWrapper, waitForLaunchHandovers } = await import('./launchHandover')
if (typeof waitForLaunchHandovers !== 'function') throw new Error('the runner has no way to wait for the plan it is still writing')
const reader = spawn(process.execPath, ['-e', `await Bun.sleep(1500); const c=[]; for await (const x of process.stdin) c.push(x); require('node:fs').writeFileSync(process.env.OUT, String(Buffer.concat(c).length))`], {
    stdio: ['pipe', 'ignore', 'ignore'],
    detached: true,
    env: { ...process.env, OUT: outFile },
})
const uncaught: string[] = []
process.on('uncaughtException', (error) => { uncaught.push(String((error as { code?: unknown })?.code ?? error)) })
handLaunchPlanToWrapper(reader, { relay: { token: 'x'.repeat(3_000_000) } }, { warn: () => undefined })
if (mode === 'wait') await waitForLaunchHandovers()
process.exit(uncaught.length > 0 ? 3 : 0)
