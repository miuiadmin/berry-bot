import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { applySpawnHardening } from '@/utils/spawnHappyCLI'
import { handLaunchPlanToWrapper, launchPlanMark, launchPlanStdio, waitForLaunchHandovers } from './launchHandover'

/**
 * Not a test: a runner that started a wrapper with a small plan (it sits in
 * the pipe's buffer at once) and then, by `RUNNER_MODE`:
 *   `exit-at-once` — went at once, as one that crashed or was killed does:
 *                   before the wrapper had loaded, let alone read its plan;
 *   `wait`        — stopped as a stopping runner does (`waitForLaunchHandovers`, with a cap wide enough for a loaded machine).
 * Says in one line on stdout how long it waited. For `launchHandover.bun.test.ts`.
 */
const mode = process.env.RUNNER_MODE
const plan = { relay: { token: 'x'.repeat(200) } }
const hardened = applySpawnHardening(process.execPath, [join(import.meta.dir, 'launchHandover.slowWrapper.fixture.ts')], { lowerPriority: true })
const wrapper = spawn(hardened.command, hardened.args, {
    cwd: join(import.meta.dir, '..', '..'),
    stdio: [launchPlanStdio(plan), 'pipe', 'pipe'],
    detached: true,
    env: { ...process.env, ...launchPlanMark(plan) },
})
// As the runner does: it collects the wrapper's standard output and error.
wrapper.stdout!.resume()
wrapper.stderr!.resume()
handLaunchPlanToWrapper(wrapper, plan)
const t0 = Date.now()
const outcome = mode === 'wait' ? await waitForLaunchHandovers(15_000) : 'not waited'
console.log(JSON.stringify({ runtime: `Bun ${Bun.version}`, waitedMs: Date.now() - t0, outcome }))
process.exit(0)
