import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { en, ja, ru, zhCN } from '@/lib/locales'
import { ApiError, SESSION_EXPIRED_MESSAGE } from '@/api/client'
import {
    RESTART_FAILURE_CODES,
    RESTART_SKIP_CODES,
    restartErrorText,
    restartReceiptOf
} from '@/lib/restartWords'

const HUB = resolve(process.cwd(), '..', 'hub', 'src')

function readHub(path: string): string {
    return readFileSync(resolve(HUB, path), 'utf8')
}

/**
 * The codes `RestartSkipReason` declares, read out of the hub's own source.
 *
 * The page's word table is a copy of the hub's table, and a copy drifts. The
 * 2026-12-11 audit found four codes the copy had never been told about
 * (`busy`, `no_machine`, `retry_pending`, `session_not_found`), each of which a
 * Chinese page then showed as a bare code — `busy` on every session that became
 * busy after the plan was made, which is to say on ordinary runs. Reading the
 * union here is what keeps the copy honest.
 */
function planReasonCodes(): string[] {
    const source = readHub('sync/restartPlan.ts')
    const union = source.match(/export type RestartSkipReason =([\s\S]*?)\n\n/)
    expect(union, 'RestartSkipReason should be a union in restartPlan.ts').not.toBeNull()
    return [...union![1]!.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]!)
}

/** The refusal codes the single-session route answers with, read out of its own table. */
function refusalCodes(): string[] {
    const source = readHub('web/routes/sessions.ts')
    const table = source.match(/const RESTART_REFUSED_STATUS[^=]*=\s*\{([\s\S]*?)\n\}/)
    expect(table, 'RESTART_REFUSED_STATUS should be a table in sessions.ts').not.toBeNull()
    return [...table![1]!.matchAll(/^\s{4}([a-z_]+):/gm)].map((match) => match[1]!)
}

const locales: Array<[string, Record<string, string>]> = [
    ['en', en],
    ['zh-CN', zhCN],
    ['ja', ja],
    ['ru', ru]
]

describe('restart code → words', () => {
    it('reads the hub’s own tables', () => {
        // A guard on the parsers: a rename in the hub would otherwise empty the list and pass.
        expect(planReasonCodes().length).toBeGreaterThanOrEqual(20)
        expect(refusalCodes().length).toBeGreaterThanOrEqual(20)
    })

    it('has words for every code the hub can put on a row', () => {
        const known = new Set<string>([...RESTART_SKIP_CODES, ...RESTART_FAILURE_CODES])
        const missing = [...new Set([...planReasonCodes(), ...refusalCodes()])].filter((code) => !known.has(code))
        expect(missing, 'codes the hub sends and the page has no words for').toEqual([])
    })

    it('ships every code in every locale', () => {
        // A missing key falls back to English — or, worse, to the bare code — silently. Nothing else notices a gap.
        for (const [name, dict] of locales) {
            const keys = [
                ...RESTART_SKIP_CODES.map((code) => `settings.machines.restartAll.skip.${code}`),
                ...RESTART_FAILURE_CODES.map((code) => `settings.machines.restartAll.failed.${code}`)
            ]
            expect(keys.filter((key) => !(dict[key] ?? '').trim()), `${name} is missing codes`).toEqual([])
        }
    })

    it('says a skip and a terminal state in different words', () => {
        // "Left alone" twice on one row read as a stutter: the status and its explanation said the same thing.
        for (const [name, dict] of locales) {
            expect(dict['settings.machines.restartAll.skip.other'], name)
                .not.toBe(dict['settings.machines.restartAll.status.skipped'])
        }
    })
})

describe('what the page says when the hub answered with a receipt', () => {
    const t = (dict: Record<string, string>) => {
        return (key: string, params?: Record<string, string | number>) => {
            const template = dict[key]
            if (template === undefined) throw new Error(`missing key ${key}`)
            return template.replace(/\{(\w+)\}/g, (_match, name: string) =>
                params && params[name] !== undefined ? String(params[name]) : `{${name}}`)
        }
    }
    const zh = t(zhCN)
    // What `request()` throws for a non-2xx answer: the body as text, and the code it parses out of it.
    const receipt = (status: number, body: Record<string, unknown>) =>
        new ApiError(
            `HTTP ${status}: ${JSON.stringify(body)}`,
            status,
            typeof body.code === 'string' ? body.code : typeof body.error === 'string' ? body.error : undefined,
            JSON.stringify(body)
        )

    it('reads the gate out of the body, not off the status', () => {
        // 409 said "a run is already under way" for every gate the route maps to 409 — a session with a turn in flight,
        // a machine whose build the runner has not taken, a session several clients share (2026-12-11 audit, C3).
        expect(restartErrorText(zh, receipt(409, { ok: false, outcome: 'skipped', reason: 'busy_turn' })))
            .toBe(zhCN['settings.machines.restartAll.skip.busy_turn'])
        expect(restartErrorText(zh, receipt(503, { ok: false, outcome: 'skipped', reason: 'machine_offline' })))
            .toBe(zhCN['settings.machines.restartAll.skip.machine_offline'])
        expect(restartErrorText(zh, receipt(404, { ok: false, outcome: 'skipped', reason: 'session_not_found' })))
            .toBe(zhCN['settings.machines.restartAll.skip.session_not_found'])
        // The work an agent's tools left running reads as itself, not as "busy".
        expect(restartErrorText(zh, receipt(409, { ok: false, outcome: 'skipped', reason: 'derived_tool_work' })))
            .toBe(zhCN['settings.machines.restartAll.skip.derived_tool_work'])
    })

    it('says a failed restart with the words it has for the code', () => {
        // 502 carried `process_not_ended` and the page showed the generic "these sessions could not be restarted"
        // while five translated sentences sat unreachable (2026-12-11 audit, C8).
        expect(restartErrorText(zh, receipt(502, { ok: false, outcome: 'failed', code: 'process_not_ended' })))
            .toBe(zhCN['settings.machines.restartAll.failed.process_not_ended'])
        expect(restartErrorText(zh, receipt(502, { ok: false, outcome: 'failed', code: 'session_not_resumed' })))
            .toBe(zhCN['settings.machines.restartAll.failed.session_not_resumed'])
    })

    it('says a namespace that may not use this at all, rather than one that may not use this row', () => {
        expect(restartErrorText(zh, receipt(403, { error: 'Session access denied', code: 'access_denied' })))
            .toBe(zhCN['settings.machines.restartAll.error.accessDenied'])
        expect(restartErrorText(zh, receipt(503, { error: 'Not connected', code: 'hub_not_connected' })))
            .toBe(zhCN['settings.machines.restartAll.error.hubNotConnected'])
        expect(restartErrorText(zh, receipt(403, { error: 'nope', code: 'namespace_forbidden' })))
            .toBe(zhCN['settings.machines.restartAll.error.namespaceForbidden'])
    })

    it('says a signed-out page in the page’s language', () => {
        // `request()` throws a plain `Error` when the refresh did not bring a token back: not an `ApiError`, so the
        // code table was never reached and the reader got the English sentence (2026-12-11 audit, C15).
        expect(restartErrorText(zh, new Error(SESSION_EXPIRED_MESSAGE)))
            .toBe(zhCN['settings.machines.restartAll.error.unauthorized'])
    })

    it('takes the receipt out of a thrown answer so a page can show it as the answer, not as an error', () => {
        expect(restartReceiptOf(receipt(409, { ok: false, outcome: 'skipped', reason: 'busy', ms: 3 })))
            .toEqual({ ok: false, outcome: 'skipped', reason: 'busy', ms: 3 })
        // A hub answer that is not a restart receipt is not one: the confirm's own failures have no `outcome`.
        expect(restartReceiptOf(receipt(400, { error: 'Invalid restart options' }))).toBeNull()
        expect(restartReceiptOf(new Error('offline'))).toBeNull()
    })
})
