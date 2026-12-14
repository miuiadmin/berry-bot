import { describe, expect, it } from 'vitest'
import { ApiError } from '@/api/client'
import { en, zhCN } from '@/lib/locales'
import { MODEL_UNAVAILABLE_REASON_CODES, MODEL_UNAVAILABLE_WORDS, formatChipUnavailableReason, formatModelUnavailableReason, machineActionOutcome, modelSwitchRefusalMessage } from './modelCatalogLabels'

const t = (key: string) => key

describe('model catalog reason codes in words', () => {
    it('says a refused key, a machine that cannot connect, and otherwise a model the machine cannot use', () => {
        expect(formatModelUnavailableReason(t, 'http-401')).toBe('modelCatalog.reason.badKey')
        expect(formatModelUnavailableReason(t, 'http-403')).toBe('modelCatalog.reason.badKey')
        expect(formatModelUnavailableReason(t, 'network')).toBe('modelCatalog.reason.unreachable')
        expect(formatModelUnavailableReason(t, 'timeout')).toBe('modelCatalog.reason.unreachable')
        expect(formatModelUnavailableReason(t, 'bad-response')).toBe('modelCatalog.reason.unavailable')
        expect(formatModelUnavailableReason(t, undefined)).toBe('modelCatalog.reason.unavailable')
    })

    it('says so in its own words when the machine holding the gateway\'s key is away', () => {
        // Not "this machine can't connect": the gateway is out of reach because nobody who holds its key is online.
        expect(formatModelUnavailableReason(t, 'machine-offline')).toBe('modelCatalog.reason.machineOffline')
        expect(formatChipUnavailableReason(t, 'machine-offline')).toBe('modelCatalog.chip.machineOffline')
        // Connected, but its Berry Bot is too old to make the call: said so.
        expect(formatModelUnavailableReason(t, 'machine-old-runner')).toBe('modelCatalog.reason.machineOldRunner')
        expect(formatChipUnavailableReason(t, 'machine-old-runner')).toBe('modelCatalog.chip.machineOldRunner')
    })

    it('says so when the session was resumed from a terminal, which cannot call through the hub', () => {
        // Its own reason, not "started before the model list existed": the list is there, this session's process just has no plan.
        expect(formatModelUnavailableReason(t, 'session-started-locally')).toBe('modelCatalog.reason.startedLocally')
        expect(formatModelUnavailableReason(t, 'session-started-locally')).not.toBe('modelCatalog.reason.startedBeforeCatalog')
    })

    it('says so when the gateway did not list a ticked model the last time it was read', () => {
        // Not "this machine can't use it": the model is the owner's own tick, the gateway just stopped listing it.
        expect(formatModelUnavailableReason(t, 'model-missing')).toBe('modelCatalog.reason.modelMissing')
    })

    it('says so when the hub\'s model list could not answer for a new session\'s model', () => {
        // Not "this machine can't use it": nothing is the matter with the machine; the list could not be asked, or
        // answered with nothing a session can be started with. The sentence says what to do instead.
        expect(formatModelUnavailableReason(t, 'catalog-unavailable')).toBe('modelCatalog.reason.catalogUnavailable')
    })

    it('has one row for every code the hub writes for a pick, a new session and a switch, each with its own sentence or the one generic sentence', () => {
        const english: Record<string, string> = en
        const generic = 'modelCatalog.reason.unavailable'
        for (const code of MODEL_UNAVAILABLE_REASON_CODES) {
            const words = MODEL_UNAVAILABLE_WORDS[code]
            if ('own' in words) {
                // Its own sentence, in the page's words, and not the generic one.
                expect(formatModelUnavailableReason(t, code), code).toBe(words.own)
                expect(words.own, `${code} has its own sentence`).not.toBe(generic)
                expect(english[words.own], `en has ${words.own}`).toBeTruthy()
            } else {
                expect(formatModelUnavailableReason(t, code), code).toBe(generic)
            }
        }
    })

    it('has shorter words for the chips, and names a missing key', () => {
        expect(formatChipUnavailableReason(t, 'http-401')).toBe('modelCatalog.chip.badKey')
        expect(formatChipUnavailableReason(t, 'timeout')).toBe('modelCatalog.chip.unreachable')
        expect(formatChipUnavailableReason(t, 'no-key')).toBe('modelCatalog.chip.noKey')
        expect(formatChipUnavailableReason(t, 'http-404')).toBe('modelCatalog.chip.unavailable')
    })

    it('puts the offline machine into the words the owner asked for, in Chinese', () => {
        const chinese: Record<string, string> = zhCN
        const words = (key: string) => {
            const template = chinese[key]
            if (template === undefined) throw new Error(`missing key ${key}`)
            return template
        }
        expect(formatModelUnavailableReason(words, 'machine-offline')).toBe('那台机器不在线')
        expect(formatChipUnavailableReason(words, 'machine-offline')).toBe('机器不在线')
        expect(formatModelUnavailableReason(words, 'machine-old-runner')).toBe('那台机器的 Berry Bot 要升级')
        expect(formatChipUnavailableReason(words, 'machine-old-runner')).toBe('Berry Bot 要升级')
        expect(formatModelUnavailableReason(words, 'http-401')).toBe('钥匙不对')
    })
})

describe('modelSwitchRefusalMessage', () => {
    const refusal = (reasonCode: string) => new ApiError('HTTP 409', 409, 'model_unavailable', JSON.stringify({
        error: 'Model x is not available on this machine',
        code: 'model_unavailable',
        reasonCode,
    }))

    it('says a refused model switch in the page\'s words, by the hub\'s reason', () => {
        expect(modelSwitchRefusalMessage(t, refusal('http-401'))).toBe('modelCatalog.reason.badKey')
        expect(modelSwitchRefusalMessage(t, refusal('network'))).toBe('modelCatalog.reason.unreachable')
        expect(modelSwitchRefusalMessage(t, refusal('machine-offline'))).toBe('modelCatalog.reason.machineOffline')
        expect(modelSwitchRefusalMessage(t, refusal('anything-else'))).toBe('modelCatalog.reason.unavailable')
        expect(modelSwitchRefusalMessage(t, refusal('session-started-before-catalog'))).toBe('modelCatalog.reason.startedBeforeCatalog')
    })

    it('leaves every other error to the caller', () => {
        expect(modelSwitchRefusalMessage(t, new ApiError('HTTP 500', 500, 'internal', '{"error":"boom"}'))).toBeNull()
        // Not a hub answer at all: a line that failed, or a page that stopped waiting.
        expect(modelSwitchRefusalMessage(t, new TypeError('Failed to fetch'))).toBeNull()
        expect(modelSwitchRefusalMessage(t, new ApiError('HTTP 409', 409, 'model_unavailable', 'not json'))).toBe('modelCatalog.reason.unavailable')
    })
})

describe('machineActionOutcome', () => {
    const refusal = (code: string) => new ApiError('HTTP 409', 409, code, JSON.stringify({ error: `not done (${code})`, code }))

    it('takes the one refusal that is not a failure as a note in the page\'s words', () => {
        // The machine's runner is not back yet: the hub tries again by itself once it is.
        expect(machineActionOutcome(t, refusal('handlers-not-registered'), 'fallback')).toEqual({
            kind: 'note',
            message: 'modelCatalog.machine.notice.handlers-not-registered',
        })
    })

    it('says it of the gateway when a gateway\'s own list was asked for', () => {
        // The gateway card's "Read the gateway model list" goes through the same probe: the same note, about that gateway.
        expect(machineActionOutcome(t, refusal('handlers-not-registered'), 'fallback', 'gateway')).toEqual({
            kind: 'note',
            message: 'modelCatalog.gateway.notice.handlers-not-registered',
        })
    })

    it('takes every other refusal, and a line that went down, as a failure: the hub\'s sentence, or the page\'s', () => {
        expect(machineActionOutcome(t, refusal('probe-failed'), 'fallback')).toEqual({ kind: 'error', message: 'not done (probe-failed)' })
        expect(machineActionOutcome(t, refusal('probe-failed'), 'fallback', 'gateway')).toEqual({ kind: 'error', message: 'not done (probe-failed)' })
        expect(machineActionOutcome(t, refusal('busy'), 'fallback')).toEqual({ kind: 'error', message: 'not done (busy)' })
        expect(machineActionOutcome(t, new Error('Failed to fetch'), 'fallback')).toEqual({ kind: 'error', message: 'Failed to fetch' })
        expect(machineActionOutcome(t, new Error(''), 'fallback')).toEqual({ kind: 'error', message: 'fallback' })
    })
})
