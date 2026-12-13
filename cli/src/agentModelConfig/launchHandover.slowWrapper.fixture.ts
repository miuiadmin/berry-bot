import { appendFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

/**
 * Not a test: a wrapper as the runner starts it with a plan — it loads for a
 * moment, then reads the plan (the real `readSessionLaunch`, which tells the
 * runner so on standard error once it has) — and says what became of it to
 * the file named by OUT, because its pipes may lead nowhere. For
 * `launchHandover.bun.test.ts`.
 */
const out = process.env.OUT!
const say = (line: string): void => { try { appendFileSync(out, `${line}\n`) } catch { /* nowhere to say it */ } }

say('wrapper started')
// What the real wrapper has at this point: `runClaude.ts` / `runDsh.ts` read the plan near the top and
// register their crash handlers hundreds of lines later.
process.on('exit', (code) => say(`wrapper exit ${code}`))

// Loading the module graph comes first.
await sleep(700)
const { readSessionLaunch } = await import('./sessionLaunch')
say('wrapper read')
const plan = await readSessionLaunch()
say(`wrapper readSessionLaunch returned; plan=${plan === null ? 'null' : 'a plan'}`)
// What the real wrapper does next takes a while (everything of the session).
setTimeout(() => say('wrapper alive 800 ms after the plan was read'), 800)
setTimeout(() => say('wrapper alive 2 s after the plan was read'), 2_000)
