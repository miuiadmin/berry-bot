#!/usr/bin/env bun
/**
 * The pitfalls gate — the rules a retrospective produced, enforced instead of remembered.
 *
 * 0.2.9 → 0.2.23 fixed the same three shapes over and over (docs/DELIVERY_ARCHITECTURE_RETROSPECTIVE.md): a wait with no
 * end, an answer that was decided once and then believed forever, and a contract copied by hand into each client. Every
 * individual fix was correct; the class came back because nothing checked for it. This script is that check.
 *
 * Each rule names the bug that put it here. `--json` prints machine-readable findings; the default is one line per
 * finding, and exit code 1 when anything is found.
 *
 *   bun run check:pitfalls
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const root = join(import.meta.dir, '..')
const json = process.argv.includes('--json')

export type Finding = { rule: string; file: string; line: number; text: string; why: string }

type Rule = {
    id: string
    /** What this rule is here to stop — quoted in the finding so a reader knows why it matters. */
    why: string
    /** Directories (relative to the repo root) to scan, and the extensions to look at. */
    dirs: string[]
    extensions: string[]
    /** True when this line breaks the rule. */
    matches: (line: string, file: string, context: { text: string; index: number; offset: number }) => boolean
    /** Files the rule does not apply to (the rule's own source of truth, its tests). */
    except?: (file: string) => boolean
}


/** The codes the protocol defines, read from shared so the gate never keeps its own list. */
function protocolValues(file: string, marker: string): string[] {
    const source = readFileSync(join(root, file), 'utf8')
    const start = source.indexOf(marker)
    if (start === -1) return []
    const open = source.indexOf('[', start)
    const close = source.indexOf(']', open)
    return [...source.slice(open + 1, close).matchAll(/'([^']+)'/g)].map((match) => match[1]!)
}

const TASK_ERROR_CODES = protocolValues('shared/src/sessionTasks.ts', 'SessionTaskErrorCodeSchema = z.enum([')
const DELIVERY_VERDICTS = protocolValues('shared/src/deliveryVerify.ts', 'export const DELIVERY_VERDICTS')
const PROMPT_WAIT_REASONS = protocolValues('shared/src/queuedWait.ts', 'QUEUED_PROMPT_WAIT_REASONS = [')

/**
 * Does this `else` belong to a `when` that already names every value of the protocol enum? If it does, the `else` is
 * only for an unknown value and the rule lets it pass; if it does not, the `else` is hiding a case.
 */
function elseHidesACase(text: string, index: number, subject: string, all: string[]): boolean {
    const head = text.lastIndexOf(`when (${subject})`, index)
    if (head === -1) return false
    // The `else` must belong to *that* `when`: scan from its opening brace and drop out as soon as the block closes.
    // Without this, a later subjectless `when { … else -> … }` inherited the earlier block's coverage and was reported
    // as hiding a verdict (2026-12-18 review).
    const open = text.indexOf('{', head)
    if (open === -1 || open > index) return false
    let depth = 0
    for (let i = open; i < index; i += 1) {
        if (text[i] === '{') depth += 1
        else if (text[i] === '}') {
            depth -= 1
            if (depth === 0) return false
        }
    }
    if (depth === 0) return false
    // Comments are not branches: `// SESSION_STOPPED handled below` used to count as covering the case. String literals
    // are kept — bare-string `when` branches are a legitimate way to name a value.
    const block = text.slice(head, index).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    return all.some((value) => !block.includes(`"${value}"`) && !block.includes(`'${value}'`)
        && !block.includes(value.toUpperCase().replace(/-/g, '_')))
}

const stripCommentsForTimer = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')

/** `[]` when the delay is a literal/arithmetic expression of at least a second, `null` otherwise. */
function numericExpression(value: string): number | null {
    const trimmed = value.replace(/[\s_]/g, '')
    if (!/^[0-9*+]+$/.test(trimmed)) return null
    try {
        const total = trimmed.split('+').reduce((sum, term) =>
            sum + term.split('*').reduce((product, factor) => product * Number(factor), 1), 0)
        return Number.isFinite(total) ? total : null
    } catch {
        return null
    }
}

/** Does the `setTimeout`/`setInterval` call that starts at or after `offset` have a delay of a second or more? */
export function longTimerInCall(text: string, offset: number): boolean {
    const source = stripCommentsForTimer(text.slice(offset))
    const open = source.indexOf('(')
    if (open === -1) return false
    let depth = 0
    const args: string[] = []
    let current = ''
    for (let i = open; i < source.length; i += 1) {
        const character = source[i]!
        if (character === '(') { depth += 1; if (depth === 1) continue }
        if (character === ')') { depth -= 1; if (depth === 0) { args.push(current); break } }
        if (character === ',' && depth === 1) { args.push(current); current = ''; continue }
        current += character
    }
    if (args.length < 2) return false
    const value = numericExpression(args[args.length - 1] ?? '')
    return value !== null && value >= 1000
}

const isTest = (file: string) => /\.(test|spec)\.[a-z]+$/.test(file) || /\/test\//.test(file) || /\/__tests__\//.test(file)

/**
 * The files that MUST mention the pre-rename names: they read them to migrate or to keep a legacy install working.
 * The list only shrinks — a new file spelling com.berry.* is a finding.
 */
export const LEGACY_HAPI_MIGRATION_FILES = [
    'cli/src/runtime/compatibility.ts',
    'cli/src/runner/watchdog.ts',
    'cli/src/runner/launchdStandby.ts',
    'cli/src/runner/upgrade.ts',
    'cli/src/commands/codexDesktop.ts',
    'cli/src/ui/stdioCap.ts',
    'hub/src/config/paths.ts',
    'hub/src/hubUpgrade/executor.ts',
    'shared/src/scratchlistAttachments.ts',
    'deploy/scripts/swap-hub.sh',
    'deploy/scripts/migrate-local-naming.sh',
    'deploy/scripts/migrate-hub-naming.sh',
]

export const RULES: Rule[] = [
    {
        id: 'no-infinite-wait',
        why: 'a wait with no end is the class this project spent 14 releases fixing: "accepted" became permanent (`nextAt: Infinity`) and a lost receipt blocked the upgrade gate until the Core restarted',
        dirs: ['hub/src', 'cli/src', 'web/src', 'shared/src'],
        extensions: ['.ts', '.tsx'],
        // Any infinity that can be a wait: the field shapes we have used, plus `?? Infinity`, `.set(..., Infinity)` and
        // `Number.POSITIVE_INFINITY` — the three ways the first version of this rule let a forever-wait through.
        matches: (line) => {
            // Case-insensitive (`reconnectionAttempts`), signed (`-Infinity`), and the two "effectively forever"
            // spellings that walked past earlier versions (2026-12-18 review).
            const forever = /(?:Number\.POSITIVE_INFINITY|\bInfinity\b|Number\.MAX_SAFE_INTEGER|2_147_483_647)/
            // A name that *ends* in a moment word (`updatedAt`, `skeletonTouchUntil`, `callerDeadlineMs`) — a bare
            // `at:` or an unrelated `seq:` is not a deadline (2026-12-18 review: the first pattern flagged sort keys).
            const moment = /\b\w+(?:At|Until|Deadline\w*|Timeout\w*|Expires\w*|Attempts)\b\s*(:|\?\?|=>|=)/i
            if (!forever.test(line)) return false
            // An assignment of the two "never" stand-ins is a deadline whatever it is called (`NOT_ON_ITS_WAY = ...`).
            if (/\b\w+\s*=\s*(?:Number\.MAX_SAFE_INTEGER|2_147_483_647)\b/.test(line)) return true
            return moment.test(line) || /\.(set|push)<[^\n]*\([^\n]*(POSITIVE_INFINITY|\bInfinity\b)/.test(line)
        },
        except: (file) => isTest(file),
    },
    {
        id: 'no-long-literal-timer',
        why: 'a long wait written as a number cannot be reviewed, named or reasoned about — the "wait with no end" class arrived as anonymous literals; a delay over a second must be a named constant so its purpose and bound are in one place',
        dirs: ['hub/src', 'cli/src', 'shared/src', 'web/src'],
        extensions: ['.ts', '.tsx'],
        // Parsed as a whole call: the callback may contain commas, the call may span lines, and the delay may be an
        // arithmetic expression (`10 * 60_000`) — all three walked past the line-based version (2026-12-18 review).
        matches: (line, _file, context) => /\b(setTimeout|setInterval)\s*\(/.test(line)
            && longTimerInCall(context.text, context.offset),
        except: (file) => isTest(file) || file.endsWith('fixture.ts'),
    },
    {
        id: 'no-undated-retry-record',
        why: 'a retry record that says how many attempts but not when they resume is a wait with no end in disguise; it carries a `Wait` (source, deadline, expiry action) so "until when" has an answer',
        dirs: ['hub/src', 'cli/src'],
        extensions: ['.ts'],
        matches: (line, _file, context) => {
            if (!/\battempts\s*:/.test(line) || /\bwait\s*:/.test(line)) return false
            // The same object literal, a few lines either side, must carry the wait — and it is a *retry* record only
            // when it names the build it is retrying.
            const window = context.text.split('\n').slice(Math.max(0, context.index - 4), context.index + 5).join('\n')
            return /\bversion\s*:/.test(window) && !/\bwait\s*:/.test(window)
        },
        except: (file) => isTest(file),
    },
    {
        id: 'no-bare-ttl-field',
        why: 'a cache entry with a bare `expiresAt: number` has no source and no bound; entries carry a `Ttl` (ttlUntil/ttlExpired). A protocol lease field (a wire shape, not this process\'s cache) is listed here with its reason instead of silently passing',
        dirs: ['hub/src', 'cli/src', 'shared/src'],
        extensions: ['.ts'],
        matches: (line) => /\bexpiresAt\s*:\s*number\b/.test(line),
        except: (file) =>
            isTest(file)
            // The type itself, and the two wire shapes whose `expiresAt` is a lease on the *other* side of the protocol.
            || file.endsWith('shared/src/wait.ts')
            || file.endsWith('shared/src/workGraph.ts')
            || file.endsWith('shared/src/rpcMethods.ts')

    },
    {
        id: 'no-bare-wait-field',
        why: 'a wait kept as a bare number is a deadline nobody can describe or reuse — the name says what it waits for, the type says nothing about when it ends; waits carry a Wait (shared/src/wait.ts), reads ask waitBlocks/waitExpired',
        dirs: ['hub/src', 'cli/src', 'shared/src'],
        extensions: ['.ts'],
        matches: (line) =>
            /\b(retryAt|RetryAt|backoffUntil|blockedUntil|pausedUntil|nextRetryAt|recycleRetryAt|expiresAtFor|\w*Until\b|\w*Deadline\b|cooldown\w*|nextSlot\w*)\b\s*(:\s*number\b|=\s*0\b|=\s*new\s+Map<[^>]*number>|$)/.test(line)
            && /Map<[^>]*number>|:\s*number|=\s*0/.test(line),
        except: (file) =>
            isTest(file)
            // Protocol projections and stored columns: the number is what crosses the wire or the row, and is read
            // through `deadlinePassed`; plus two helpers that take a caller-computed deadline as a parameter.
            || file.endsWith('shared/src/sessionJobs.ts')
            || file.endsWith('hub/src/web/listJobState.ts')
            || file.endsWith('hub/src/store/bots.ts')
            || file.endsWith('cli/src/runner/otaDownload.ts')
            || file.endsWith('cli/src/claude/claudeRemote.ts'),
    },
    {
        id: 'no-literal-delivery-states',
        why: 'four writers each carried their own `delivery_state IN (...)` list and they disagreed — a `lost` row read back as `queued`, a stale verdict overwrote a live row; the lists live in hub/src/store/deliveryStateMachine.ts now',
        dirs: ['hub/src', 'cli/src'],
        extensions: ['.ts'],
        matches: (line) => /delivery_state\s*(NOT\s+)?IN\s*\(\s*'/.test(line),
        except: (file) => file.endsWith('store/deliveryStateMachine.ts') || isTest(file),
    },
    {
        id: 'no-literal-capability',
        why: 'a capability advertised as a literal was true for a session whose process never installed the answerer; the process must say what it can do, from the live value',
        dirs: ['cli/src', 'hub/src', 'web/src', 'shared/src'],
        extensions: ['.ts', '.tsx'],
        // Any capability that is a constant: `x: true`, `x = true`, or a ternary whose arms are booleans. A capability
        // must come from the live value (`this.deliveryVerifier !== null`), never from a literal (2026-12-18 review).
        matches: (line) =>
            /\b\w*(Capabilit\w*|\w+Capabilities|deliveryVerify|verifyDelivery)\s*[:=]\s*(?:true\b|Boolean\(true\)|[^,}\n]*\?\s*true\s*:\s*false\b)/.test(line)
            || /\b(deliveryVerify|verifyDelivery)\s*:\s*[^,}\n]*\?\s*true\b/.test(line),
        except: (file) => isTest(file),
    },
    {
        id: 'no-cached-remote-origin',
        why: 'the Core origin was captured when the Android graph was built, before the paired hub finished loading, so the update check silently asked GitHub again; remote addresses are read at call time',
        dirs: ['android/app/src/main/kotlin', 'android/core/data/src/main/kotlin'],
        extensions: ['.kt'],
        // The shape that bit us: a remote origin handed to a constructor (`coreReleaseUrl = hubRegistry.activeHubUrl…`),
        // decided once when the object graph was built. A local `val` inside a function is a read at call time, and a
        // lambda (`{ hubRegistry.activeHubUrl }`) is exactly the fix — both pass.
        matches: (line, _file, context) => {
            // A property initialized from the active hub's address: through `=`, through a declared type
            // (`val url: String = …`) or through `by lazy { … }` — the last two walked past the first regex
            // (2026-12-18 review). A local `val` inside a function and a lambda value still pass.
            const fromHub = /\b(hubRegistry|hubEntryManager|registry)\.(activeHubUrl|getActiveBaseUrl)\b/
            const assigned = /^ {4,}(private\s+)?(val\s+|var\s+)(?:\w+\s*)?(?::\s*[\w<>?, ]+)?\s*=\s*[^\{\n]*$/.test(line)
            const lazy = /^ {4,}(private\s+)?(val\s+)(?:\w+\s*)?(?::\s*[\w<>?, ]+)?\s*by\s+lazy\s*\{/.test(line)
            // A constructor argument (`coreReleaseUrl = registry.activeHubUrl,`) is the same capture.
            const constructorArg = /^ {4,}(private\s+)?\w+\s*=\s*[^\{\n]*$/.test(line) && fromHub.test(line)
            return (assigned || lazy || constructorArg) && fromHub.test(line)
                && isKotlinClassProperty(context.text, context.index)
        },
        except: (file) => isTest(file),
    },
    {
        id: 'no-else-on-task-error-code',
        why: 'a `when` over the task error codes ended in `else -> send_failed`, so a code the hub started sending read "sending failed" on Android while the Web named it (the `session_stopped` case)',
        dirs: ['android/app/src/main/kotlin'],
        extensions: ['.kt'],
        matches: (line, _file, context) => {
            if (!/^\s*else\s*->/.test(line)) return false
            // Only a `when` about the task codes, and only when it is missing one.
            const index = context.offset
            const head = context.text.lastIndexOf('when (code)', index)
            if (head === -1) return false
            if (!context.text.slice(head, index).includes('SessionTaskError.')) return false
            return elseHidesACase(context.text, index, 'code', TASK_ERROR_CODES)
        },
    },
    {
        id: 'no-new-legacy-hapi-identifier',
        why: 'the product is berry-bot: a new deploy path, LaunchAgent label, data dir or service name spelled with the pre-rename hapi name would drag a second legacy name into every future install (the rename never finishes)',
        dirs: ['cli/src', 'hub/src', 'shared/src', 'web/src', 'deploy/scripts'],
        extensions: ['.ts', '.tsx', '.sh'],
        // The literals the rename exists to remove: launchd labels, the hub unit, the database/home paths, the
        // operator's binary. Wire fields, headers, localId prefixes, MCP names and the upstream repository are out of
        // this list on purpose — those stay for compatibility (docs/NAMING.md).
        matches: (line) =>
            /com\.(?:user\.)?hapi\./.test(line)
            || /\bhapi-hub\b/.test(line)
            || /\bhapi\.db\b/.test(line)
            || /~\/\.hapi\b/.test(line)
            || /\/root\/\.hapi\b/.test(line)
            || /\.hapi-happy-guard\b/.test(line)
            || /\/usr\/local\/bin\/hapi\b/.test(line),
        except: (file) => isTest(file) || LEGACY_HAPI_MIGRATION_FILES.some((entry) => file.replace(/\\/g, '/').endsWith(entry)),
    },
    {
        id: 'no-else-on-delivery-verdict',
        why: 'a `when` over the protocol verdicts ended in `else ->`, so a verdict the hub started sending fell through to a sentence about something else (the Web said "delivery unverified" while Android said "it may have run")',
        dirs: ['android/app/src/main/kotlin', 'android/core'],
        extensions: ['.kt'],
        matches: (line, _file, context) => {
            if (!/^\s*else\s*->/.test(line)) return false
            // Only inside a `when` whose subject is the verdict, and only when it is missing one.
            return elseHidesACase(context.text, context.offset, 'deliveryVerdict', DELIVERY_VERDICTS)
        },
    },
    {
        id: 'no-bridge-protocol-approximation',
        why: 'K1-3: the core bridge reads protocol fields (SessionDto / SessionView / timeline rows) and must not re-derive them from an older field — lastUserMessageAt from updatedAt or lastEventAt, contentRevision from lastSeq, or a made-up BEFORE_ANY_SEQ cursor. A protocol field that does not exist yet is added to the protocol, not approximated in the bridge',
        dirs: ['web/src/core-bridge'],
        extensions: ['.ts', '.tsx'],
        matches: (line) => {
            // The retired cursor sentinel of the two-request message page (M7.4 replaced it with the journal seq cursor).
            if (/\bBEFORE_ANY_SEQ\b/.test(line)) return true
            // A protocol clock re-derived from a different one. Reading both in one fingerprint list is fine — the
            // approximation is an assignment of one as the other (`lastUserMessageAt: dto.lastUserMessageAt ?? updatedAt`).
            if (/\blastUserMessageAt\s*[:=]\s*[^\n]*\b(updatedAt|lastEventAt|createdAt)\b/.test(line)) return true
            // The content revision (the unread clock) taken from the event-log head instead of transcriptSeq.
            if (/\bcontentRevision\s*[:=]\s*[^\n]*\.lastSeq\b/.test(line)) return true
            return false
        },
        except: (file) => isTest(file),
    },
    {
        id: 'no-else-on-prompt-wait-reason',
        why: 'a `when` over the reasons a queued prompt waits ended in `else ->`, so a reason the hub started sending fell through to the sentence about a stuck session — the very sentence these reasons exist to replace (2026-12-25)',
        dirs: ['android/app/src/main/kotlin', 'android/core'],
        extensions: ['.kt'],
        matches: (line, _file, context) => {
            if (!/^\s*else\s*->/.test(line)) return false
            // Only inside a `when` whose subject is the prompt-wait reason, and only when it is missing one.
            return elseHidesACase(context.text, context.offset, 'promptWaitReason', PROMPT_WAIT_REASONS)
        },
    },
]

function walk(dir: string, extensions: string[], out: string[] = []): string[] {
    let entries: string[]
    try {
        entries = readdirSync(dir)
    } catch {
        return out
    }
    for (const entry of entries) {
        if (entry === 'node_modules' || entry === 'dist' || entry === '.git' || entry === 'build') continue
        const full = join(dir, entry)
        if (statSync(full).isDirectory()) walk(full, extensions, out)
        else if (extensions.some((extension) => entry.endsWith(extension))) out.push(full)
    }
    return out
}

/**
 * Is this line a property initializer of a class body (decided once, when the object is built) rather than a local
 * `val` inside a function (read at call time)? Tracks the enclosing block: a member initializer sits at brace depth 1
 * inside a `class`/`object`, never inside a `fun`.
 */
export function isKotlinClassProperty(text: string, index: number): boolean {
    const lines = text.split('\n')
    const stack: Array<'class' | 'object' | 'fun' | 'other'> = []
    let depth = 0
    for (let i = 0; i < index; i += 1) {
        const line = lines[i]!
        const code = line.replace(/\/\/.*$/, '')
        for (const character of code) {
            if (character === '{') {
                const head = code.slice(0, code.indexOf('{'))
                const kind = /\b(fun|init)\b/.test(head) ? 'fun'
                    : /\b(class|object)\b/.test(head) ? 'class'
                        : 'other'
                stack.push(kind as 'class' | 'object' | 'fun' | 'other')
                depth += 1
            } else if (character === '}') {
                stack.pop()
                depth -= 1
            }
        }
    }
    if (depth !== 1) return false
    return stack[stack.length - 1] === 'class'
}

export function scanText(rule: Rule, file: string, text: string): Finding[] {
    if (rule.except?.(file)) return []
    const findings: Finding[] = []
    // The character offset of each line, so a rule can ask "where in the file is this?" — `index` is the line number,
    // and `text.indexOf(line)` found the *first* identical line instead (2026-12-18 review).
    let offset = 0
    text.split('\n').forEach((line, index) => {
        const lineOffset = offset
        offset += line.length + 1
        const trimmed = line.trim()
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('--')) return
        // An explicit, reasoned exemption: `pitfalls-exempt: <why>` on the line. A sort rank is not a wait, and saying so
        // where the number is beats a rule that has to guess (2026-12-18 review).
        if (/pitfalls-exempt:\s*\S/.test(line)) return
        if (rule.matches(line, file, { text, index, offset: lineOffset })) {
            findings.push({ rule: rule.id, file: relative(root, file), line: index + 1, text: trimmed.slice(0, 160), why: rule.why })
        }
    })
    return findings
}

export function runRules(): Finding[] {
    const findings: Finding[] = []
    for (const rule of RULES) {
        for (const dir of rule.dirs) {
            for (const file of walk(join(root, dir), rule.extensions)) {
                findings.push(...scanText(rule, file, readFileSync(file, 'utf8')))
            }
        }
    }
    return findings
}

if (import.meta.main) {
    const findings = runRules()
    if (json) {
        console.log(JSON.stringify({ rules: RULES.map((rule) => rule.id), findings }, null, 2))
    } else if (findings.length === 0) {
        console.log(`check-pitfalls: ${RULES.length} rules, no findings`)
    } else {
        for (const finding of findings) {
            console.log(`${finding.file}:${finding.line} [${finding.rule}] ${finding.text}`)
            console.log(`    why: ${finding.why}`)
        }
        console.log(`check-pitfalls: ${findings.length} finding(s) across ${RULES.length} rules`)
    }
    process.exit(findings.length === 0 ? 0 : 1)
}
