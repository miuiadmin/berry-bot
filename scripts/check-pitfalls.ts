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
    matches: (line: string, file: string, context: { text: string; index: number }) => boolean
    /** Files the rule does not apply to (the rule's own source of truth, its tests). */
    except?: (file: string) => boolean
}

const isTest = (file: string) => /\.(test|spec)\.[a-z]+$/.test(file) || /\/test\//.test(file) || /\/__tests__\//.test(file)

export const RULES: Rule[] = [
    {
        id: 'no-infinite-wait',
        why: 'a wait with no end is the class this project spent 14 releases fixing: "accepted" became permanent (`nextAt: Infinity`) and a lost receipt blocked the upgrade gate until the Core restarted',
        dirs: ['hub/src', 'cli/src', 'web/src', 'shared/src'],
        extensions: ['.ts', '.tsx'],
        matches: (line) => /\b(nextAt|deadlineAt|expiresAt|retryAt|waitUntil)\s*:\s*Infinity\b/.test(line),
    },
    {
        id: 'no-literal-delivery-states',
        why: 'four writers each carried their own `delivery_state IN (...)` list and they disagreed — a `lost` row read back as `queued`, a stale verdict overwrote a live row; the lists live in hub/src/store/deliveryStateMachine.ts now',
        dirs: ['hub/src', 'cli/src'],
        extensions: ['.ts'],
        matches: (line) => /delivery_state\s+IN\s*\(\s*'/.test(line),
        except: (file) => file.endsWith('store/deliveryStateMachine.ts') || file.endsWith('store/deliveryStateMachine.test.ts'),
    },
    {
        id: 'no-literal-capability',
        why: 'a capability advertised as a literal was true for a session whose process never installed the answerer; the process must say what it can do, from the live value',
        dirs: ['cli/src', 'hub/src'],
        extensions: ['.ts'],
        matches: (line) => /\bdeliveryVerify\s*:\s*true\b/.test(line),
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
        matches: (line, _file, context) =>
            /^ {4,}(private\s+)?(val\s+|var\s+)?\w*([Oo]rigin|[Uu]rl|[Uu]rlProvider|[Uu]rlProvider)?\s*=\s*[^\{\n]*\b(hubRegistry|hubEntryManager|registry)\.(activeHubUrl|getActiveBaseUrl)\b/.test(line)
            && isKotlinClassProperty(context.text, context.index),
        except: (file) => isTest(file),
    },
    {
        id: 'no-else-on-delivery-verdict',
        why: 'a `when` over the protocol verdicts ended in `else ->`, so a verdict the hub started sending fell through to a sentence about something else (the Web said "delivery unverified" while Android said "it may have run")',
        dirs: ['android/app/src/main/kotlin', 'android/core'],
        extensions: ['.kt'],
        matches: (line, _file, context) => {
            if (!/^\s*else\s*->/.test(line)) return false
            // Only inside a `when` whose subject is the verdict: look back for its header in the same text.
            const head = context.text.lastIndexOf('when (deliveryVerdict)', context.text.indexOf(line))
            return head !== -1 && context.text.indexOf(line) - head < 1200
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
    text.split('\n').forEach((line, index) => {
        const trimmed = line.trim()
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('--')) return
        if (rule.matches(line, file, { text, index })) {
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
