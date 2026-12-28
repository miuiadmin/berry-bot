import { describe, expect, it } from 'bun:test'
import { isKotlinClassProperty, RULES, scanText } from './check-pitfalls'

/**
 * The pitfalls gate's own test: every rule must catch the shape it was written for, and must not flag the shape that is
 * already correct. A gate that only ever passes is a comment; a gate that flags working code gets deleted.
 */
const rule = (id: string) => RULES.find((candidate) => candidate.id === id)!

function hits(id: string, file: string, text: string) {
    return scanText(rule(id), file, text)
}

describe('no-infinite-wait', () => {
    it('catches an acceptance that never expires', () => {
        expect(hits('no-infinite-wait', 'hub/src/sync/x.ts', "this.attempts.set(key, { version, attempts: 4, nextAt: Infinity })")).toHaveLength(1)
    })

    it('leaves a bounded wait alone, and ignores the comment that explains it', () => {
        expect(hits('no-infinite-wait', 'hub/src/sync/x.ts', 'nextAt: this.now() + AUTO_UPGRADE_VERIFY_MS,')).toHaveLength(0)
        expect(hits('no-infinite-wait', 'hub/src/sync/x.ts', '// the old `nextAt: Infinity` meant a build that never landed')).toHaveLength(0)
    })
})

describe('no-literal-delivery-states', () => {
    it('catches a writer with its own state list', () => {
        expect(hits('no-literal-delivery-states', 'hub/src/store/messages.ts', "AND delivery_state IN ('indeterminate', 'absent')")).toHaveLength(1)
    })

    it('leaves the table itself alone, and accepts a list built from it', () => {
        expect(hits('no-literal-delivery-states', 'hub/src/store/deliveryStateMachine.ts', "AND delivery_state IN ('x')")).toHaveLength(0)
        expect(hits('no-literal-delivery-states', 'hub/src/store/messages.ts', "AND delivery_state IN (${sqlList(deliveryFromStates('lost', 'clock'))})")).toHaveLength(0)
    })
})

describe('no-literal-capability', () => {
    it('catches a capability that is always true', () => {
        expect(hits('no-literal-capability', 'cli/src/api/apiSession.ts', 'deliveryVerify: true,')).toHaveLength(1)
    })

    it('accepts a capability read from the live value, and its test', () => {
        expect(hits('no-literal-capability', 'cli/src/api/apiSession.ts', 'deliveryVerify: this.deliveryVerifier !== null,')).toHaveLength(0)
        expect(hits('no-literal-capability', 'cli/src/api/apiSession.test.ts', 'deliveryVerify: true')).toHaveLength(0)
    })
})

describe('no-cached-remote-origin', () => {
    const source = [
        'class AppGraph(context: Context) {',
        '    private val registry = HubRegistry(storage)',
        '    val updateChecker = UpdateChecker(',
        '        coreOrigin = { registry.activeHubUrl },',
        '    )',
        '    val broken = UpdateChecker(',
        '        coreReleaseUrl = registry.activeHubUrl,',
        '    )',
        '    fun read() {',
        '        val currentUrl = registry.activeHubUrl',
        '        println(currentUrl)',
        '    }',
        '}',
    ].join('\n')

    it('catches a remote origin captured by a class-body property or constructor argument', () => {
        const findings = scanText(rule('no-cached-remote-origin'), 'android/app/src/main/kotlin/di/AppGraph.kt', source)
        expect(findings).toHaveLength(1)
        expect(findings[0]!.text).toContain('coreReleaseUrl = registry.activeHubUrl')
    })

    it('accepts a lambda, and a local read inside a function', () => {
        const lines = source.split('\n')
        // The lambda and the function-local read are the correct shapes; neither is a class-body initializer.
        expect(isKotlinClassProperty(source, lines.findIndex((line) => line.includes('coreOrigin =')))).toBe(true)
        expect(isKotlinClassProperty(source, lines.findIndex((line) => line.includes('val currentUrl')))).toBe(false)
    })
})

describe('no-undated-retry-record', () => {
    it('catches a retry record that never says when it resumes', () => {
        const text = 'this.attempts.set(key, {\n    version: decision.to,\n    attempts: 3,\n    nextAt: this.now() + MS,\n})'
        expect(hits('no-undated-retry-record', 'hub/src/sync/x.ts', text)).toHaveLength(1)
    })

    it('accepts one that carries a Wait, and a plain object that merely counts attempts', () => {
        const dated = 'this.attempts.set(key, {\n    version: decision.to,\n    attempts: 3,\n    wait: waitUntil(\'x\', 1, \'retry\'),\n})'
        expect(hits('no-undated-retry-record', 'hub/src/sync/x.ts', dated)).toHaveLength(0)
        expect(hits('no-undated-retry-record', 'cli/src/x.ts', 'const claimService = async (attempts: number) => {')).toHaveLength(0)
    })
})

describe('no-bare-wait-field', () => {
    it('catches a wait kept as a bare number', () => {
        expect(hits('no-bare-wait-field', 'hub/src/sync/x.ts', 'private readonly retryAt = new Map<string, number>()')).toHaveLength(1)
        expect(hits('no-bare-wait-field', 'hub/src/sync/x.ts', 'private pausedUntil = 0')).toHaveLength(1)
        expect(hits('no-bare-wait-field', 'hub/src/sync/x.ts', 'private graceUntil = 0')).toHaveLength(1)
        expect(hits('no-bare-wait-field', 'hub/src/sync/x.ts', 'private readonly cooldownUntil: number')).toHaveLength(1)
    })

    it('accepts a Wait, and a plain field that merely has a similar name', () => {
        expect(hits('no-bare-wait-field', 'hub/src/sync/x.ts', 'private readonly retryWait = new Map<string, Wait>()')).toHaveLength(0)
        expect(hits('no-bare-wait-field', 'hub/src/sync/x.ts', 'const retryDelay = 15_000')).toHaveLength(0)
        expect(hits('no-bare-wait-field', 'hub/src/sync/x.ts', 'private readonly updateDeadlineMs: number')).toHaveLength(0)
    })
})

describe('no-bare-ttl-field', () => {
    it('catches a cache entry whose lifetime is a number', () => {
        expect(hits('no-bare-ttl-field', 'cli/src/modules/common/xModels.ts', '    expiresAt: number')).toHaveLength(1)
    })

    it('accepts a Ttl, the type definition, and a wire lease — and no internal cache is exempt any more', () => {
        expect(hits('no-bare-ttl-field', 'cli/src/modules/common/xModels.ts', '    ttl: Ttl')).toHaveLength(0)
        expect(hits('no-bare-ttl-field', 'shared/src/wait.ts', 'type Ttl = { source: string; expiresAt: number }')).toHaveLength(0)
        expect(hits('no-bare-ttl-field', 'shared/src/rpcMethods.ts', 'expiresAt: number')).toHaveLength(0)
        expect(hits('no-bare-ttl-field', 'hub/src/web/routes/git.ts', '    expiresAt: number')).toHaveLength(1)
    })
})

describe('pitfalls-exempt 标记', () => {
    it('lets a line pass only when it carries a reason', () => {
        expect(hits('no-infinite-wait', 'web/src/lib/x.ts', 'const RANK = Number.MAX_SAFE_INTEGER // pitfalls-exempt: sort rank')).toHaveLength(0)
        expect(hits('no-infinite-wait', 'web/src/lib/x.ts', 'const RANK = Number.MAX_SAFE_INTEGER // pitfalls-exempt:')).toHaveLength(1)
    })
})

describe('no-cached-remote-origin 的形态', () => {
    const file = 'android/app/src/main/kotlin/app/berry/companion/di/AppGraph.kt'

    it('catches a typed property and a lazy one, not only a bare `=`', () => {
        expect(scanText(rule('no-cached-remote-origin'), file, 'class A {\n    val coreOrigin: String = hubRegistry.activeHubUrl\n}')).toHaveLength(1)
        expect(scanText(rule('no-cached-remote-origin'), file, 'class A {\n    val coreOrigin by lazy { hubRegistry.activeHubUrl }\n}')).toHaveLength(1)
    })

    it('still accepts the lambda value and a read inside a function', () => {
        expect(scanText(rule('no-cached-remote-origin'), file, 'class A {\n    val coreOrigin = { hubRegistry.activeHubUrl }\n}')).toHaveLength(0)
        expect(scanText(rule('no-cached-remote-origin'), file, 'fun f() {\n    val currentUrl = hubRegistry.activeHubUrl\n}')).toHaveLength(0)
    })
})

describe('no-literal-capability 的形态', () => {
    it('catches a literal, a comparison and a ternary — but not the live value', () => {
        expect(hits('no-literal-capability', 'cli/src/api/x.ts', 'deliveryVerify: true,')).toHaveLength(1)
        expect(hits('no-literal-capability', 'cli/src/api/x.ts', 'deliveryVerify: verifier !== null ? true : false,')).toHaveLength(1)
        expect(hits('no-literal-capability', 'cli/src/api/x.ts', 'deliveryVerify: this.deliveryVerifier !== null,')).toHaveLength(0)
    })
})

describe('no-long-literal-timer 的整调用解析', () => {
    it('follows a call across lines and evaluates an arithmetic delay', () => {
        const multiLine = 'window.setTimeout(() => {\n  resolve()\n}, 30_000)'
        expect(scanText(rule('no-long-literal-timer'), 'web/src/x.ts', multiLine)).toHaveLength(1)
        expect(scanText(rule('no-long-literal-timer'), 'hub/src/x.ts', 'setInterval(() => sweep(), 10 * 60_000)')).toHaveLength(1)
        expect(scanText(rule('no-long-literal-timer'), 'hub/src/x.ts', 'setTimeout(done, 50)')).toHaveLength(0)
        expect(scanText(rule('no-long-literal-timer'), 'hub/src/x.ts', 'setTimeout(done, RETRY_MS)')).toHaveLength(0)
    })
})

describe('no-infinite-wait 的形态', () => {
    it('catches case-insensitive names, negative infinity and the two stand-ins for forever', () => {
        expect(hits('no-infinite-wait', 'web/src/hooks/x.ts', 'reconnectionAttempts: Infinity,')).toHaveLength(1)
        expect(hits('no-infinite-wait', 'web/src/lib/x.ts', 'const NOT_ON_ITS_WAY = Number.MAX_SAFE_INTEGER')).toHaveLength(1)
        expect(hits('no-infinite-wait', 'web/src/lib/x.ts', 'const deadlineAt = 2_147_483_647')).toHaveLength(1)
    })

    it('leaves a sort key and a duration alone', () => {
        expect(hits('no-infinite-wait', 'web/src/lib/x.ts', 'seq: Number.MAX_SAFE_INTEGER')).toHaveLength(0)
        expect(hits('no-infinite-wait', 'cli/src/x.ts', 'private readonly updateDeadlineMs: number')).toHaveLength(0)
    })
})

describe('no-long-literal-timer', () => {
    it('catches a long wait written as a bare number', () => {
        expect(hits('no-long-literal-timer', 'hub/src/sync/x.ts', 'this.timer = setTimeout(() => void tick(), 30_000)')).toHaveLength(1)
        expect(hits('no-long-literal-timer', 'cli/src/api/x.ts', 'this.timer = setInterval(() => this.flush(), 1000)')).toHaveLength(1)
    })

    it('accepts a named constant, a short tick, and a test fixture', () => {
        expect(hits('no-long-literal-timer', 'hub/src/sync/x.ts', 'this.timer = setTimeout(() => void tick(), AUTO_UPGRADE_FIRST_PASS_MS)')).toHaveLength(0)
        expect(hits('no-long-literal-timer', 'hub/src/sync/x.ts', 'setTimeout(done, 50)')).toHaveLength(0)
        expect(hits('no-long-literal-timer', 'hub/src/sync/x.test.ts', 'setTimeout(done, 30_000)')).toHaveLength(0)
    })
})

describe('no-else-on-delivery-verdict', () => {
    it('catches a verdict `when` that hides a missing case behind else', () => {
        const kotlin = 'fun notice(v: String?) = when (deliveryVerdict) {\n    "held" -> 1\n    else -> 2\n}\n'
        expect(hits('no-else-on-delivery-verdict', 'android/app/src/main/kotlin/x.kt', kotlin)).toHaveLength(1)
    })

    it('accepts a `when` that names every verdict, even with an else for unknown values', () => {
        const kotlin = 'fun notice(v: String?) = when (deliveryVerdict) {\n'
            + '    DeliveryVerdicts.INVOKED -> 0\n    DeliveryVerdicts.HELD -> 1\n    DeliveryVerdicts.ABSENT -> 2\n'
            + '    DeliveryVerdicts.LOST -> 3\n    DeliveryVerdicts.UNKNOWN -> 4\n    else -> 5\n}\n'
        expect(hits('no-else-on-delivery-verdict', 'android/app/src/main/kotlin/x.kt', kotlin)).toHaveLength(0)
    })
})

describe('no-else-on-task-error-code', () => {
    it('catches a code `when` whose else would name a new code wrongly', () => {
        const kotlin = 'fun words(code: String) = when (code) {\n'
            + '    SessionTaskError.MACHINE_OFFLINE -> 1\n    else -> 2\n}\n'
        expect(hits('no-else-on-task-error-code', 'android/app/src/main/kotlin/x.kt', kotlin)).toHaveLength(1)
    })

    it('accepts a `when` that names every code the protocol defines', () => {
        const kotlin = 'fun words(code: String) = when (code) {\n'
            + '    SessionTaskError.MACHINE_OFFLINE -> 1\n    SessionTaskError.SESSION_UNAVAILABLE -> 2\n'
            + '    SessionTaskError.SESSION_ARCHIVED -> 3\n    SessionTaskError.SESSION_STOPPED -> 4\n'
            + '    SessionTaskError.PROMPT_INDETERMINATE -> 5\n    SessionTaskError.PROMPT_NOT_TAKEN -> 6\n'
            + '    SessionTaskError.SEND_FAILED -> 7\n    else -> 8\n}\n'
        expect(hits('no-else-on-task-error-code', 'android/app/src/main/kotlin/x.kt', kotlin)).toHaveLength(0)
    })
})

describe('no-else-on-prompt-wait-reason', () => {
    it('catches a prompt-wait `when` whose else would read as a stuck session', () => {
        const kotlin = 'fun notice(promptWaitReason: String) = when (promptWaitReason) {\n'
            + '    QueuedPromptWaitReasons.AGENT_TURN -> 1\n    else -> 2\n}\n'
        expect(hits('no-else-on-prompt-wait-reason', 'android/app/src/main/kotlin/x.kt', kotlin)).toHaveLength(1)
    })

    it('accepts a `when` that names every reason the protocol defines', () => {
        const kotlin = 'fun notice(promptWaitReason: String) = when (promptWaitReason) {\n'
            + '    QueuedPromptWaitReasons.AGENT_TURN -> 1\n    QueuedPromptWaitReasons.AWAITING_USER -> 2\n'
            + '    QueuedPromptWaitReasons.AGENT_STARTING -> 3\n    QueuedPromptWaitReasons.AGENT_OFFLINE -> 4\n'
            + '    QueuedPromptWaitReasons.SESSION_ARCHIVED -> 5\n'
            + '    QueuedPromptWaitReasons.DISPATCHING -> 6\n    else -> 7\n}\n'
        expect(hits('no-else-on-prompt-wait-reason', 'android/app/src/main/kotlin/x.kt', kotlin)).toHaveLength(0)
    })

    it('catches the one reason left out when the protocol grows (0.2.80 added session_archived)', () => {
        const kotlin = 'fun notice(promptWaitReason: String) = when (promptWaitReason) {\n'
            + '    QueuedPromptWaitReasons.AGENT_TURN -> 1\n    QueuedPromptWaitReasons.AWAITING_USER -> 2\n'
            + '    QueuedPromptWaitReasons.AGENT_STARTING -> 3\n    QueuedPromptWaitReasons.AGENT_OFFLINE -> 4\n'
            + '    QueuedPromptWaitReasons.DISPATCHING -> 5\n    else -> 6\n}\n'
        expect(hits('no-else-on-prompt-wait-reason', 'android/app/src/main/kotlin/x.kt', kotlin)).toHaveLength(1)
    })
})

describe('no-bridge-protocol-approximation', () => {
    it('catches a protocol clock re-derived from an older field, and the retired cursor sentinel', () => {
        expect(hits('no-bridge-protocol-approximation', 'web/src/core-bridge/projections.ts', 'lastUserMessageAt: dto.lastUserMessageAt ?? dto.updatedAt,')).toHaveLength(1)
        expect(hits('no-bridge-protocol-approximation', 'web/src/core-bridge/projections.ts', 'contentRevision: dto.lastSeq,')).toHaveLength(1)
        expect(hits('no-bridge-protocol-approximation', 'web/src/core-bridge/facade.ts', 'nextBeforeSeq = BEFORE_ANY_SEQ')).toHaveLength(1)
    })

    it('accepts the protocol field read directly, and a test fixture', () => {
        expect(hits('no-bridge-protocol-approximation', 'web/src/core-bridge/projections.ts', 'lastUserMessageAt: dto.lastUserMessageAt ?? undefined,')).toHaveLength(0)
        expect(hits('no-bridge-protocol-approximation', 'web/src/core-bridge/events.ts', 'dto.interactionMode, dto.lastEventAt, dto.lastUserMessageAt ?? null, dto.model,')).toHaveLength(0)
        expect(hits('no-bridge-protocol-approximation', 'web/src/core-bridge/projections.ts', 'contentRevision: contentRevisionOf(dto, view),')).toHaveLength(0)
        expect(hits('no-bridge-protocol-approximation', 'web/src/core-bridge/projections.test.ts', 'lastUserMessageAt: dto.updatedAt,')).toHaveLength(0)
    })
})

describe('no-new-legacy-hapi-identifier', () => {
    it('catches a new launchd label, unit name or data path spelled with the pre-rename hapi name', () => {
        expect(hits('no-new-legacy-hapi-identifier', 'cli/src/runner/newThing.ts', "const label = 'com.hapi.watchdog'")).toHaveLength(1)
        expect(hits('no-new-legacy-hapi-identifier', 'deploy/scripts/new.sh', 'SERVICE="hapi-hub"')).toHaveLength(1)
        expect(hits('no-new-legacy-hapi-identifier', 'hub/src/new.ts', "const db = join(home, 'hapi.db')")).toHaveLength(1)
        expect(hits('no-new-legacy-hapi-identifier', 'cli/src/new.ts', "const home = join(home, '.hapi-happy-guard')")).toHaveLength(1)
    })

    it('leaves the current berry-bot names, tests and external identities alone', () => {
        expect(hits('no-new-legacy-hapi-identifier', 'cli/src/runner/newThing.ts', "const label = 'com.berry.bot.watchdog'")).toHaveLength(0)
        expect(hits('no-new-legacy-hapi-identifier', 'cli/src/runner/watchdog.test.ts', "const label = 'com.hapi.runner'")).toHaveLength(0)
        expect(hits('no-new-legacy-hapi-identifier', 'hub/src/new.ts', "const field = 'berryMcpUrl'")).toHaveLength(0)
        expect(hits('no-new-legacy-hapi-identifier', 'hub/src/new.ts', "// the old hapi-hub unit is gone")).toHaveLength(0)
    })
})
