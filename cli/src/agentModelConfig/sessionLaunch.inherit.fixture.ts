import { spawn } from 'node:child_process'

/**
 * Not a test: the chain of `reviewLaunch.stdinMark.test.ts` on the real
 * runtime, for `sessionLaunch.inherit.test.ts`. A wrapper the runner started
 * — the mark in its environment, the plan on its standard input — reads the
 * plan as `runClaude` and `runDsh` do first, then does what its agent's Bash
 * tool does: starts a `berry-bot` of its own with the environment it has left and
 * a standard input nobody ends. Says what became of each in one line of JSON.
 */

if (process.argv[2] === 'descendant') {
    // The wrapper a session's agent starts (`berry-bot claude`, `berry-bot dsh`, `berry-bot resume`): nothing was written to its standard input, and nobody ends it.
    await new Promise((resolve) => setTimeout(resolve, 3000))
    const { readSessionLaunch } = await import('./sessionLaunch')
    await readSessionLaunch()
    console.log(JSON.stringify({ descendantGotPastReading: true, descendantHadMark: process.env.BERRY_MODEL_LAUNCH_VIA_STDIN === '1' }))
    process.exit(0)
}

const { readSessionLaunch } = await import('./sessionLaunch')
const launch = await readSessionLaunch()
// What a child of this wrapper inherits: its environment as it is now.
const child = spawn(process.execPath, [import.meta.path, 'descendant'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env },
})
let childOut = ''
child.stdout!.on('data', (chunk: Buffer) => { childOut += chunk.toString('utf8') })
let childErr = ''
child.stderr!.on('data', (chunk: Buffer) => { childErr += chunk.toString('utf8') })
const line = await new Promise<string | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), 8000)
    child.once('exit', () => { clearTimeout(timer); resolve(childOut.split('\n').find((candidate) => candidate.startsWith('{')) ?? null) })
    child.once('error', () => { clearTimeout(timer); resolve(null) })
})
child.kill()
child.stdin!.destroy()
console.log(JSON.stringify({
    runtime: `Bun ${Bun.version}`,
    wrapperHadPlan: launch !== null,
    markLeftInWrapperEnv: process.env.BERRY_MODEL_LAUNCH_VIA_STDIN === '1',
    descendant: line ? JSON.parse(line) : null,
    descendantStderr: childErr.slice(-300),
}))
