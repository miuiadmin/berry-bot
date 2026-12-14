import { spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { applySpawnHardening } from '@/utils/spawnHappyCLI'
import { handLaunchPlanToWrapper, launchPlanMark, launchPlanStdio } from './launchHandover'
import { LAUNCH_PLAN_READ_PREFIX } from './sessionLaunch'

/**
 * Not a test: the runner's side of the handover as it runs for real — on
 * Bun, where berry-bot's runners run (the CLI's other tests run on Node) — for
 * `launchHandover.bun.test.ts`. Starts wrappers the way `run.ts` does (the
 * exec chain of `spawnHappyCLI`, detached, the plan's pipe on standard
 * input) and says what became of each in one line of JSON on stdout.
 * The wrappers that read their plan say so on standard error, the line the
 * real wrapper writes once it has read (`${LAUNCH_PLAN_READ_PREFIX} …`).
 */

const uncaught: string[] = []
process.on('uncaughtException', (error) => { uncaught.push(`uncaughtException ${String((error as { code?: unknown })?.code ?? error)}`) })
process.on('unhandledRejection', (error) => { uncaught.push(`unhandledRejection ${String((error as { code?: unknown })?.code ?? error)}`) })

/** As run.ts starts a wrapper: hardened command line, detached, the plan's pipe (or nothing) on standard input. */
function startWrapper(script: string, plan: unknown): ReturnType<typeof spawn> {
    const hardened = applySpawnHardening(process.execPath, ['-e', script], { lowerPriority: true })
    return spawn(hardened.command, hardened.args, {
        stdio: [launchPlanStdio(plan), 'pipe', 'pipe'],
        detached: true,
        env: { ...process.env, ...launchPlanMark(plan) },
    })
}

/** A wrapper that reads its standard input to its end (after `delayMs`), tells the runner so on standard error as the real wrapper does, and says what it got. */
function readerScript(delayMs: number): string {
    return `const hadMark = process.env.BERRY_MODEL_LAUNCH_VIA_STDIN === '1';
await new Promise((r) => setTimeout(r, ${delayMs}));
const chunks = []; for await (const c of process.stdin) chunks.push(c);
const text = Buffer.concat(chunks).toString('utf8');
process.stderr.write('[model-launch] launch plan read from standard input: ' + Buffer.byteLength(text) + ' bytes\\n');
let parsed = false, tokenLength = -1; try { parsed = true; tokenLength = JSON.parse(text).relay.token.length } catch {}
console.log(JSON.stringify({ hadMark, bytes: Buffer.byteLength(text), parsed, tokenLength }));`
}

/** A wrapper that reads the first `limit` bytes of its plan and then goes (as one that dies while it boots does); says how much it got to the file named by OUT. */
const partialReaderScript = (limit: number): string => `let got = 0; try { for await (const x of process.stdin) { got += x.length; if (got >= ${limit}) { require('node:fs').writeFileSync(process.env.OUT, String(got)); process.exit(0) } } } catch (e) {}`

function collect(child: ReturnType<typeof spawn>): { stdout: Promise<string>; exited: Promise<number | null> } {
    let stdout = ''
    child.stdout!.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)))
    return { stdout: new Promise((resolve) => child.on('exit', () => resolve(stdout))), exited }
}

const out: { [key: string]: unknown } = { runtime: `Bun ${Bun.version}` }

// A. The wrapper is gone as soon as it starts: the write to its pipe breaks. The runner must go on.
{
    const warns: string[] = []
    const child = startWrapper('process.exit(0)', {})
    const { exited } = collect(child)
    await exited
    handLaunchPlanToWrapper(child, { relay: { token: 'made-up-token-not-to-be-logged' } }, { warn: (line: string) => { warns.push(line) } })
    await new Promise((resolve) => setTimeout(resolve, 1500))
    out.A = { uncaught: [...uncaught], warns }
}

// A2. The wrapper died a while ago and the plan cannot fit any pipe buffer (3 MB): the broken write is said, not thrown.
{
    const warns: string[] = []
    const child = startWrapper('process.exit(0)', {})
    const { exited } = collect(child)
    await exited
    await new Promise((resolve) => setTimeout(resolve, 1000))
    handLaunchPlanToWrapper(child, { relay: { token: 'x'.repeat(3_000_000) } }, { warn: (line: string) => { warns.push(line) } })
    await new Promise((resolve) => setTimeout(resolve, 1500))
    out.A2 = { uncaught: [...uncaught], warns }
}

// B. A plan far bigger than any pipe buffer (3 MB), read by a wrapper that starts reading at once.
{
    const token = 't'.repeat(3_000_000)
    const warns: string[] = []
    const child = startWrapper(readerScript(0), {})
    const { stdout, exited } = collect(child)
    handLaunchPlanToWrapper(child, { relay: { token } }, { warn: (line: string) => { warns.push(line) } })
    out.B = JSON.parse((await stdout).trim())
    out.BExpected = Buffer.byteLength(JSON.stringify({ relay: { token } }))
    await exited
    await new Promise((resolve) => setTimeout(resolve, 300))
    // It read the whole plan and said so: nothing is said when it goes.
    out.Bwarns = warns
}

// D. A wrapper that boots for a while before it reads (as a real wrapper loads its module graph): all of the plan is there.
{
    const token = 'u'.repeat(1_500_000)
    const warns: string[] = []
    const child = startWrapper(readerScript(1200), {})
    const { stdout, exited } = collect(child)
    handLaunchPlanToWrapper(child, { relay: { token } }, { warn: (line: string) => { warns.push(line) } })
    out.D = JSON.parse((await stdout).trim())
    out.DExpected = Buffer.byteLength(JSON.stringify({ relay: { token } }))
    await exited
    await new Promise((resolve) => setTimeout(resolve, 300))
    out.Dwarns = warns
}

// M. The wrapper reads the first 100 KB of a 3 MB plan and goes — as one that dies while it boots does. Started as the
// runner starts wrappers (standard output and error are pipes the runner reads): on Bun 1.3.14 the write is then
// reported as finished, with no error, so the stream alone says nothing.
{
    const token = 't'.repeat(3_000_000)
    const warns: string[] = []
    const outFile = join(import.meta.dir, `.launch-handover-mid-read.txt`)
    rmSync(outFile, { force: true })
    const hardened = applySpawnHardening(process.execPath, ['-e', partialReaderScript(100_000)], { lowerPriority: true })
    const child = spawn(hardened.command, hardened.args, {
        stdio: [launchPlanStdio({}), 'pipe', 'pipe'],
        detached: true,
        env: { ...process.env, ...launchPlanMark({}), OUT: outFile },
    })
    const { exited } = collect(child)
    handLaunchPlanToWrapper(child, { relay: { token } }, { warn: (line: string) => { warns.push(line) } })
    await exited
    await new Promise((resolve) => setTimeout(resolve, 1500))
    out.M = { wrapperGot: existsSync(outFile) ? Number(readFileSync(outFile, 'utf8')) : null, warns }
    out.MExpected = Buffer.byteLength(JSON.stringify({ relay: { token } }))
    rmSync(outFile, { force: true })
}

// C. The spawn itself fails (no such program): with a pipe on standard input, as run.ts has it before it knows.
{
    const failed = spawn('/no/such/berry-bot-for-this-test', ['claude'], { stdio: [launchPlanStdio({}), 'pipe', 'pipe'], detached: true })
    const error = await new Promise<Error>((resolve) => failed.once('error', resolve))
    await new Promise((resolve) => setTimeout(resolve, 1000))
    out.C = { pid: failed.pid ?? null, spawnError: String((error as { code?: unknown }).code) }
}

// E. and F. A runner of its own hands a 3 MB plan to a wrapper that starts reading 1.5 s later, then exits:
// at once (E), or after waiting for the write to be flushed (F). What did the wrapper get?
for (const [key, mode] of [['E', 'at-once'], ['F', 'wait']] as const) {
    const outFile = join(import.meta.dir, `.handover-exit-${mode}.txt`)
    rmSync(outFile, { force: true })
    const runner = spawn(process.execPath, ['run', join(import.meta.dir, 'launchHandover.exit.fixture.ts'), mode, outFile], {
        cwd: join(import.meta.dir, '..', '..'),
        stdio: 'ignore',
    })
    const code = await new Promise<number | null>((resolve) => runner.once('exit', resolve))
    // The wrapper reads after 1.5 s; give it time to finish and write what it got.
    await new Promise((resolve) => setTimeout(resolve, existsSync(outFile) ? 0 : 5000))
    out[key] = { runnerExit: code, wrapperGot: existsSync(outFile) ? Number(readFileSync(outFile, 'utf8')) : null }
    rmSync(outFile, { force: true })
}
out.EExpected = Buffer.byteLength(JSON.stringify({ relay: { token: 'x'.repeat(3_000_000) } }))

out.uncaught = uncaught
console.log(JSON.stringify(out))
