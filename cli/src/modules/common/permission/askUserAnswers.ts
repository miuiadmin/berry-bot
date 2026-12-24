import { isObject } from '@berry/protocol'

/**
 * One settled question in the model-facing answer batch — the exact shape
 * DSH's native `ask_user_question` tool returns (`answerResult`), kept stable
 * so models trained on DSH's contract read MCP-bridged answers identically.
 */
export type AskUserAnswer = {
    id: string
    selected: string[]
    custom?: string
}

type WebAnswers = Record<string, string[] | { answers: string[] }>
type NativeQuestionAnswer = Omit<AskUserAnswer, 'id'>

// The old Hub only forwards records of string arrays (or {answers: string[]}).
// Carry explicit selections and custom text in a reserved array while keeping
// the ordinary index-keyed arrays readable by older clients.
const NATIVE_ANSWERS_KEY = '__berry_dsh_ask_user_v1'

function normalizeWebAnswers(answers: WebAnswers | undefined): Record<string, string[]> {
    const flat: Record<string, string[]> = {}
    if (!answers) return flat
    for (const [key, value] of Object.entries(answers)) {
        if (Array.isArray(value)) {
            flat[key] = value
        } else if (isObject(value) && Array.isArray(value.answers)) {
            flat[key] = value.answers
        }
    }
    return flat
}

/**
 * Flatten the web/mobile answer payload into the model-facing answer batch.
 *
 * The web `AskUserQuestionFooter` (and the mobile ports) submit
 * `Record<questionIndex, string[]>`: values are selected option LABELS, with
 * any free-text "Other" answer appended as an extra string in the same array.
 * Map that onto one `AskUserAnswer` per question:
 * - values matching an option label → `selected`
 * - remaining non-empty values → `custom` (joined; the UI offers one Other box)
 * - nothing selected and no custom → an empty `selected` with no `custom`,
 *   which is DSH's explicit "user skipped this question" spelling — the model
 *   is instructed to continue without re-asking.
 *
 * Keys are indices for the AskUserQuestion dialect (Cursor's dialect keys by
 * stable question id — `Record<id, string[]>` — and falls through the same
 * path because the lookup is by whatever key the questions carry).
 */
export function mapAskUserAnswers(input: unknown, answers: WebAnswers | undefined): AskUserAnswer[] {
    const flat = normalizeWebAnswers(answers)
    const questions = isObject(input) && Array.isArray(input.questions) ? input.questions : []

    const mapped: AskUserAnswer[] = []
    for (let i = 0; i < questions.length; i += 1) {
        const question = questions[i]
        if (!isObject(question)) continue
        const id = typeof question.id === 'string' && question.id.length > 0
            ? question.id
            : String(i)
        const labels = new Set<string>()
        if (Array.isArray(question.options)) {
            for (const option of question.options) {
                if (isObject(option) && typeof option.label === 'string' && option.label.length > 0) {
                    labels.add(option.label)
                }
            }
        }
        const values = flat[String(i)] ?? flat[id] ?? []
        const selected: string[] = []
        const custom: string[] = []
        for (const value of values) {
            if (typeof value !== 'string') continue
            const trimmed = value.trim()
            if (trimmed.length === 0) continue
            if (labels.has(trimmed)) {
                selected.push(trimmed)
            } else {
                custom.push(trimmed)
            }
        }
        mapped.push({
            id,
            selected,
            ...(custom.length > 0 ? { custom: custom.join(' ') } : {})
        })
    }
    return mapped
}

function decodeNativeAnswers(values: string[]): Record<string, unknown> {
    if (values.length === 1) {
        try {
            const payload: unknown = JSON.parse(values[0])
            if (isObject(payload) && !Array.isArray(payload)) return payload
        } catch {
            // Invalid explicit answers must not be reinterpreted as legacy ones.
        }
    }
    return {}
}

/** An older client may trim labels before sending. Recover an unambiguous
 * trimmed label, but prefer exact matches and never guess among aliases. */
function parseLegacyNativeAnswer(values: string[], labels: Set<string>): NativeQuestionAnswer {
    const selected: string[] = []
    const custom: string[] = []
    for (const value of values) {
        if (typeof value !== 'string') continue
        if (labels.has(value)) {
            selected.push(value)
            continue
        }
        const trimmed = value.trim()
        if (!trimmed) continue
        const candidates = [...labels].filter((label) => label.trim() === trimmed)
        if (candidates.length === 1) {
            selected.push(candidates[0])
        } else {
            custom.push(trimmed)
        }
    }
    return { selected, ...(custom.length > 0 ? { custom: custom.join(' ') } : {}) }
}

/** Map DSH's native questions without trimming selected labels or guessing
 * whether explicit custom text happens to equal an option. A missing entry
 * in the versioned batch is a per-question skip, not a legacy fallback. */
export function mapNativeAskUserAnswers(input: unknown, webAnswers: WebAnswers | undefined): {
    answers: AskUserAnswer[]
    completedAnswers: Record<string, string[]>
} {
    const flat = normalizeWebAnswers(webAnswers)
    const explicit = flat[NATIVE_ANSWERS_KEY] === undefined ? undefined : decodeNativeAnswers(flat[NATIVE_ANSWERS_KEY])
    const questions = isObject(input) && Array.isArray(input.questions) ? input.questions : []
    const answers: AskUserAnswer[] = []
    const byIndex: Record<string, NativeQuestionAnswer> = {}
    const completedAnswers: Record<string, string[]> = {}

    for (let i = 0; i < questions.length; i += 1) {
        const question = questions[i]
        if (!isObject(question)) continue
        const key = String(i)
        const id = typeof question.id === 'string' && question.id.length > 0 ? question.id : key
        const labels = new Set<string>()
        if (Array.isArray(question.options)) {
            for (const option of question.options) {
                if (isObject(option) && typeof option.label === 'string' && option.label.length > 0) {
                    labels.add(option.label)
                }
            }
        }
        const entry = explicit?.[key]
        let selected: string[] = []
        let custom: string | undefined
        if (explicit !== undefined) {
            if (isObject(entry)) {
                if (Array.isArray(entry.selected)) {
                    selected = entry.selected.filter((value): value is string => typeof value === 'string' && labels.has(value))
                }
                custom = typeof entry.custom === 'string' ? entry.custom.trim() : undefined
            }
        } else {
            const values = flat[key] ?? (id !== NATIVE_ANSWERS_KEY && Object.hasOwn(flat, id) ? flat[id] : [])
            const legacy = parseLegacyNativeAnswer(values, labels)
            selected = legacy.selected
            custom = legacy.custom
        }
        if (question.allowFreeText === false) custom = undefined
        if (question.multiSelect !== true) selected = custom ? [] : selected.slice(0, 1)
        const answer: NativeQuestionAnswer = { selected, ...(custom ? { custom } : {}) }
        answers.push({ id, ...answer })
        byIndex[key] = answer
        completedAnswers[key] = custom ? [...selected, custom] : selected
    }
    completedAnswers[NATIVE_ANSWERS_KEY] = [JSON.stringify(byIndex)]
    return { answers, completedAnswers }
}

/**
 * The first non-empty answer string in a web/mobile answer payload, in
 * payload order — the label a single-question card (e.g. a hermes clarify
 * permission card answered through the AskUserQuestion footer) was answered
 * with. Null when the payload carries no answer text at all.
 */
export function firstAnswerLabel(answers: WebAnswers | undefined): string | null {
    const flat = normalizeWebAnswers(answers)
    for (const values of Object.values(flat)) {
        for (const value of values) {
            if (typeof value !== 'string') continue
            const trimmed = value.trim()
            if (trimmed.length > 0) return trimmed
        }
    }
    return null
}

/**
 * Render the answer batch the way the model-facing tool result spells it —
 * a single JSON text block, identical to DSH's native tool result contract.
 */
export function formatAskUserAnswersJson(answers: AskUserAnswer[]): string {
    return JSON.stringify({ answers })
}
