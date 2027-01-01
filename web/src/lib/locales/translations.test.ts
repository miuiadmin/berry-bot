import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MODEL_CALL_REASON_CODES } from '@berry/protocol/modelCatalog'
import { MODEL_UNAVAILABLE_WORDS } from '@/lib/modelCatalogLabels'
import { en, ja, ru, zhCN } from '@/lib/locales'
import { formatTaskInterval, formatTaskIntervalCount, intervalToMs } from '@/lib/sessionTasks'

describe('question card locale strings', () => {
    it('localizes tool.waitingForReply in every shipped locale', () => {
        for (const [locale, dict] of [['zh-CN', zhCN], ['ru', ru], ['ja', ja]] as const) {
            expect(dict['tool.waitingForReply'], `${locale} should define the key`).toBeTruthy()
            expect(dict['tool.waitingForReply'], `${locale} should not ship the English copy`).not.toBe(en['tool.waitingForReply'])
        }
    })
})

describe('resolved permission copy', () => {
    it('does not name Codex or any other specific agent runtime', () => {
        for (const [locale, dict] of [['en', en], ['zh-CN', zhCN], ['ru', ru], ['ja', ja]] as const) {
            expect(dict['tool.resolved'], `${locale} should define the key`).toBeTruthy()
            expect(dict['tool.resolved'], `${locale} should stay runtime-neutral`).not.toMatch(/codex/i)
        }
    })
})

describe('stop notice and parked row copy', () => {
    const english: Record<string, string> = en
    const dictionaries: Array<[string, Record<string, string>]> = [['zh-CN', zhCN], ['ru', ru], ['ja', ja]]
    const keys = Object.keys(english).filter((key) => key.startsWith('stopNotice.')
        || ['queuedMessages.parked', 'queuedMessages.sendParked', 'queuedMessages.resumeAndSend'].includes(key))
    const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()

    it('ships every key in every locale, with the same placeholders', () => {
        // A missing key falls back to English silently; nothing else in the suite would notice.
        expect(keys.length).toBeGreaterThanOrEqual(17)
        for (const [locale, dict] of dictionaries) {
            const missing = keys.filter((key) => !(key in dict))
            expect(missing, `${locale} is missing keys`).toEqual([])
            for (const key of keys) {
                expect(placeholders(dict[key] ?? ''), `${locale} ${key}`).toEqual(placeholders(english[key]))
            }
        }
    })
})

describe('bot home chat archive and delete copy', () => {
    const english: Record<string, string> = en
    const dictionaries: Array<[string, Record<string, string>]> = [['zh-CN', zhCN], ['ru', ru], ['ja', ja]]
    const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()

    // These sentences are what stands between an idle one-click archive and a bot that cannot be brought back;
    // a missing key would fall back to English silently.
    it.each(['session.botHomeChat.archiveWarning', 'session.botHomeChat.deleteWarning'])('ships %s in every locale, naming the bot', (key) => {
        expect(placeholders(english[key])).toEqual(['bot'])
        for (const [locale, dict] of dictionaries) {
            expect(placeholders(dict[key] ?? ''), `${locale} ${key}`).toEqual(['bot'])
            expect(dict[key], `${locale} should not ship the English copy`).not.toBe(english[key])
        }
    })
})

describe('delete-session attached job copy', () => {
    const english: Record<string, string> = en
    const dictionaries: Array<[string, Record<string, string>]> = [['zh-CN', zhCN], ['ru', ru], ['ja', ja]]
    it.each(['dialog.delete.attachedJob', 'dialog.delete.attachedJobConflict', 'dialog.delete.codexResumePending'])(
        'localizes %s in every shipped locale', (key) => {
            expect(english[key], 'en should define the key').toBeTruthy()
            for (const [locale, dict] of dictionaries) {
                expect(dict[key], `${locale} should define the key`).toBeTruthy()
                expect(dict[key], `${locale} should not ship the English copy`).not.toBe(english[key])
            }
        }
    )
})

describe('local-session import copy', () => {
    const english: Record<string, string> = en
    const dictionaries: Array<[string, Record<string, string>]> = [['zh-CN', zhCN], ['ru', ru], ['ja', ja]]

    it('ships every dshSync.* key of the English dictionary in every other locale', () => {
        // The DSH import dialog is generic: a missing key silently falls back
        // to English, so a new flavor's keys have to be added to every locale
        // on purpose — nothing else in the suite would notice a gap.
        const keys = Object.keys(english).filter((key) => key.startsWith('dshSync.'))
        expect(keys.length).toBeGreaterThan(20)
        for (const [locale, dict] of dictionaries) {
            const missing = keys.filter((key) => !(key in dict))
            expect(missing, `${locale} is missing dshSync keys`).toEqual([])
        }
    })

    it.each(['dialog.rename.clearHint'])('localizes %s in every shipped locale', (key) => {
        expect(english[key], 'en should define the key').toBeTruthy()
        for (const [locale, dict] of dictionaries) {
            expect(dict[key], `${locale} should define the key`).toBeTruthy()
        }
    })
})

describe('conversation load copy', () => {
    const english: Record<string, string> = en
    const dictionaries: Array<[string, Record<string, string>]> = [['zh-CN', zhCN], ['ru', ru], ['ja', ja]]

    // A conversation that failed to load must not read as an empty one: the words are the app's, in the
    // reader's language, and a missing key would fall back to English silently.
    it.each(['message.loadFailed', 'message.loadFailedHint', 'message.loadFailedLatest', 'message.retrying', 'misc.loadingMore'])(
        'localizes %s in every shipped locale',
        (key) => {
            expect(english[key], 'en should define the key').toBeTruthy()
            for (const [locale, dict] of dictionaries) {
                expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
                expect(dict[key], `${locale} should not ship the English copy`).not.toBe(english[key])
            }
        }
    )
})

type Dict = Record<string, string>

function translate(dict: Dict) {
    return (key: string, params?: Record<string, string | number>) => {
        const template = dict[key]
        if (template === undefined) throw new Error(`missing key ${key}`)
        return template.replace(/\{(\w+)\}/g, (_match, name: string) => (params && params[name] !== undefined ? String(params[name]) : `{${name}}`))
    }
}

const locales: [string, Dict][] = [['en', en], ['zh-CN', zhCN], ['ja', ja], ['ru', ru]]

const placeholderNames = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()

describe('Russian locale coverage', () => {
    const english: Dict = en
    const russian: Dict = ru
    const keys = Object.keys(english)

    it('defines every English key, without blank values', () => {
        expect(keys.filter((key) => !Object.hasOwn(russian, key)), 'missing Russian keys').toEqual([])
        expect(Object.keys(russian).filter((key) => !russian[key].trim()), 'blank Russian values').toEqual([])
    })

    it('preserves interpolation arguments on every shared key', () => {
        for (const key of keys.filter((key) => Object.hasOwn(russian, key))) {
            expect(placeholderNames(russian[key]), key).toEqual(placeholderNames(english[key]))
        }
    })

    it('defines the aborted-turn copy in every locale, not only in Russian', () => {
        // It was Russian's alone: `SessionPage` asks for it, `dict[key] ?? en[key] ?? key` found no English key, and
        // every other reader was shown the raw key (2026-12-11 audit, C14).
        const key = 'chat.sendError.aborted'
        for (const [locale, dict] of locales) {
            expect(dict[key], `${locale} ${key}`).toBeTruthy()
            expect(placeholderNames(dict[key] ?? ''), `${locale} ${key}`).toEqual([])
        }
    })

    it('ships the OpenCode import copy in Russian rather than English', () => {
        const openCode = keys.filter((key) => key.startsWith('opencodeSync.'))
        expect(openCode.length).toBeGreaterThanOrEqual(25)
        for (const key of openCode) {
            expect(russian[key], key).toMatch(/\p{Script=Cyrillic}/u)
        }
    })
})

it('takes only the new-message count in every locale, as passed by the scroll-to-bottom button', () => {
    for (const [locale, dict] of locales) {
        expect(placeholderNames(dict['misc.newMessage']), locale).toEqual(['n'])
    }
})

describe('session task strings', () => {
    it('says in the Extended session-list hints setting that it adds the task indicator', () => {
        // Only Extended mode marks a session that has tasks, so the setting's description must name it.
        const repeatIcon: Record<string, string> = { 'zh-CN': '循环图标', ja: '繰り返しアイコン', ru: 'иконка повтора' }
        expect(en['settings.display.sessionListStatus.detailedDescription']).toContain('repeat icon')
        expect(en['settings.display.sessionListStatus.detailedDescription']).toContain('clock icon')
        for (const [locale, dict] of locales.slice(1)) {
            const description = dict['settings.display.sessionListStatus.detailedDescription']
            expect(description, locale).toContain(repeatIcon[locale])
        }
    })

    it('ship every task key in every locale', () => {
        const keys = Object.keys(en).filter((key) => key.startsWith('tasks.') || key.startsWith('composer.task') || key === 'composer.scheduleAndTasks' || key === 'queuedMessages.fromTask' || key === 'queuedMessages.skipTaskPrompt')
        expect(keys.length).toBeGreaterThan(60)
        for (const [locale, dict] of locales) {
            for (const key of keys) {
                expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
            }
        }
    })

    it('count intervals and messages grammatically in every locale', () => {
        for (const [locale, dict] of locales) {
            const t = translate(dict)
            // "Every {interval}" takes the bare unit for one unit, the counted form otherwise.
            const every = (ms: number) => t('tasks.every', { interval: formatTaskInterval(ms, t) })
            expect(every(intervalToMs(10, 'minutes')), locale).not.toMatch(/\b1\b/)
            expect(every(intervalToMs(10, 'minutes')), locale).toMatch(/10/)
            expect(every(intervalToMs(1, 'hours')), locale).toBeTruthy()
            expect(every(intervalToMs(3, 'days')), locale).toMatch(/3/)
            // Inside a sentence the count stays, with the singular for one.
            const count = (ms: number) => formatTaskIntervalCount(ms, t)
            expect(count(intervalToMs(10, 'minutes')), locale).toMatch(/10/)
            expect(count(intervalToMs(1, 'minutes')), locale).toMatch(/(^|\D)1(\D|$)/)
            // Japanese and Russian spell the one-form unit with its numeral, so the counted form must not repeat it.
            for (const unit of ['minutes', 'hours', 'days'] as const) {
                const one = count(intervalToMs(1, unit))
                expect(one, `${locale} ${unit}`).not.toMatch(/1\s+1/)
                expect(one, `${locale} ${unit}`).not.toContain('{unit}')
            }
            if (locale === 'ja') {
                expect(count(intervalToMs(1, 'minutes'))).toBe('1 分')
                expect(count(intervalToMs(1, 'hours'))).toBe('1 時間')
                expect(count(intervalToMs(1, 'days'))).toBe('1 日')
            }
            if (locale === 'ru') {
                expect(count(intervalToMs(1, 'minutes'))).toBe('1 мин')
                expect(count(intervalToMs(1, 'hours'))).toBe('1 ч')
                expect(count(intervalToMs(1, 'days'))).toBe('1 дн')
            }
            // Plural messages and tasks.
            expect(t('composer.taskQueueCount', { count: 2 }), locale).toMatch(/2/)
            expect(t('tasks.count', { count: 3 }), locale).toMatch(/3/)
            expect(t('tasks.countOne'), locale).not.toMatch(/\{count\}/)
            // English is the one that inflects.
            if (locale === 'en') {
                expect(every(intervalToMs(1, 'minutes'))).toBe('Every minute')
                expect(every(intervalToMs(1, 'days'))).toBe('Every day')
                expect(every(intervalToMs(10, 'minutes'))).toBe('Every 10 minutes')
                expect(count(intervalToMs(1, 'minutes'))).toBe('1 minute')
                expect(t('composer.taskQueueCountOne')).toBe('1 message, sent in this order')
                expect(t('tasks.countOne')).toBe('1 task')
                expect(t('composer.taskQueueCount', { count: 1 })).toBe('1 messages, sent in this order')
            }
        }
    })

    it('gives the Russian run limit no numeral phrase, since the numeral sits in the input', () => {
        expect(ru['composer.taskStopAfter']).toBe('Количество запусков')
        expect(ru['composer.taskStopAfterHint']).not.toMatch(/\bраз/)
        expect(ru['composer.taskStopAfterHint']).toBe('Оставьте пустым, чтобы повторять до остановки.')
    })

    it('gives every reason the hub records its own sentence, not the old "the task is paused" claim', () => {
        for (const [locale, dict] of locales.slice(1)) {
            expect(dict['tasks.sessionUnavailable'], locale).not.toBe(en['tasks.sessionUnavailable'])
            expect(dict['tasks.promptIndeterminate'], locale).not.toBe(dict['tasks.promptNotTaken'])
        }
        expect(en['tasks.sessionUnavailable']).toBe('The session cannot be resumed right now; retrying')
        expect(en['tasks.sessionUnavailable']).not.toContain('paused')
    })

    it('gives a failed run in the history its own reason in every locale, apart from the sentence of a task still held up', () => {
        const live: Record<string, string> = {
            machine_offline: 'tasks.waitingForMachine',
            session_unavailable: 'tasks.sessionUnavailable',
            session_archived: 'tasks.sessionArchived',
            send_failed: 'tasks.sendFailed'
        }
        expect(en['tasks.run.failedReason.machine_offline']).toBe('the machine was offline')
        expect(en['tasks.run.failedReason.session_unavailable']).toBe('the session could not be resumed')
        expect(en['tasks.run.failedReason.session_archived']).toBe('the session was archived')
        expect(en['tasks.run.failedReason.send_failed']).toBe('the send failed')
        // A noun phrase after "Failed:", never the live "…; retrying" / "Sends once …" sentence.
        for (const [locale, dict] of locales) {
            for (const [code, liveKey] of Object.entries(live)) {
                const reason = dict[`tasks.run.failedReason.${code}`]
                expect(reason, `${locale} ${code}`).toBeTruthy()
                expect(reason, `${locale} ${code}`).not.toBe(dict[liveKey])
            }
        }
        for (const [locale, dict] of locales.slice(1)) {
            expect(dict['tasks.run.failedReason.machine_offline'], locale).not.toBe(en['tasks.run.failedReason.machine_offline'])
        }
    })

    it('says of a delete, a kept prompt and an unconfirmed cancel what became of them, in every locale', () => {
        // Every delete speaks: deleted and done, the waiting prompt pulled back, the agent got there first, or the prompt still queued.
        const marks: Record<string, Record<string, string>> = {
            'zh-CN': { deleted: '已删除', pulledBack: '已撤回', paused: '暂停', kept: '仍会发送', taken: '接走', unconfirmed: '尚未确认', unconfirmedToast: '未能确认' },
            ja: { deleted: '削除', pulledBack: '取り下げ', paused: '一時停止', kept: '送信されます', taken: '取り込', unconfirmed: '未確認', unconfirmedToast: '確認できませんでした' },
            ru: { deleted: 'удалена', pulledBack: 'отозвано', paused: 'Приостановлено', kept: 'будет отправлено', taken: 'принял', unconfirmed: 'не подтверждена', unconfirmedToast: 'подтвердить не удалось' }
        }
        for (const [locale, dict] of locales) {
            expect(dict['tasks.deleted'], locale).not.toBe(dict['tasks.deletedPromptCancelled'])
            expect(dict['tasks.deletePromptTaken'], locale).not.toBe(dict['tasks.deleteUnconfirmed'])
            if (locale === 'en') continue
            const mark = marks[locale]
            expect(dict['tasks.deleted'], locale).toContain(mark.deleted)
            expect(dict['tasks.deletedPromptCancelled'], locale).toContain(mark.deleted)
            expect(dict['tasks.deletedPromptCancelled'], locale).toContain(mark.pulledBack)
            expect(dict['tasks.pausedPromptKept'], locale).toContain(mark.paused)
            expect(dict['tasks.pausedPromptKept'], locale).toContain(mark.kept)
            expect(dict['tasks.deletePromptTaken'], locale).toContain(mark.taken)
            expect(dict['tasks.deleteUnconfirmed'], locale).toContain(mark.unconfirmedToast)
            expect(dict['tasks.cancelUnconfirmed'], locale).toContain(mark.unconfirmed)
            for (const key of ['tasks.deleted', 'tasks.deletedPromptCancelled', 'tasks.pausedPromptKept', 'tasks.cancelUnconfirmed'] as const) {
                expect(dict[key], `${locale} ${key}`).not.toBe(en[key])
            }
        }
    })
})
describe('bot copy', () => {
    const english: Record<string, string> = en
    const dictionaries: Array<[string, Record<string, string>]> = [['zh-CN', zhCN], ['ru', ru], ['ja', ja]]
    const isBotKey = (key: string) => key.startsWith('bots.') || key.startsWith('settings.general.peerToolsBotsOnly')
    const botKeys = Object.keys(english).filter(isBotKey)
    // A value that is only placeholders and punctuation is language-neutral; identical copies are fine.
    const hasLetters = (value: string) => /\p{L}/u.test(value.replace(/\{[^}]*\}/g, ''))

    it('ships every bots.* key in every shipped locale, translated rather than copied', () => {
        expect(botKeys.length).toBeGreaterThan(100)
        for (const [locale, dict] of dictionaries) {
            expect(botKeys.filter((key) => !(key in dict)), `${locale} is missing bot keys`).toEqual([])
            expect(botKeys.filter((key) => dict[key] === english[key] && hasLetters(english[key])), `${locale} ships English copy`).toEqual([])
        }
    })

    it('carries exactly the same bots.* keys in all four locales', () => {
        for (const [locale, dict] of dictionaries) {
            const extra = Object.keys(dict).filter((key) => isBotKey(key) && !(key in english))
            expect(extra, `${locale} has bot keys en does not`).toEqual([])
        }
    })

    it('names every item event kind, actor, status, worker state and bot state the code can ask for', () => {
        for (const kind of ['created', 'status', 'comment', 'ask', 'answered', 'linked', 'unlinked', 'updated']) {
            expect(english[`bots.ledger.event.${kind}`], `en should describe the ${kind} event`).toBeTruthy()
        }
        for (const actor of ['bot', 'user', 'system']) {
            expect(english[`bots.ledger.actor.${actor}`], `en should name the ${actor} actor`).toBeTruthy()
        }
        for (const status of ['planned', 'working', 'waiting', 'needs_you', 'done', 'canceled']) {
            expect(english[`bots.ledger.itemStatus.${status}`], `en should name the ${status} status`).toBeTruthy()
        }
        for (const activity of ['busy', 'idle', 'stopped']) {
            expect(english[`bots.ledger.worker.${activity}`], `en should name the ${activity} worker`).toBeTruthy()
        }
        for (const state of ['creating', 'running', 'paused', 'failed', 'machineOffline']) {
            expect(english[`bots.status.${state}`], `en should name the ${state} state`).toBeTruthy()
        }
        for (const tab of ['needsYou', 'inProgress', 'done']) {
            expect(english[`bots.ledger.tab.${tab}`], `en should name the ${tab} tab`).toBeTruthy()
        }
    })

    it('has a translation for every bots.* key the source asks for (a missing one shows as the key itself)', () => {
        const used = new Set<string>()
        for (const file of sourceFiles(SRC)) {
            const text = readFileSync(file, 'utf8')
            for (const match of text.matchAll(/\bt\(\s*'((?:bots|settings\.general\.peerToolsBotsOnly)[A-Za-z0-9_.]*)'/g)) {
                used.add(match[1])
            }
        }
        expect(used.size).toBeGreaterThan(80)
        expect([...used].filter((key) => !(key in english)), 'keys used in source but missing from en').toEqual([])
    })
})

// import.meta.url is not a file: URL under vitest's jsdom environment; the suite runs from web/.
const SRC = resolve(process.cwd(), 'src')

function sourceFiles(dir: string): string[] {
    const out: string[] = []
    for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) {
            out.push(...sourceFiles(path))
        } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) {
            out.push(path)
        }
    }
    return out
}

describe('a request that did not get done', () => {
    const english: Record<string, string> = en
    const dictionaries: Array<[string, Record<string, string>]> = [['zh-CN', zhCN], ['ru', ru], ['ja', ja]]
    const keys = ['request.noAnswer', 'request.unreachable', 'session.configChange.unconfirmed', 'tool.requestGone']
    const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()

    it('says it in the page\'s words in every locale, with the seconds of the wait in the sentence', () => {
        for (const [locale, dict] of [...dictionaries, ['en', english]] as Array<[string, Record<string, string>]>) {
            for (const key of keys) {
                expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
                expect(placeholders(dict[key] ?? ''), `${locale} ${key}`).toEqual(placeholders(english[key] ?? ''))
            }
            expect(translate(dict)('request.noAnswer', { seconds: 30 }), locale).toMatch(/30/)
            expect(translate(dict)('request.noAnswer', { seconds: 30 }), locale).not.toContain('{seconds}')
        }
        for (const [locale, dict] of dictionaries) {
            for (const key of keys) {
                // "Failed to fetch" and the HTTP status line are for the console.
                expect(dict[key], `${locale} should not ship the English copy`).not.toBe(english[key])
            }
        }
    })
})

describe('what is said of a resume that did not happen', () => {
    const english: Record<string, string> = en
    const dictionaries: Array<[string, Record<string, string>]> = [['zh-CN', zhCN], ['ru', ru], ['ja', ja]]
    const keys = [
        'resume.failed.unavailable', 'resume.failed.unavailableBody', 'resume.failed.noMachine', 'resume.failed.noMachineBody',
        'chat.sendError.resumeUnavailable', 'chat.sendError.resumeNoMachine', 'chat.sendError.resumeUnreachable', 'chat.sendError.resumeFailed',
    ]

    it.each(keys)('says %s in every shipped locale, in that language and without the HTTP status line', (key) => {
        expect(english[key], 'en should define the key').toBeTruthy()
        for (const [locale, dict] of dictionaries) {
            expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
            expect(dict[key], `${locale} should not ship the English copy`).not.toBe(english[key])
        }
        expect(english[key]).not.toMatch(/HTTP|\b4\d\d\b/)
    })
})

describe('archive and restore copy', () => {
    const english: Record<string, string> = en
    const dictionaries: Array<[string, Record<string, string>]> = [['zh-CN', zhCN], ['ru', ru], ['ja', ja]]

    it.each(['session.restoring', 'misc.resuming'])('says what is happening in every locale, not the English copy (%s)', (key) => {
        expect(english[key], 'en should define the key').toBeTruthy()
        for (const [locale, dict] of dictionaries) {
            expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
            expect(dict[key], `${locale} should not ship the English copy`).not.toBe(english[key])
        }
    })
})

describe('waiting messages copy', () => {
    const english: Record<string, string> = en
    const dictionaries: Array<[string, Record<string, string>]> = [['zh-CN', zhCN], ['ru', ru], ['ja', ja]]

    it('says in every locale where a message stands behind the first in line, not the English copy', () => {
        const key = 'queuedMessages.queuedPosition'
        expect(english[key], 'en should define the key').toBeTruthy()
        const every: Array<[string, Record<string, string>]> = [...dictionaries, ['en', english]]
        for (const [locale, dict] of every) {
            expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
            // The place is a number of the sentence, not something stuck on after it.
            expect(translate(dict)(key, { position: 3 }), locale).toMatch(/3/)
            expect(translate(dict)(key, { position: 3 }), locale).not.toContain('{position}')
        }
        for (const [locale, dict] of dictionaries) {
            expect(dict[key], `${locale} should not ship the English copy`).not.toBe(english[key])
        }
    })

    it('names the pending panel and its tab in every locale, not the English copy', () => {
        const keys = Object.keys(english).filter((key) => key.startsWith('pendingPanel.'))
        expect(keys.length).toBeGreaterThanOrEqual(7)
        for (const key of keys) {
            for (const [locale, dict] of dictionaries) {
                expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
                expect(dict[key], `${locale} should not ship the English copy`).not.toBe(english[key])
            }
        }
        // The tab says how many things wait there, and when the next one goes out.
        for (const [locale, dict] of [...dictionaries, ['en', english]] as Array<[string, Record<string, string>]>) {
            expect(translate(dict)('pendingPanel.tabLabel', { count: 3 }), locale).toMatch(/3/)
            const next = translate(dict)('pendingPanel.tabLabelNext', { count: 3, when: 'X' })
            expect(next, locale).toMatch(/3/)
            expect(next, locale).toContain('X')
            expect(translate(dict)('pendingPanel.next', { when: 'X' }), locale).toContain('X')
        }
    })

    it('has a translation for every pendingPanel.* key the source asks for (a missing one shows as the key itself)', () => {
        const used = new Set<string>()
        for (const file of sourceFiles(SRC)) {
            const text = readFileSync(file, 'utf8')
            for (const match of text.matchAll(/\bt\(\s*'(pendingPanel\.[A-Za-z0-9_.]*)'/g)) {
                used.add(match[1])
            }
        }
        expect(used.size).toBeGreaterThanOrEqual(7)
        expect([...used].filter((key) => !(key in english)), 'keys used in source but missing from en').toEqual([])
    })
})

describe('the model list\'s key families', () => {
    // Everything the model settings page, the conversation's model menu, the new-session form's
    // model field and the model catalog dialogs say. A key one locale lacks falls back to English
    // silently; a key only one locale has is a typo in a key name.
    const prefixes = ['modelCatalog.', 'composer.modelPicker.', 'settings.models.', 'newSession.claudeModel.']
    const familyKeys = (dict: Record<string, string>) => (
        Object.keys(dict).filter((key) => prefixes.some((prefix) => key.startsWith(prefix))).sort()
    )

    it('carry the same keys in all four locales', () => {
        const english = familyKeys(en)
        expect(english.length).toBeGreaterThanOrEqual(120)
        for (const [locale, dict] of locales) {
            expect(familyKeys(dict), `${locale} has the same keys as en`).toEqual(english)
        }
    })
})

describe('model settings copy', () => {
    const english: Record<string, string> = en
    const dictionaries: Array<[string, Record<string, string>]> = [['zh-CN', zhCN], ['ru', ru], ['ja', ja]]
    const named = [
        'settings.models.title', 'settings.models.summary', 'settings.models.description',
        'composer.modelPicker.showMore', 'composer.modelPicker.groupUnreachable', 'composer.modelPicker.groupUnreachableReason',
        'composer.modelPicker.filterPlaceholder', 'composer.modelPicker.filterEmpty', 'composer.modelPicker.gatewayModels',
    ]
    // Everything the model settings page and the catalog pickers say.
    const keys = Object.keys(english).filter((key) => key.startsWith('modelCatalog.')
        || key.startsWith('settings.models.status.')
        || key.startsWith('settings.models.empty.')
        || key.startsWith('settings.models.disable.')
        || named.includes(key))
    const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()
    // Not words to translate: the names of the protocols dsh speak, and a line that is only placeholders and a separator.
    const sameInEveryLanguage = (key: string) => key.startsWith('modelCatalog.gateway.protocol.')
        || !/[^\s\p{P}]/u.test(english[key]?.replace(/\{(\w+)\}/g, '') ?? 'x')

    it('ships every key in every locale, with the same placeholders, translated rather than copied', () => {
        // A missing key falls back to English silently; nothing else in the suite would notice.
        expect(keys.length).toBeGreaterThanOrEqual(75)
        for (const [locale, dict] of dictionaries) {
            const missing = keys.filter((key) => !(key in dict))
            expect(missing, `${locale} is missing keys`).toEqual([])
            for (const key of keys) {
                expect(placeholders(dict[key] ?? ''), `${locale} ${key}`).toEqual(placeholders(english[key] ?? ''))
                if (!sameInEveryLanguage(key)) expect(dict[key], `${locale} ${key}`).not.toBe(english[key])
            }
        }
    })

    it('says the picker row, the reasons and the page title in the words the owner asked for', () => {
        expect(en['settings.models.title']).toBe('Model settings')
        expect(zhCN['settings.models.title']).toBe('模型设置')
        expect(en['composer.modelPicker.showMore']).toBe('Show more models…')
        expect(zhCN['composer.modelPicker.showMore']).toBe('显示更多模型…')
        expect(zhCN['modelCatalog.reason.badKey']).toBe('钥匙不对')
        expect(zhCN['modelCatalog.reason.unreachable']).toBe('这台机器连不上')
        expect(zhCN['modelCatalog.reason.unavailable']).toBe('这台机器用不了')
        expect(zhCN['modelCatalog.reason.machineOffline']).toBe('那台机器不在线')
        expect(zhCN['modelCatalog.gateway.keyOn']).toBe('{agent} 的钥匙在')
        expect(zhCN['modelCatalog.gateway.keyNowhere']).toBe('没有机器持有这把钥匙')
        expect(zhCN['modelCatalog.gateway.fastModel']).toBe('快速模型')
        expect(zhCN['modelCatalog.gateway.context1m']).toBe('Claude Code 用 1M 上下文')
        expect(zhCN['modelCatalog.gateway.discover']).toBe('读取网关模型列表')
        expect(zhCN['modelCatalog.machine.recollect']).toBe('重新读取')
        expect(zhCN['modelCatalog.machine.probe']).toBe('测连通')
        expect(zhCN['modelCatalog.calls.section']).toBe('最近的调用')
        expect(zhCN['modelCatalog.calls.empty']).toBe('还没有调用')
        expect(zhCN['modelCatalog.calls.retained']).toBe('记录保留 {days} 天。')
        expect(zhCN['modelCatalog.calls.end.ok']).toBe('成')
        expect(zhCN['modelCatalog.calls.end.cancelled']).toBe('取消')
        expect(zhCN['modelCatalog.calls.end.error']).toBe('出错')
        expect(zhCN['modelCatalog.calls.end.refused']).toBe('被拒')
        expect(zhCN['settings.models.disable.button']).toBe('停用')
    })

    it('says of turning the list off what happens to sessions on another machine\'s gateway, and where the keys are, in every locale', () => {
        // Turning the list off revokes every session token: a session that is on another machine's gateway is cut off mid-turn and fails after that.
        // The confirmation used to say running sessions are not touched, and the docs that the hub keeps the keys.
        const marks: Record<string, { cut: string; stops: string; untouched: string; keys: string }> = {
            en: { cut: 'interrupted', stops: 'stop working', untouched: 'not touched', keys: 'keys never leave' },
            'zh-CN': { cut: '打断', stops: '报错', untouched: '不受影响', keys: '钥匙一直在' },
            ja: { cut: '中断', stops: '動きません', untouched: '影響しません', keys: '鍵は常に' },
            ru: { cut: 'прерываются', stops: 'перестанут работать', untouched: 'не затрагиваются', keys: 'ключи всегда остаются' },
        }
        for (const [locale, dict] of locales) {
            const mark = marks[locale]
            const body = dict['settings.models.disable.confirmBody']
            const hint = dict['settings.models.disable.hint']
            expect(body, `${locale} confirmBody says the sessions are cut off`).toContain(mark.cut)
            expect(body, `${locale} confirmBody no longer says running sessions are not touched`).not.toContain(mark.untouched)
            expect(body, `${locale} confirmBody says where the keys are`).toContain(mark.keys)
            expect(hint, `${locale} hint says those sessions stop working`).toContain(mark.stops)
            expect(hint, `${locale} hint no longer says running sessions are not touched`).not.toContain(mark.untouched)
        }
    })

    it('says of a session resumed from a terminal why it cannot switch gateways, in every locale, apart from the older-session sentence', () => {
        const key = 'modelCatalog.reason.startedLocally'
        expect(en[key]).toContain('terminal')
        for (const [locale, dict] of dictionaries) {
            expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
            expect(dict[key], `${locale} should not ship the English copy`).not.toBe(en[key])
            // Not the sentence of a session started before the list existed.
            expect(dict[key], `${locale} has its own sentence`).not.toBe(dict['modelCatalog.reason.startedBeforeCatalog'])
        }
    })

    it('says of a ticked model the gateway stopped listing, in every locale, in its own words', () => {
        const key = 'modelCatalog.reason.modelMissing'
        expect(en[key]).toContain('list')
        for (const [locale, dict] of dictionaries) {
            expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
            expect(dict[key], `${locale} should not ship the English copy`).not.toBe(en[key])
            // Not the generic "this machine can't use it", which is about the machine.
            expect(dict[key], `${locale} has its own sentence`).not.toBe(dict['modelCatalog.reason.unavailable'])
        }
    })

    it('has a sentence of its own for every reason the hub keeps a call row for, in every locale', () => {
        // The three the hub only counts never have a row; `gateway-<status>` is said by the status itself.
        const countedOnly = ['no-token', 'rate-limited-session', 'rate-limited-address']
        const codes = MODEL_CALL_REASON_CODES.filter((code) => !countedOnly.includes(code))
        expect(codes.length).toBeGreaterThanOrEqual(19)
        for (const code of codes) {
            const key = `modelCatalog.calls.reason.${code}`
            expect(english[key], `en should define ${key}`).toBeTruthy()
            for (const [locale, dict] of dictionaries) {
                expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
                expect(dict[key], `${locale} should not ship the English copy`).not.toBe(english[key])
            }
        }
    })

    it('has every code\'s own sentence for a model that cannot be used, in every locale, apart from the generic one', () => {
        const ownKeys = [...new Set(Object.values(MODEL_UNAVAILABLE_WORDS).flatMap((words) => ('own' in words ? [words.own] : [])))]
        // machineOffline, machineOldRunner, modelMissing, catalogUnavailable, startedLocally, startedBeforeCatalog.
        expect(ownKeys.length).toBeGreaterThanOrEqual(6)
        for (const key of ownKeys) {
            expect(en[key], `en should define ${key}`).toBeTruthy()
            for (const [locale, dict] of dictionaries) {
                expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
                expect(dict[key], `${locale} should not ship the English copy`).not.toBe(en[key])
                expect(dict[key], `${locale} ${key} is its own sentence`).not.toBe(dict['modelCatalog.reason.unavailable'])
            }
        }
        // The one for a list that could not answer says what to do: try again, or a model of this machine's own.
        expect(en['modelCatalog.reason.catalogUnavailable']).toContain('Try again')
        for (const [locale, dict] of dictionaries) {
            expect(dict['modelCatalog.reason.catalogUnavailable'], locale).not.toBe(dict['modelCatalog.reason.unavailable'])
        }
    })

    it('has its own words for each way the hub\'s list can be broken, in every locale, apart from each other and from the ask to confirm', () => {
        const ways = ['migration-failed', 'unreadable-not-set-aside'] as const
        const english: Record<string, string> = en
        for (const way of ways) {
            for (const part of ['title', 'body']) {
                const key = `settings.models.broken.${way}.${part}`
                expect(english[key], `en should define ${key}`).toBeTruthy()
                for (const [locale, dict] of dictionaries) {
                    expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
                    expect(dict[key], `${locale} should not ship the English copy`).not.toBe(english[key])
                }
            }
        }
        // The one that could not be set aside says nothing was changed and what to do; it is not the other way, nor the
        // confirmation the page asks for once the list is set aside.
        expect(en['settings.models.broken.unreadable-not-set-aside.body']).toContain('Nothing was changed')
        expect(en['settings.models.broken.unreadable-not-set-aside.body']).toContain('restart the hub')
        expect(en['settings.models.broken.unreadable-not-set-aside.title']).not.toBe(en['settings.models.broken.migration-failed.title'])
        expect(en['settings.models.broken.unreadable-not-set-aside.body']).not.toBe(en['settings.models.unreadable.body'])
        expect(en['settings.models.unknown.title']).toContain('not known')
        for (const [locale, dict] of dictionaries) {
            expect(dict['settings.models.unknown.title'], locale).not.toBe(en['settings.models.unknown.title'])
        }
    })

    it('says of a machine whose runner is not back yet, when its gateways cannot be tried from the page, that they are tried again by themselves, in every locale', () => {
        const key = 'modelCatalog.machine.notice.handlers-not-registered'
        expect(en[key]).toContain('tried again')
        for (const [locale, dict] of dictionaries) {
            expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
            expect(dict[key], `${locale} should not ship the English copy`).not.toBe(en[key])
            // Not a failure's words.
            expect(dict[key], `${locale} ${key}`).not.toBe(dict['modelCatalog.machine.actionFailed'])
        }
    })

    it('says of a gateway whose key-holding machine has no runner back yet, when its list is asked for from its card, that it is read again by itself, in every locale', () => {
        const key = 'modelCatalog.gateway.notice.handlers-not-registered'
        expect(en[key]).toContain('this gateway')
        expect(en[key]).toContain('read again')
        for (const [locale, dict] of dictionaries) {
            expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
            expect(dict[key], `${locale} should not ship the English copy`).not.toBe(en[key])
            // Its own sentence: about this gateway, apart from the machine's and from a failure's.
            expect(dict[key], `${locale} ${key}`).not.toBe(dict['modelCatalog.machine.notice.handlers-not-registered'])
            expect(dict[key], `${locale} ${key}`).not.toBe(dict['modelCatalog.saveError'])
        }
    })

    it('speaks of gateways, models, machines and keys, never of the mechanism', () => {
        const forbidden = ['环境变量', '默认值', '覆盖', '空跑', 'override', 'dry-run', 'environment variable', 'ANTHROPIC_', 'DEEPSEEK_']
        for (const [locale, dict] of [['en', english], ...dictionaries] as Array<[string, Record<string, string>]>) {
            for (const key of keys) {
                for (const word of forbidden) {
                    expect(dict[key], `${locale} ${key} must not say "${word}"`).not.toContain(word)
                }
            }
        }
    })

    it('has a translation for every model catalog key the source asks for, including the machine statuses chosen by template', () => {
        const used = new Set<string>()
        for (const file of sourceFiles(SRC)) {
            const text = readFileSync(file, 'utf8')
            for (const match of text.matchAll(/\bt\(\s*'(modelCatalog\.[A-Za-z0-9_.-]*)'/g)) {
                used.add(match[1])
            }
        }
        expect(used.size).toBeGreaterThanOrEqual(40)
        expect([...used].filter((key) => !(key in english)), 'keys used in source but missing from en').toEqual([])
        for (const status of ['managed', 'legacy', 'unconfigured', 'unsupported', 'old-runner', 'not-collected']) {
            const key = `modelCatalog.machine.agentStatus.${status}`
            expect(english[key], `en should define ${key}`).toBeTruthy()
            for (const [locale, dict] of dictionaries) expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
        }
    })
})

describe('generated media error and retry copy', () => {
    const english: Record<string, string> = en
    const dictionaries: Array<[string, Record<string, string>]> = [['zh-CN', zhCN], ['ru', ru], ['ja', ja]]
    const mediaKeys = [
        'media.displayed.retry',
        'media.displayed.error.timeout',
        'media.displayed.error.gatewayTimeout',
        'media.displayed.error.offline',
        'media.displayed.error.network',
        'media.displayed.error.generic',
    ]

    it.each(mediaKeys)('localizes %s in every shipped locale', (key) => {
        expect(english[key], `en should define ${key}`).toBeTruthy()
        for (const [locale, dict] of dictionaries) {
            expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
            expect(dict[key], `${locale} should not ship the English copy`).not.toBe(english[key])
        }
    })
})

type LocaleDict = Record<string, string>

const shippedLocales: [string, LocaleDict][] = [['ja', ja], ['zh-CN', zhCN], ['ru', ru]]

// A locale that misses a key silently falls back to English, so nothing else in
// the suite notices a gap: these families are re-asserted on purpose whenever
// English grows a key.
const requiredFamilies = ['settings.', 'sessions.view.', 'dialog.', 'newSession.']

describe('dictionary parity with English', () => {
    const english: LocaleDict = en

    it('ships every required key family in ja, zh-CN and ru', () => {
        for (const family of requiredFamilies) {
            const keys = Object.keys(english).filter((key) => key.startsWith(family))
            expect(keys.length, `en should define ${family} keys`).toBeGreaterThan(5)
            for (const [locale, dict] of shippedLocales) {
                const missing = keys.filter((key) => !Object.hasOwn(dict, key))
                expect(missing, `${locale} is missing ${family} keys`).toEqual([])
                const blank = keys.filter((key) => !(dict[key] ?? '').trim())
                expect(blank, `${locale} ships blank ${family} values`).toEqual([])
            }
        }
    })

    it('ships every English key of the whole dictionary, with matching placeholders', () => {
        const keys = Object.keys(english)
        for (const [locale, dict] of shippedLocales) {
            expect(keys.filter((key) => !Object.hasOwn(dict, key)), `${locale} is missing keys`).toEqual([])
            const mismatched = keys.filter((key) => placeholderNames(dict[key] ?? '').join(',') !== placeholderNames(english[key]).join(','))
            expect(mismatched, `${locale} changes interpolation arguments`).toEqual([])
        }
    })

    it('ships no key of its own that English does not have', () => {
        // The other direction was never checked: a key only one locale has is a key no reader of the others can
        // reach, and it is dead the day it is written — `session.modelChange.cursorAutoRestart` sat in `ru` alone
        // until 2026-12-11. A page that did use such a key would show the raw key to everyone else.
        const keys = new Set(Object.keys(english))
        for (const [locale, dict] of shippedLocales) {
            expect(Object.keys(dict).filter((key) => !keys.has(key)), `${locale} has keys English does not`).toEqual([])
        }
    })
})

describe('stale background-job meter copy', () => {
    const english: LocaleDict = en
    // The confirm lists a meter the restart will not clear and offers the one action that removes it. A key missing from
    // a locale falls back to English silently, which would put "Clear the record" in the middle of a Chinese dialog and
    // a button whose name says nothing about the session it belongs to (2026-12-11 audit, I-4).
    const keys = [
        'settings.machines.restartAll.staleJobs.list',
        'settings.machines.restartAll.staleJobs.clear',
        'settings.machines.restartAll.staleJobs.clearFor',
        'settings.machines.restartAll.staleJobs.clearing',
        'settings.machines.restartAll.staleJobs.cleared',
        'settings.machines.restartAll.staleJobs.changed',
        'settings.machines.restartAll.staleJobs.failed',
    ]

    it.each(keys)('translates %s in every shipped locale, with the same placeholders', (key) => {
        expect(english[key], `en should define ${key}`).toBeTruthy()
        for (const [locale, dict] of shippedLocales) {
            expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
            expect(dict[key], `${locale} should not ship the English copy`).not.toBe(english[key])
            expect(placeholderNames(dict[key] ?? ''), `${locale} ${key}`).toEqual(placeholderNames(english[key] ?? ''))
        }
    })

    it("names the session in the button's own label, not only beside it", () => {
        // `clearFor` is the accessible name of a row's button: a list of identical names tells a reader nothing.
        expect(placeholderNames(english['settings.machines.restartAll.staleJobs.clearFor'])).toEqual(['name'])
        for (const [locale, dict] of shippedLocales) {
            expect(placeholderNames(dict['settings.machines.restartAll.staleJobs.clearFor'] ?? ''), `${locale}`).toEqual(['name'])
        }
    })
})

describe('machine recovery report copy (RFC 002)', () => {
    const english: Record<string, string> = en
    const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()
    const keys = Object.keys(english).filter((key) => key.startsWith('settings.machines.recovery.') || key.startsWith('settings.machines.ota.'))
        .concat('settings.machines.upgradeRunnerPending')

    it('ships every recovery key in every locale, with the same placeholders, translated rather than copied', () => {
        // The report is the only place a reader learns what became of their sessions after an
        // interruption; a key missing from a locale falls back to English silently.
        expect(keys.length).toBeGreaterThanOrEqual(40)
        for (const [locale, dict] of shippedLocales) {
            const missing = keys.filter((key) => !(key in dict))
            expect(missing, `${locale} is missing recovery keys`).toEqual([])
            for (const key of keys) {
                expect(placeholders(dict[key] ?? ''), `${locale} ${key}`).toEqual(placeholders(english[key]))
                expect(dict[key], `${locale} ${key} should not ship the English copy`).not.toBe(english[key])
            }
        }
    })

    it('names every status the hub reports a recovery item in, in every locale', () => {
        for (const status of ['pending', 'executing', 'verifying', 'recovered', 'waiting', 'uncertain', 'attention', 'cancelled']) {
            const key = `settings.machines.recovery.status.${status}`
            expect(english[key], `en should describe the ${status} status`).toBeTruthy()
            for (const [locale, dict] of shippedLocales) {
                expect(dict[key], `${locale} should describe the ${status} status`).toBeTruthy()
            }
        }
    })

    it('never lets the tally read a recovery as a finished task, or an install as a done upgrade', () => {
        // The hint carries the constitutional line: a session being usable again is not the task
        // having finished (RFC 002 §5 — 恢复会话不等于恢复任务).
        expect(english['settings.machines.recovery.hint']).toContain('not that its task finished')
        for (const [locale, dict] of [...shippedLocales, ['en', english]] as Array<[string, Record<string, string>]>) {
            expect(dict['settings.machines.recovery.hint'], `${locale} should say it`).toBeTruthy()
            expect(english['settings.machines.recovery.summary'], 'the tally counts sessions, not tasks').toContain('{total}')
        }
        // And the upgrade notice withholds completion, in every locale, with the hub's message in it.
        expect(placeholderNames(english['settings.machines.upgradeRunnerPending'])).toEqual(['message'])
        for (const [locale, dict] of shippedLocales) {
            expect(placeholderNames(dict['settings.machines.upgradeRunnerPending'] ?? ''), `${locale}`).toEqual(['message'])
            expect(dict['settings.machines.upgradeRunnerPending'], `${locale} should not ship the English copy`)
                .not.toBe(english['settings.machines.upgradeRunnerPending'])
        }
    })

    it('has a translation for every recovery key the source asks for (a missing one shows as the key itself)', () => {
        const used = new Set<string>()
        for (const file of sourceFiles(SRC)) {
            const text = readFileSync(file, 'utf8')
            for (const match of text.matchAll(/\bt\(\s*'(settings\.machines\.recovery\.[A-Za-z0-9_.]*)'/g)) {
                used.add(match[1])
            }
        }
        expect(used.size).toBeGreaterThanOrEqual(3)
        expect([...used].filter((key) => !(key in english)), 'keys used in source but missing from en').toEqual([])
    })
})

describe('the gap-filling translations are written in the target language', () => {
    const english: LocaleDict = en
    // Keys a translator cannot leave in English; product names and PR chips are
    // deliberately absent here because they legitimately stay identical.
    const sampleKeys = [
        'settings.general.githubPrAwareness',
        'settings.general.githubPrAwareness.desc',
        'settings.general.autoTitlePerTurn',
        'settings.general.disablePeerTools',
        'settings.general.developerMode.telemetry',
        'settings.display.baselineMode.desc',
        'sessions.view.compactRows',
        'sessions.view.eagerLoading',
        'sessions.view.activeOnly',
        'sessions.view.working',
        'sessions.group.rename',
        'sessions.timeFilter.previousMonth',
        'sessions.timeFilter.dayWithActivity',
        'sessions.filter.scratchlist',
        'dialog.renameGroup.title',
        'dialog.renameGroup.hint',
        'dialog.linkPr.title',
        'dialog.linkPr.invalid',
        'session.menu.linkPr',
        'session.status.goal.entered',
        'session.status.goal.exited',
        'queuedMessages.deliverNow',
        'queuedMessages.deliverNowUnavailable',
        'forkPreview.title',
        'forkPreview.deletedBelow',
        'forkPreview.confirm',
        'newSession.agyModel.authRequired',
        'newSession.agyModel.noModels',
        'session.opening',
        'session.notFoundReturning',
        'login.telegram.openAppHint',
        'reconnecting.authRefreshFailed',
    ]
    const scripts: Record<string, RegExp> = {
        // Japanese headings are often kanji-only ("連携"), so Han counts too.
        ja: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u,
        'zh-CN': /\p{Script=Han}/u,
        ru: /\p{Script=Cyrillic}/u,
    }

    it.each(sampleKeys)('translates %s rather than copying the English copy', (key) => {
        expect(english[key], `en should define ${key}`).toBeTruthy()
        for (const [locale, dict] of shippedLocales) {
            expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
            expect(dict[key], `${locale} should not ship the English copy`).not.toBe(english[key])
            expect(dict[key], `${locale} should be written in its own script`).toMatch(scripts[locale])
        }
    })

    it('uses single-brace {var} placeholders instead of double braces {{var}} across all locales', () => {
        for (const [locale, dict] of [['en', en], ['zh-CN', zhCN], ['ru', ru], ['ja', ja]] as const) {
            for (const [key, value] of Object.entries(dict)) {
                expect(value, `${locale} ${key} should not contain {{`).not.toContain('{{')
            }
        }
    })

    it('defines settings.storage.prune.planWithinBudget and button.cancel across all locales', () => {
        for (const [locale, dict] of [['en', en], ['zh-CN', zhCN], ['ru', ru], ['ja', ja]] as const) {
            expect(dict['settings.storage.prune.planWithinBudget'], `${locale} planWithinBudget`).toBeTruthy()
            expect(dict['button.cancel'], `${locale} button.cancel`).toBeTruthy()
        }
    })
})
