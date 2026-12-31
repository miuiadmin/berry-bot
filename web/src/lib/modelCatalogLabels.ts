import { ApiError, apiErrorMessage } from '@/api/client'
import type { ModelCatalogMachineStatus } from '@berry/protocol/modelCatalog'
import type { en } from '@/lib/locales'

type Translate = (key: string, params?: Record<string, string | number>) => string

/**
 * Every reason code the hub writes when a model cannot be used where a session
 * runs or would start: on a picker's row (`unavailableReason`), and on a
 * refused new session or switch (409 `model_unavailable`, `reasonCode`).
 *
 * The hub keeps no list of its own, so this is its sites, read one by one
 * (2026-12-06): `accessTo` and `isMissing` in `hub/src/sync/modelCatalogPlans.ts`
 * (`machine-offline`, `machine-old-runner`, `no-key`, `model-missing`); the
 * planner's own fallbacks in the same file (`not-mounted` for a dsh route that
 * is not mounted on the machine, `unreachable` when reachability gave no
 * reason); the refusals of a new session in `hub/src/sync/rpcGateway.ts`
 * (`catalog-unavailable`, and `unavailable` when a replaced model's plan kept
 * no reason); the refusals of a switch to a process that cannot take a plan in
 * `hub/src/sync/syncEngine.ts` (`session-started-locally`,
 * `session-started-before-catalog`). A code the hub adds has to be listed here.
 */
export const MODEL_UNAVAILABLE_REASON_CODES = [
    'machine-offline',
    'machine-old-runner',
    'pinned-machine-offline',
    'no-key',
    'not-mounted',
    'unreachable',
    'model-missing',
    'catalog-unavailable',
    'unavailable',
    'session-started-locally',
    'session-started-before-catalog',
] as const

export type ModelUnavailableReasonCode = (typeof MODEL_UNAVAILABLE_REASON_CODES)[number]

/**
 * What the page says for each of those codes: a sentence of its own (a key the
 * English dictionary has), or the one sentence for "this machine cannot use
 * it", which is also what a probe's code it has no words for gets. A code
 * listed without a row here, or a row whose key the dictionary lacks, stops the
 * type check.
 */
export const MODEL_UNAVAILABLE_WORDS: {
    [K in ModelUnavailableReasonCode]: { own: `modelCatalog.reason.${string}` & keyof typeof en } | { generic: true }
} = {
    // The gateway's key is on another machine, and no machine that holds one is connected.
    'machine-offline': { own: 'modelCatalog.reason.machineOffline' },
    // A machine that holds the key is connected, but its Berry Bot is of a build that cannot make the call.
    'machine-old-runner': { own: 'modelCatalog.reason.machineOldRunner' },
    // A source pinned to one machine: that machine's runner is not online / cannot relay.
    'pinned-machine-offline': { generic: true },
    // No machine holds the gateway's key: for the picker, a model this machine cannot use (the settings page's chip has its own words for it).
    'no-key': { generic: true },
    // dsh: the gateway's route is not mounted on this machine.
    'not-mounted': { generic: true },
    // The planner's fallback when the gateway's reachability gave no reason.
    'unreachable': { generic: true },
    // Ticked by the owner, so it is listed, but the gateway did not offer it the last time it was read.
    'model-missing': { own: 'modelCatalog.reason.modelMissing' },
    // A new session named a model of the list, and the list could not answer, or answered with nothing a session can be started with.
    'catalog-unavailable': { own: 'modelCatalog.reason.catalogUnavailable' },
    // A new session's model was replaced and the plan recorded no reason why.
    'unavailable': { generic: true },
    // Resumed from a terminal on the machine: its process started without a launch plan, so it cannot call another gateway through the hub.
    'session-started-locally': { own: 'modelCatalog.reason.startedLocally' },
    // Started before the model list existed: one reopen, and it can switch to another gateway's model.
    'session-started-before-catalog': { own: 'modelCatalog.reason.startedBeforeCatalog' },
}

/**
 * Turns a hub reachability / unavailability reason code into plain words for
 * the model picker rows and a refused new session or switch: a refused key, a
 * machine that cannot connect, the machine that holds the gateway's key being
 * away, and anything else as a model this machine cannot use.
 */
export function formatModelUnavailableReason(t: Translate, reasonCode?: string): string {
    // What a probe of the gateway from this machine found: a refused key, a gateway it could not connect to.
    if (reasonCode === 'http-401' || reasonCode === 'http-403') {
        return t('modelCatalog.reason.badKey')
    }
    if (reasonCode === 'network' || reasonCode === 'timeout') {
        return t('modelCatalog.reason.unreachable')
    }
    const words = reasonCode && Object.hasOwn(MODEL_UNAVAILABLE_WORDS, reasonCode)
        ? MODEL_UNAVAILABLE_WORDS[reasonCode as ModelUnavailableReasonCode]
        : undefined
    return words && 'own' in words ? t(words.own) : t('modelCatalog.reason.unavailable')
}

/**
 * Shorter reason text for per-machine chips next to a model row, where the
 * machine name already sits beside the chip.
 */
export function formatChipUnavailableReason(t: Translate, reasonCode?: string): string {
    if (reasonCode === 'http-401' || reasonCode === 'http-403') {
        return t('modelCatalog.chip.badKey')
    }
    if (reasonCode === 'network' || reasonCode === 'timeout') {
        return t('modelCatalog.chip.unreachable')
    }
    if (reasonCode === 'no-key') {
        return t('modelCatalog.chip.noKey')
    }
    if (reasonCode === 'machine-offline') {
        return t('modelCatalog.chip.machineOffline')
    }
    if (reasonCode === 'machine-old-runner') {
        return t('modelCatalog.chip.machineOldRunner')
    }
    return t('modelCatalog.chip.unavailable')
}

/** The hub's code of a refused model switch: `POST /sessions/:id/model` answers 409 with it and a `reasonCode`. */
const MODEL_UNAVAILABLE_CODE = 'model_unavailable'

/**
 * Why the hub refused to switch the session to a model, in the page's words;
 * null when the error is not that refusal (the caller says its own words then).
 */
export function modelSwitchRefusalMessage(t: Translate, error: unknown): string | null {
    if (!(error instanceof ApiError) || error.code !== MODEL_UNAVAILABLE_CODE) {
        return null
    }
    let reasonCode: unknown
    try {
        reasonCode = (JSON.parse(error.body ?? '') as { reasonCode?: unknown }).reasonCode
    } catch {
        reasonCode = undefined
    }
    return formatModelUnavailableReason(t, typeof reasonCode === 'string' ? reasonCode : undefined)
}

/** The hub's answer when it cannot say what state its model list is in: 503 on `GET /api/model-catalog` (the list is broken and the settings cannot be read). */
export const CATALOG_STATUS_UNAVAILABLE_CODE = 'catalog-status-unavailable'

/**
 * Why the hub's model list could not be read for a page: the hub's own sentence
 * when it answered with one (it could not say what state the list is in), the
 * page's sentence when the answer never came. Never shown as "no list" or "on".
 */
export function catalogLoadErrorMessage(t: Translate, error: unknown): string {
    return error instanceof ApiError ? apiErrorMessage(error, t('modelCatalog.loadError')) : t('modelCatalog.loadError')
}

/**
 * The hub's codes for an action the page asks for (read a machine again, try
 * its gateways, read a gateway's model list again) that the hub did not carry
 * out, and that are not a failure. Each has a sentence of the page's own, one
 * said under a machine's row and one under a gateway's card. A code listed
 * without a row, or a row whose key the English dictionary lacks, stops the
 * type check.
 */
const MACHINE_ACTION_NOT_A_FAILURE = ['handlers-not-registered'] as const

export const MACHINE_ACTION_WORDS: {
    [K in (typeof MACHINE_ACTION_NOT_A_FAILURE)[number]]: {
        machine: `modelCatalog.machine.notice.${K}` & keyof typeof en
        gateway: `modelCatalog.gateway.notice.${K}` & keyof typeof en
    }
} = {
    // The machine's runner is not back yet (right after a hub start): nothing was tried and nothing recorded; the hub tries again once it is.
    'handlers-not-registered': {
        machine: 'modelCatalog.machine.notice.handlers-not-registered',
        gateway: 'modelCatalog.gateway.notice.handlers-not-registered',
    },
}

export type MachineActionOutcome = { kind: 'error'; message: string } | { kind: 'note'; message: string }

/**
 * When any of a machine's gateways was last tried from it, as the hub's status
 * has it (-1 when none was). A note that a machine's runner is "not back yet"
 * is true against this: once the status shows a later one, the hub has tried
 * the machine again since and the note is no longer true.
 */
export function machineLastTriedAt(machine: ModelCatalogMachineStatus): number {
    return Object.values(machine.reachability).reduce((latest, entry) => Math.max(latest, entry.checkedAt ?? -1), -1)
}

/** Where the action was asked for, and so where its note is said: under a machine's row, or under a gateway's card. */
export type MachineActionPlace = 'machine' | 'gateway'

/**
 * What the page says of an action the hub did not carry out: a note in the
 * page's words for a refusal that is not a failure (the machine's runner is
 * not back yet; its gateways are tried again by themselves once it is), an
 * error with the hub's sentence — or the page's — for everything else.
 */
export function machineActionOutcome(t: Translate, error: unknown, fallback: string, place: MachineActionPlace = 'machine'): MachineActionOutcome {
    if (error instanceof ApiError && error.code && Object.hasOwn(MACHINE_ACTION_WORDS, error.code)) {
        const words = MACHINE_ACTION_WORDS[error.code as (typeof MACHINE_ACTION_NOT_A_FAILURE)[number]]
        return { kind: 'note', message: t(place === 'gateway' ? words.gateway : words.machine) }
    }
    return { kind: 'error', message: apiErrorMessage(error, fallback) }
}

/** The hub's code of a refused change of the list. */
const NAME_TAKEN_CODE = 'name-taken'

/**
 * Why the hub refused a change of the list, in the page's words when the page
 * has words for that refusal (a gateway given the name of another); the hub's
 * own sentence for the rest, never the HTTP status line.
 */
export function catalogChangeErrorMessage(t: Translate, error: unknown, fallback: string): string {
    if (error instanceof ApiError && error.code === NAME_TAKEN_CODE) {
        return t('modelCatalog.error.nameTaken')
    }
    return apiErrorMessage(error, fallback)
}
