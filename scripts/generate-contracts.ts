#!/usr/bin/env bun
/**
 * Generate the Kotlin half of the cross-end contracts from `shared/`.
 *
 * A retrospective (docs/DELIVERY_ARCHITECTURE_RETROSPECTIVE.md) found the same failure four times: a new delivery verdict
 * or task error code was added to `shared/`, the Web side (which derives its types from the protocol) followed, and the
 * Kotlin side — a hand-copied enum, a hand-copied set of limits — silently fell through to a `else` branch that said
 * something else. `shared/tokens` and `shared/icons` already have generated, checked artifacts; these do now too.
 *
 *   bun scripts/generate-contracts.ts           # write
 *   bun scripts/generate-contracts.ts --check   # fail when the checked-in files are stale (CI)
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

const root = join(import.meta.dir, '..')
const check = process.argv.includes('--check')

const read = (path: string) => readFileSync(join(root, path), 'utf8')

/** `export const NAME = <expr>` numbers, evaluated the way the protocol writes them (sums and products only). */
function numberConstants(source: string, prefix: string): Array<{ name: string; value: number }> {
    const pattern = new RegExp(`export const ${prefix}([A-Z0-9_]+) = ([0-9_*\\s]+)`, 'g')
    const out: Array<{ name: string; value: number }> = []
    for (const match of source.matchAll(pattern)) {
        const value = match[2]!
            .split('*')
            .reduce((acc, part) => acc * Number(part.trim().replace(/_/g, '')), 1)
        if (!Number.isFinite(value)) throw new Error(`generate-contracts: cannot read ${prefix}${match[1]}`)
        out.push({ name: match[1]!, value })
    }
    return out
}

/** `export const SOMETHING_VERDICTS/CODES = [...] as const` string tuples. */
function stringTuple(source: string, marker: string): string[] {
    const start = source.indexOf(marker)
    if (start === -1) throw new Error(`generate-contracts: ${marker} not found`)
    const open = source.indexOf('[', start)
    const close = source.indexOf(']', open)
    return [...source.slice(open + 1, close).matchAll(/'([^']+)'/g)].map((m) => m[1]!)
}

const kotlinConst = (name: string, value: string) => `    const val ${name} = "${value}"`
const kotlinNumber = (name: string, value: number) =>
    `    const val ${name}: ${Number.isSafeInteger(value) && Math.abs(value) < 2 ** 31 ? 'Int' : 'Long'} = ${value.toLocaleString('en-US').replace(/,/g, '_')}`

const deliverySource = read('shared/src/deliveryVerify.ts')
const verdicts = stringTuple(deliverySource, 'export const DELIVERY_VERDICTS')

const tasksSource = read('shared/src/sessionTasks.ts')
const limits = numberConstants(tasksSource, 'SESSION_TASK_')
const errorCodes = stringTuple(tasksSource, 'SessionTaskErrorCodeSchema = z.enum([')
const waitingReasons = stringTuple(tasksSource, 'SESSION_TASK_WAITING_REASONS = [')
const promptWaitReasons = stringTuple(read('shared/src/queuedWait.ts'), 'QUEUED_PROMPT_WAIT_REASONS = [')

const target = 'android/core/protocol/src/main/kotlin/app/berry/protocol/wire/GeneratedContracts.kt'
const body = `// GENERATED FILE — do not edit by hand.
// Source: shared/src/deliveryVerify.ts (DELIVERY_VERDICTS), shared/src/sessionTasks.ts (limits and error codes), shared/src/queuedWait.ts.
// Regenerate with \`bun run gen:contracts\`; CI runs \`bun run gen:contracts:check\` so a missing case fails the build instead
// of falling through to a sentence about something else.
package app.berry.protocol.wire

/** The delivery verdicts of \`shared/src/deliveryVerify.ts\` (\`DELIVERY_VERDICTS\`). */
object DeliveryVerdicts {
${verdicts.map((v) => kotlinConst(v.toUpperCase().replace(/-/g, '_'), v)).join('\n')}

    /** Every verdict, in protocol order: the one list a \`when\` must cover. */
    val ALL: List<String> = listOf(${verdicts.map((v) => `"${v}"`).join(', ')})
}

/** The task error codes of \`shared/src/sessionTasks.ts\` (\`SessionTaskErrorCodeSchema\`). */
object SessionTaskErrorCodes {
${errorCodes.map((code) => kotlinConst(code.toUpperCase(), code)).join('\n')}

    val ALL: List<String> = listOf(${errorCodes.map((code) => `"${code}"`).join(', ')})
}

/** Why a task is waiting (SESSION_TASK_WAITING_REASONS) — a new reason must be named here, not fall into an else. */
object SessionTaskWaitingReasons {
${waitingReasons.map((reason) => kotlinConst(reason.toUpperCase(), reason)).join('\n')}

    val ALL: List<String> = listOf(${waitingReasons.map((reason) => `"${reason}"`).join(', ')})
}

/** What a prompt in the queue is waiting for (QUEUED_PROMPT_WAIT_REASONS) — a new reason must be named here, not fall into an else. */
object QueuedPromptWaitReasons {
${promptWaitReasons.map((reason) => kotlinConst(reason.toUpperCase(), reason)).join('\n')}

    val ALL: List<String> = listOf(${promptWaitReasons.map((reason) => `"${reason}"`).join(', ')})
}

/** The task limits of \`shared/src/sessionTasks.ts\` — the hub enforces these; the client must offer the same bounds. */
object SessionTaskLimits {
${limits.map(({ name, value }) => kotlinNumber(name.replace(/_/g, '_'), value)).join('\n')}
}
`

const path = join(root, target)
if (check) {
    if (!existsSync(path) || readFileSync(path, 'utf8') !== body) {
        console.error(`generate-contracts: ${target} is stale — run \`bun run gen:contracts\``)
        process.exit(1)
    }
    console.log(`generate-contracts: ${target} is up to date (${verdicts.length} verdicts, ${errorCodes.length} codes, ${waitingReasons.length} wait reasons, ${promptWaitReasons.length} prompt wait reasons, ${limits.length} limits)`)
} else {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, body)
    console.log(`generate-contracts: wrote ${target} (${verdicts.length} verdicts, ${errorCodes.length} codes, ${waitingReasons.length} wait reasons, ${promptWaitReasons.length} prompt wait reasons, ${limits.length} limits)`)
}
